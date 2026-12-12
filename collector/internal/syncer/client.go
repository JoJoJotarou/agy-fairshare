package syncer

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
)

const (
	MaxIngestBatchEvents = 100
	MaxIngestBatchBytes  = 256 * 1024

	defaultHTTPTimeout = 45 * time.Second
	maxRetryDelay      = 30 * time.Second
	maxErrorBodyBytes  = 512
)

var defaultRetryDelays = []time.Duration{
	1 * time.Second,
	3 * time.Second,
	6 * time.Second,
}

var (
	// ErrUnauthorized indicates HTTP 401 (revoked device token or removed member).
	// Callers MUST immediately mark that group binding revoked and halt polling for it.
	ErrUnauthorized = errors.New("unauthorized: device revoked or member removed")

	// ErrPayloadTooLarge indicates HTTP 413 from Hub.
	ErrPayloadTooLarge = errors.New("payload too large")

	// ErrInsecureHubURL indicates a Hub URL does not use https:// (or disallowed http://).
	ErrInsecureHubURL = errors.New("insecure hub_url: https:// scheme is required")

	// ErrRedirectBlocked indicates a redirect attempted a cross-origin hop or HTTPS->HTTP downgrade.
	ErrRedirectBlocked = errors.New("blocked unsafe HTTP redirect")

	// ErrInvalidIngestResponse indicates a malformed or inconsistent HTTP 200 IngestBatchResponse.
	ErrInvalidIngestResponse = errors.New("invalid ingest batch response from hub")
)

// HTTPStatusError represents an unexpected non-2xx HTTP response from Hub.
type HTTPStatusError struct {
	StatusCode int
	Body       string
	RetryAfter time.Duration
}

func (e *HTTPStatusError) Error() string {
	return fmt.Sprintf("hub http %d: %s", e.StatusCode, e.Body)
}

// IngestSummary aggregates results across one or more chunked POST /v1/ingest calls.
type IngestSummary struct {
	BatchesSent    int
	EventsSent     int
	AcceptedCount  int
	DuplicateCount int
	IgnoredCount   int
	Rejected       []model.IngestRejectedItem
	ServerTimeUTC  string
	ClockSkewMs    int64
	BackfillID     string
}

// StateFetchResult represents the outcome of GET /v1/state with ETag caching.
type StateFetchResult struct {
	NotModified bool
	ETag        string
	MemberEmail string
	RawJSON     []byte
	State       *model.LocalStateCache
}

// Client communicates with one or more agy-fairshare Hub endpoints.
type Client struct {
	HTTPClient            *http.Client
	AgentVersion          string
	NowFunc               func() time.Time
	RetryDelays           []time.Duration // Optional per-retry backoff delays for IngestEvents*; nil defaults to [1s, 3s, 6s].
	AllowInsecureLoopback bool            // Strictly for unit tests against local httptest.Server.
	caCertErr             error
	configProxyMu         sync.RWMutex
	configProxy           string
}

// NewClient creates a Hub HTTP client with sensible timeouts and strict same-origin redirect policy.
// If AGY_FAIRSHARE_CA_CERT is set to a PEM file path, that CA bundle is appended to the system root pool;
// read or parse failures are recorded (accessible via CACertError and surfaced on requests) and logged.
func NewClient(agentVersion string) *Client {
	return NewClientWithProxy(agentVersion, "")
}

// NewClientWithProxy creates a Hub HTTP client configured with an optional explicit config-level proxy
// (empty for auto, "direct" to bypass OS system proxy, or a proxy URL).
func NewClientWithProxy(agentVersion, configProxy string) *Client {
	if agentVersion == "" {
		agentVersion = model.DefaultAgentVersion
	}
	var tr *http.Transport
	if base, ok := http.DefaultTransport.(*http.Transport); ok && base != nil {
		tr = base.Clone()
	} else {
		tr = &http.Transport{}
	}

	var caCertErr error
	if caPath := strings.TrimSpace(os.Getenv("AGY_FAIRSHARE_CA_CERT")); caPath != "" {
		pool, err := loadCustomCACertPool(caPath)
		if err != nil {
			caCertErr = err
			fmt.Fprintf(os.Stderr, "[agy-fairshare] ERROR: %v\n", err)
		} else {
			tr.TLSClientConfig = &tls.Config{
				MinVersion: tls.VersionTLS12,
				RootCAs:    pool,
			}
		}
	}

	c := &Client{
		AgentVersion: agentVersion,
		NowFunc:      func() time.Time { return time.Now().UTC() },
		caCertErr:    caCertErr,
		configProxy:  strings.TrimSpace(configProxy),
	}
	tr.Proxy = ProxyFuncWithConfig(c.ConfigProxy)
	c.HTTPClient = &http.Client{
		Timeout:       defaultHTTPTimeout,
		Transport:     tr,
		CheckRedirect: sameOriginRedirectPolicy,
	}
	return c
}

// SetConfigProxy updates the config-level proxy setting used by the client's transport
// without mutating http.Transport concurrently.
func (c *Client) SetConfigProxy(proxyURL string) {
	if c == nil {
		return
	}
	c.configProxyMu.Lock()
	c.configProxy = strings.TrimSpace(proxyURL)
	c.configProxyMu.Unlock()
}

// ConfigProxy returns the currently configured config-level proxy setting.
func (c *Client) ConfigProxy() string {
	if c == nil {
		return ""
	}
	c.configProxyMu.RLock()
	p := c.configProxy
	c.configProxyMu.RUnlock()
	return p
}

// CACertError returns any error encountered while reading or parsing AGY_FAIRSHARE_CA_CERT.
func (c *Client) CACertError() error {
	if c == nil {
		return nil
	}
	return c.caCertErr
}

func loadCustomCACertPool(caPath string) (*x509.CertPool, error) {
	pemBytes, err := os.ReadFile(caPath)
	if err != nil {
		return nil, fmt.Errorf("read AGY_FAIRSHARE_CA_CERT %q: %w", caPath, err)
	}
	pool, err := x509.SystemCertPool()
	if err != nil || pool == nil {
		pool = x509.NewCertPool()
	}
	if !pool.AppendCertsFromPEM(pemBytes) {
		return nil, fmt.Errorf("parse AGY_FAIRSHARE_CA_CERT %q: no valid PEM certificates found", caPath)
	}
	return pool, nil
}

// ValidateHubURL validates that rawURL uses https:// (or http:// on loopback ONLY when
// allowInsecureLoopback is explicitly enabled in unit tests) and contains no userinfo.
func ValidateHubURL(rawURL string, allowInsecureLoopback bool) (*url.URL, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return nil, fmt.Errorf("%w: empty URL", ErrInsecureHubURL)
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return nil, fmt.Errorf("%w: parse error: %v", ErrInsecureHubURL, err)
	}
	if u.Host == "" {
		return nil, fmt.Errorf("%w: missing host", ErrInsecureHubURL)
	}
	if u.User != nil {
		return nil, fmt.Errorf("%w: embedded userinfo is not allowed", ErrInsecureHubURL)
	}

	scheme := strings.ToLower(u.Scheme)
	switch scheme {
	case "https":
		return u, nil
	case "http":
		if allowInsecureLoopback && isLoopbackHost(u.Hostname()) {
			return u, nil
		}
		return nil, fmt.Errorf("%w: got scheme %q", ErrInsecureHubURL, u.Scheme)
	default:
		return nil, fmt.Errorf("%w: unsupported scheme %q", ErrInsecureHubURL, u.Scheme)
	}
}

func isLoopbackHost(host string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	h = strings.TrimSuffix(strings.TrimPrefix(h, "["), "]")
	if h == "127.0.0.1" || h == "::1" || h == "localhost" {
		return true
	}
	if ip := net.ParseIP(h); ip != nil && ip.IsLoopback() {
		return true
	}
	return false
}

func canonicalOrigin(u *url.URL) string {
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Hostname())
	port := u.Port()
	if port == "" {
		switch scheme {
		case "https":
			port = "443"
		case "http":
			port = "80"
		}
	}
	return fmt.Sprintf("%s://%s:%s", scheme, host, port)
}

func sameOriginRedirectPolicy(req *http.Request, via []*http.Request) error {
	if len(via) >= 10 {
		return errors.New("stopped after 10 redirects")
	}
	if len(via) == 0 {
		return nil
	}
	orig := via[0].URL
	next := req.URL
	if strings.EqualFold(orig.Scheme, "https") && !strings.EqualFold(next.Scheme, "https") {
		return fmt.Errorf("%w: HTTPS downgrade from %s to %s", ErrRedirectBlocked, orig.Scheme, next.Scheme)
	}
	if canonicalOrigin(orig) != canonicalOrigin(next) {
		return fmt.Errorf("%w: cross-origin redirect from %s to %s", ErrRedirectBlocked, canonicalOrigin(orig), canonicalOrigin(next))
	}
	return nil
}

// ValidateIngestBatchResponse verifies that an HTTP 200 IngestBatchResponse accounts for
// every single event in the sent chunk and contains valid, unique rejected[].index entries.
func ValidateIngestBatchResponse(resp *model.IngestBatchResponse, sentCount int) error {
	if resp == nil {
		return fmt.Errorf("%w: nil response", ErrInvalidIngestResponse)
	}
	if sentCount == 0 {
		return nil
	}
	if resp.AcceptedCount < 0 || resp.DuplicateCount < 0 || resp.IgnoredCount < 0 {
		return fmt.Errorf("%w: negative counts (accepted=%d dup=%d ignored=%d)",
			ErrInvalidIngestResponse, resp.AcceptedCount, resp.DuplicateCount, resp.IgnoredCount)
	}
	total := resp.AcceptedCount + resp.DuplicateCount + resp.IgnoredCount + len(resp.Rejected)
	if total != sentCount {
		return fmt.Errorf("%w: response accounts for %d events (accepted=%d dup=%d ignored=%d rejected=%d), sent %d",
			ErrInvalidIngestResponse, total, resp.AcceptedCount, resp.DuplicateCount, resp.IgnoredCount, len(resp.Rejected), sentCount)
	}
	seenIdx := make(map[int]struct{}, len(resp.Rejected))
	for _, r := range resp.Rejected {
		if r.Index < 0 || r.Index >= sentCount {
			return fmt.Errorf("%w: rejected index %d out of range [0, %d)", ErrInvalidIngestResponse, r.Index, sentCount)
		}
		if _, dup := seenIdx[r.Index]; dup {
			return fmt.Errorf("%w: duplicate rejected index %d", ErrInvalidIngestResponse, r.Index)
		}
		seenIdx[r.Index] = struct{}{}
	}
	return nil
}

func (c *Client) httpClient() *http.Client {
	if c != nil && c.HTTPClient != nil {
		if c.HTTPClient.CheckRedirect == nil {
			cloned := *c.HTTPClient
			cloned.CheckRedirect = sameOriginRedirectPolicy
			return &cloned
		}
		return c.HTTPClient
	}
	return &http.Client{
		Timeout:       defaultHTTPTimeout,
		CheckRedirect: sameOriginRedirectPolicy,
	}
}

func (c *Client) now() time.Time {
	if c != nil && c.NowFunc != nil {
		return c.NowFunc().UTC()
	}
	return time.Now().UTC()
}

func (c *Client) agentVersion() string {
	if c != nil && c.AgentVersion != "" {
		return c.AgentVersion
	}
	return model.DefaultAgentVersion
}

func (c *Client) allowInsecureLoopback() bool {
	return c != nil && c.AllowInsecureLoopback
}

func (c *Client) retryDelays() []time.Duration {
	if c != nil && c.RetryDelays != nil {
		return c.RetryDelays
	}
	return defaultRetryDelays
}

func parseRetryAfter(raw string, now time.Time) time.Duration {
	val := strings.TrimSpace(raw)
	if val == "" {
		return 0
	}
	if secs, err := strconv.Atoi(val); err == nil {
		if secs <= 0 {
			return 0
		}
		if secs >= int(maxRetryDelay/time.Second) {
			return maxRetryDelay
		}
		return time.Duration(secs) * time.Second
	}
	if t, err := http.ParseTime(val); err == nil {
		d := t.Sub(now)
		if d <= 0 {
			return 0
		}
		if d > maxRetryDelay {
			return maxRetryDelay
		}
		return d
	}
	return 0
}

type jsonRequestOpts struct {
	Method       string
	HubURL       string
	Path         string
	Token        string
	Headers      map[string]string
	BodyBytes    []byte
	MaxRespBytes int64
	Allow304     bool
	Handle413    bool
	DecodeLabel  string
	Out          any
}

type jsonResponse struct {
	StatusCode int
	Header     http.Header
	RawBody    []byte
}

func truncateErrorBody(raw []byte) string {
	s := strings.TrimSpace(string(raw))
	if len(s) <= maxErrorBodyBytes {
		return s
	}
	return s[:maxErrorBodyBytes] + "...(truncated)"
}

// doJSON executes an authenticated/unauthenticated Hub JSON HTTP request with uniform URL
// validation, headers, response size limits, 401/413/non-200 error mapping (bodies truncated
// to at most 512 bytes), and optional JSON decoding.
func (c *Client) doJSON(ctx context.Context, opts jsonRequestOpts) (*jsonResponse, error) {
	if c != nil && c.caCertErr != nil {
		return nil, c.caCertErr
	}
	if _, err := ValidateHubURL(opts.HubURL, c.allowInsecureLoopback()); err != nil {
		return nil, err
	}

	endpoint := strings.TrimRight(strings.TrimSpace(opts.HubURL), "/") + opts.Path
	var bodyReader io.Reader
	if opts.BodyBytes != nil {
		bodyReader = bytes.NewReader(opts.BodyBytes)
	}
	httpReq, err := http.NewRequestWithContext(ctx, opts.Method, endpoint, bodyReader)
	if err != nil {
		return nil, err
	}
	if opts.BodyBytes != nil {
		httpReq.Header.Set("Content-Type", "application/json")
	}
	if opts.Token != "" {
		httpReq.Header.Set("Authorization", "Bearer "+opts.Token)
	}
	httpReq.Header.Set("User-Agent", "agy-fairshare/"+c.agentVersion())
	for k, v := range opts.Headers {
		if v != "" {
			httpReq.Header.Set(k, v)
		}
	}

	resp, err := c.httpClient().Do(httpReq)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if opts.Allow304 && resp.StatusCode == http.StatusNotModified {
		return &jsonResponse{
			StatusCode: resp.StatusCode,
			Header:     resp.Header.Clone(),
		}, nil
	}

	maxResp := opts.MaxRespBytes
	if maxResp <= 0 {
		maxResp = 1 << 20
	}
	respBytes, err := io.ReadAll(io.LimitReader(resp.Body, maxResp))
	if err != nil {
		return nil, err
	}

	switch {
	case resp.StatusCode == http.StatusUnauthorized:
		return nil, fmt.Errorf("%w: %s", ErrUnauthorized, truncateErrorBody(respBytes))
	case opts.Handle413 && resp.StatusCode == http.StatusRequestEntityTooLarge:
		return nil, ErrPayloadTooLarge
	case resp.StatusCode != http.StatusOK:
		return nil, &HTTPStatusError{
			StatusCode: resp.StatusCode,
			Body:       truncateErrorBody(respBytes),
			RetryAfter: parseRetryAfter(resp.Header.Get("Retry-After"), c.now()),
		}
	}

	if opts.Out != nil {
		if err := json.Unmarshal(respBytes, opts.Out); err != nil {
			label := opts.DecodeLabel
			if label == "" {
				label = "hub response"
			}
			return nil, fmt.Errorf("decode %s: %w", label, err)
		}
	}

	return &jsonResponse{
		StatusCode: resp.StatusCode,
		Header:     resp.Header.Clone(),
		RawBody:    respBytes,
	}, nil
}

// Enroll exchanges a single-use enroll code for a scoped device bearer token via POST /v1/enroll.
func (c *Client) Enroll(ctx context.Context, hubURL string, req model.EnrollRequest) (*model.EnrollResponse, error) {
	if req.AgentVersion == "" {
		req.AgentVersion = c.agentVersion()
	}
	body, err := json.Marshal(req)
	if err != nil {
		return nil, fmt.Errorf("marshal enroll request: %w", err)
	}
	var out model.EnrollResponse
	if _, err := c.doJSON(ctx, jsonRequestOpts{
		Method:      http.MethodPost,
		HubURL:      hubURL,
		Path:        "/v1/enroll",
		BodyBytes:   body,
		DecodeLabel: "enroll response",
		Out:         &out,
	}); err != nil {
		return nil, err
	}
	return &out, nil
}

// ChunkEvents splits events into batches that strictly respect MaxIngestBatchEvents (100)
// and MaxIngestBatchBytes (256KB) for the full serialized IngestBatch JSON envelope.
func ChunkEvents(events []model.UsageEvent, template model.IngestBatch) ([][]model.UsageEvent, error) {
	if len(events) == 0 {
		return nil, nil
	}
	if template.BatchID == "" {
		// Include representative batch_id length when measuring envelope overhead.
		template.BatchID = "b_" + strings.Repeat("0", 32)
	}
	template.Events = []model.UsageEvent{}
	baseBytes, err := json.Marshal(template)
	if err != nil {
		return nil, fmt.Errorf("marshal batch envelope template: %w", err)
	}
	// Reserve a small safety margin (64 bytes) for timestamp variation.
	envelopeOverhead := len(baseBytes) + 64

	var chunks [][]model.UsageEvent
	var current []model.UsageEvent
	currentBytes := envelopeOverhead

	for _, ev := range events {
		evBytes, err := json.Marshal(ev)
		if err != nil {
			return nil, fmt.Errorf("marshal usage event: %w", err)
		}
		itemCost := len(evBytes)
		if len(current) > 0 {
			itemCost++ // comma separator
		}

		if len(current) > 0 && (len(current) >= MaxIngestBatchEvents || currentBytes+itemCost > MaxIngestBatchBytes) {
			chunks = append(chunks, current)
			current = nil
			currentBytes = envelopeOverhead
			itemCost = len(evBytes)
		}
		if envelopeOverhead+len(evBytes) > MaxIngestBatchBytes {
			return nil, fmt.Errorf("%w: single event exceeds 256KB limit", ErrPayloadTooLarge)
		}
		current = append(current, ev)
		currentBytes += itemCost
	}
	if len(current) > 0 {
		chunks = append(chunks, current)
	}
	return chunks, nil
}

// IngestBatch sends a single POST /v1/ingest request and strictly validates HTTP 200 accounting.
func (c *Client) IngestBatch(ctx context.Context, hubURL, token string, batch model.IngestBatch) (*model.IngestBatchResponse, error) {
	if len(batch.Events) == 0 {
		if _, err := ValidateHubURL(hubURL, c.allowInsecureLoopback()); err != nil {
			return nil, err
		}
		return &model.IngestBatchResponse{}, nil
	}
	if batch.SchemaVersion == "" {
		batch.SchemaVersion = model.SchemaVersion
	}
	if batch.BatchID == "" {
		batch.BatchID = model.DeterministicBatchID(batch.Events)
	}
	if batch.AgentVersion == "" {
		batch.AgentVersion = c.agentVersion()
	}
	if batch.ClientSentAt == "" {
		batch.ClientSentAt = c.now().Format("2006-01-02T15:04:05Z")
	}
	if batch.LogsFlushedUntil == "" {
		batch.LogsFlushedUntil = batch.ClientSentAt
	}

	body, err := json.Marshal(batch)
	if err != nil {
		return nil, fmt.Errorf("marshal ingest batch: %w", err)
	}
	if len(batch.Events) > MaxIngestBatchEvents || len(body) > MaxIngestBatchBytes {
		return nil, ErrPayloadTooLarge
	}

	var out model.IngestBatchResponse
	if _, err := c.doJSON(ctx, jsonRequestOpts{
		Method:      http.MethodPost,
		HubURL:      hubURL,
		Path:        "/v1/ingest",
		Token:       token,
		BodyBytes:   body,
		Handle413:   true,
		DecodeLabel: "ingest response",
		Out:         &out,
	}); err != nil {
		return nil, err
	}
	if err := ValidateIngestBatchResponse(&out, len(batch.Events)); err != nil {
		return nil, err
	}
	return &out, nil
}

// SendWatermarkHeartbeat sends an empty-events live POST /v1/ingest request to advance
// the member's logs_flushed_until watermark when the local spool is empty.
func (c *Client) SendWatermarkHeartbeat(ctx context.Context, hubURL, token string, logsFlushedUntil time.Time) (*model.IngestBatchResponse, error) {
	if _, err := ValidateHubURL(hubURL, c.allowInsecureLoopback()); err != nil {
		return nil, err
	}
	if logsFlushedUntil.IsZero() {
		return nil, errors.New("logs_flushed_until must be non-zero")
	}

	batch := model.IngestBatch{
		SchemaVersion:    model.SchemaVersion,
		BatchID:          "",
		ClientSentAt:     c.now().Format("2006-01-02T15:04:05Z"),
		LogsFlushedUntil: logsFlushedUntil.UTC().Format("2006-01-02T15:04:05Z"),
		AgentVersion:     c.agentVersion(),
		IsBackfill:       false,
		Events:           []model.UsageEvent{},
	}

	body, err := json.Marshal(batch)
	if err != nil {
		return nil, fmt.Errorf("marshal watermark heartbeat: %w", err)
	}

	var out model.IngestBatchResponse
	if _, err := c.doJSON(ctx, jsonRequestOpts{
		Method:      http.MethodPost,
		HubURL:      hubURL,
		Path:        "/v1/ingest",
		Token:       token,
		BodyBytes:   body,
		DecodeLabel: "ingest response",
		Out:         &out,
	}); err != nil {
		return nil, err
	}
	if err := ValidateIngestBatchResponse(&out, 0); err != nil {
		return nil, err
	}
	return &out, nil
}

// IngestEvents chunks events at <=100 items and <=256KB per request and uploads all chunks.
// Automatically halves chunks on HTTP 413 down to 1 event.
// Partial HTTP 200 rejected[] items are collected into IngestSummary without aborting valid chunks.
func (c *Client) IngestEvents(ctx context.Context, hubURL, token string, events []model.UsageEvent, logsFlushedUntil time.Time, isBackfill bool) (*IngestSummary, error) {
	return c.IngestEventsWithBackfillID(ctx, hubURL, token, events, logsFlushedUntil, isBackfill, "")
}

// IngestEventsWithBackfillID uploads chunked events while tagging all chunks of a manual backfill
// with a shared backfillID so the entire run can be rolled back atomically via DELETE /v1/backfill/:id.
func (c *Client) IngestEventsWithBackfillID(ctx context.Context, hubURL, token string, events []model.UsageEvent, logsFlushedUntil time.Time, isBackfill bool, backfillID string) (*IngestSummary, error) {
	return c.IngestEventsWithBackfillIDProgress(ctx, hubURL, token, events, logsFlushedUntil, isBackfill, backfillID, nil)
}

// IngestEventsWithBackfillIDProgress uploads chunked events with a shared backfillID and
// optionally invokes onBatch before uploading (0, total, 0, len(events)) and after each chunk succeeds.
func (c *Client) IngestEventsWithBackfillIDProgress(ctx context.Context, hubURL, token string, events []model.UsageEvent, logsFlushedUntil time.Time, isBackfill bool, backfillID string, onBatch func(done, total, eventsSent, eventsTotal int)) (*IngestSummary, error) {
	summary := &IngestSummary{}
	if len(events) == 0 {
		return summary, nil
	}
	if _, err := ValidateHubURL(hubURL, c.allowInsecureLoopback()); err != nil {
		return summary, err
	}
	if logsFlushedUntil.IsZero() {
		logsFlushedUntil = c.now()
	}

	cleanBackfillID := ""
	if isBackfill {
		cleanBackfillID = strings.TrimSpace(backfillID)
	}
	summary.BackfillID = cleanBackfillID

	template := model.IngestBatch{
		SchemaVersion:    model.SchemaVersion,
		ClientSentAt:     c.now().Format("2006-01-02T15:04:05Z"),
		LogsFlushedUntil: logsFlushedUntil.UTC().Format("2006-01-02T15:04:05Z"),
		AgentVersion:     c.agentVersion(),
		IsBackfill:       isBackfill,
		BackfillID:       cleanBackfillID,
	}

	chunks, err := ChunkEvents(events, template)
	if err != nil {
		return summary, err
	}

	if onBatch != nil {
		onBatch(0, len(chunks), 0, len(events))
	}

	delays := c.retryDelays()
	var sendChunk func(chunk []model.UsageEvent) error
	sendChunk = func(chunk []model.UsageEvent) error {
		batch := template
		batch.BatchID = model.DeterministicBatchID(chunk)
		batch.Events = chunk

		var lastErr error
		for attempt := 0; attempt <= len(delays); attempt++ {
			if ctx != nil && ctx.Err() != nil {
				return ctx.Err()
			}
			batch.ClientSentAt = c.now().Format("2006-01-02T15:04:05Z")

			resp, err := c.IngestBatch(ctx, hubURL, token, batch)
			if err == nil {
				summary.BatchesSent++
				summary.EventsSent += len(chunk)
				summary.AcceptedCount += resp.AcceptedCount
				summary.DuplicateCount += resp.DuplicateCount
				summary.IgnoredCount += resp.IgnoredCount
				summary.Rejected = append(summary.Rejected, resp.Rejected...)
				summary.ServerTimeUTC = resp.ServerTimeUTC
				summary.ClockSkewMs = resp.ClockSkewMs
				if resp.BackfillID != "" {
					summary.BackfillID = resp.BackfillID
				}
				return nil
			}
			if errors.Is(err, ErrPayloadTooLarge) && len(chunk) > 1 {
				mid := len(chunk) / 2
				if err := sendChunk(chunk[:mid]); err != nil {
					return err
				}
				return sendChunk(chunk[mid:])
			}
			if ctx != nil && ctx.Err() != nil {
				return ctx.Err()
			}
			lastErr = err
			retryable, retryAfter := isRetryableIngestError(ctx, err)
			if !retryable || attempt >= len(delays) {
				return lastErr
			}

			delay := delays[attempt]
			if retryAfter > delay {
				delay = retryAfter
			}
			if delay > maxRetryDelay {
				delay = maxRetryDelay
			}
			if delay > 0 {
				if err := sleepWithContext(ctx, delay); err != nil {
					return err
				}
			}
		}
		return lastErr
	}

	for i, chunk := range chunks {
		if err := sendChunk(chunk); err != nil {
			return summary, err
		}
		if onBatch != nil {
			onBatch(i+1, len(chunks), summary.EventsSent, len(events))
		}
	}

	return summary, nil
}

func isRetryableIngestError(ctx context.Context, err error) (bool, time.Duration) {
	if err == nil {
		return false, 0
	}
	if ctx != nil && ctx.Err() != nil {
		return false, 0
	}
	if errors.Is(err, ErrUnauthorized) ||
		errors.Is(err, ErrPayloadTooLarge) ||
		errors.Is(err, ErrInsecureHubURL) ||
		errors.Is(err, ErrRedirectBlocked) ||
		errors.Is(err, ErrInvalidIngestResponse) ||
		errors.Is(err, ErrInvalidProxyConfig) {
		return false, 0
	}
	var (
		certInvalid    x509.CertificateInvalidError
		unknownAuth    x509.UnknownAuthorityError
		hostnameErr    x509.HostnameError
		sysRootsErr    x509.SystemRootsError
		insecureAlgErr x509.InsecureAlgorithmError
		tlsVerifyErr   *tls.CertificateVerificationError
	)
	if errors.As(err, &certInvalid) ||
		errors.As(err, &unknownAuth) ||
		errors.As(err, &hostnameErr) ||
		errors.As(err, &sysRootsErr) ||
		errors.As(err, &insecureAlgErr) ||
		errors.As(err, &tlsVerifyErr) {
		return false, 0
	}
	var httpErr *HTTPStatusError
	if errors.As(err, &httpErr) {
		switch httpErr.StatusCode {
		case http.StatusRequestTimeout,
			http.StatusTooManyRequests,
			http.StatusBadGateway,
			http.StatusServiceUnavailable,
			http.StatusGatewayTimeout:
			return true, httpErr.RetryAfter
		default:
			return false, 0
		}
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, context.DeadlineExceeded) {
		return true, 0
	}
	var netErr net.Error
	if errors.As(err, &netErr) {
		return true, 0
	}
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		return true, 0
	}
	return false, 0
}

func sleepWithContext(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return nil
	}
	timer := time.NewTimer(d)
	defer func() {
		if !timer.Stop() {
			select {
			case <-timer.C:
			default:
			}
		}
	}()
	if ctx == nil {
		<-timer.C
		return nil
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// RollbackBackfill deletes one bounded page of backfill usage_segments (and atomically subtracts
// their deltas from usage_rollups) via DELETE /v1/backfill/:id; each rollback page commits
// atomically via DB.batch(), and callers loop until has_more == false.
func (c *Client) RollbackBackfill(ctx context.Context, hubURL, token, backfillID string) (*model.BackfillRollbackResponse, error) {
	cleanID := strings.TrimSpace(backfillID)
	if cleanID == "" {
		return nil, errors.New("backfill_id is required")
	}
	var out model.BackfillRollbackResponse
	if _, err := c.doJSON(ctx, jsonRequestOpts{
		Method:      http.MethodDelete,
		HubURL:      hubURL,
		Path:        "/v1/backfill/" + url.PathEscape(cleanID),
		Token:       token,
		DecodeLabel: "rollback response",
		Out:         &out,
	}); err != nil {
		return nil, err
	}
	return &out, nil
}

// Anchor submits account-verified official quota window snapshots to POST /v1/anchor.
func (c *Client) Anchor(ctx context.Context, hubURL, token string, batch model.QuotaAnchorBatch) (*model.AnchorResponse, error) {
	if len(batch.Anchors) < 1 || len(batch.Anchors) > 4 {
		return nil, fmt.Errorf("anchor batch must have 1..4 items, got %d", len(batch.Anchors))
	}
	seen := make(map[string]struct{}, len(batch.Anchors))
	for _, a := range batch.Anchors {
		if !a.AccountVerified {
			return nil, errors.New("refusing to upload anchor with account_verified != true")
		}
		key := a.PoolID + ":" + a.WindowType
		if _, dup := seen[key]; dup {
			return nil, fmt.Errorf("duplicate anchor pair %s", key)
		}
		seen[key] = struct{}{}
	}
	if batch.SchemaVersion == "" {
		batch.SchemaVersion = model.SchemaVersion
	}

	body, err := json.Marshal(batch)
	if err != nil {
		return nil, fmt.Errorf("marshal anchor batch: %w", err)
	}
	var out model.AnchorResponse
	if _, err := c.doJSON(ctx, jsonRequestOpts{
		Method:      http.MethodPost,
		HubURL:      hubURL,
		Path:        "/v1/anchor",
		Token:       token,
		BodyBytes:   body,
		DecodeLabel: "anchor response",
		Out:         &out,
	}); err != nil {
		return nil, err
	}
	return &out, nil
}

// FetchState polls GET /v1/state with optional If-None-Match ETag caching.
func (c *Client) FetchState(ctx context.Context, hubURL, token, etag string) (*StateFetchResult, error) {
	var headers map[string]string
	if etag != "" {
		headers = map[string]string{"If-None-Match": etag}
	}
	var parsed model.LocalStateCache
	res, err := c.doJSON(ctx, jsonRequestOpts{
		Method:       http.MethodGet,
		HubURL:       hubURL,
		Path:         "/v1/state",
		Token:        token,
		Headers:      headers,
		MaxRespBytes: 2 << 20,
		Allow304:     true,
		DecodeLabel:  "local state cache",
		Out:          &parsed,
	})
	if err != nil {
		return nil, err
	}

	memberEmail := strings.ToLower(strings.TrimSpace(res.Header.Get("X-Fairshare-Member-Email")))
	if res.StatusCode == http.StatusNotModified {
		newETag := res.Header.Get("ETag")
		if newETag == "" {
			newETag = etag
		}
		return &StateFetchResult{
			NotModified: true,
			ETag:        newETag,
			MemberEmail: memberEmail,
		}, nil
	}
	return &StateFetchResult{
		NotModified: false,
		ETag:        res.Header.Get("ETag"),
		MemberEmail: memberEmail,
		RawJSON:     res.RawBody,
		State:       &parsed,
	}, nil
}

// WriteStateAtomic atomically writes the state JSON snapshot to path with 0600 permissions.
func WriteStateAtomic(path string, rawJSON []byte) error {
	return fsutil.WriteFileAtomic(path, rawJSON, 0o600)
}
