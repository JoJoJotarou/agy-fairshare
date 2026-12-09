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
	"strings"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
)

const (
	MaxIngestBatchEvents = 200
	MaxIngestBatchBytes  = 256 * 1024
)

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
	AllowInsecureLoopback bool // Strictly for unit tests against local httptest.Server.
}

// NewClient creates a Hub HTTP client with sensible timeouts and strict same-origin redirect policy.
// If AGY_FAIRSHARE_CA_CERT is set to a PEM file path, that CA bundle is appended to the system root pool.
func NewClient(agentVersion string) *Client {
	if agentVersion == "" {
		agentVersion = model.DefaultAgentVersion
	}
	var tr *http.Transport
	if base, ok := http.DefaultTransport.(*http.Transport); ok && base != nil {
		tr = base.Clone()
	} else {
		tr = &http.Transport{}
	}
	tr.Proxy = DefaultProxyFunc()
	if caPath := strings.TrimSpace(os.Getenv("AGY_FAIRSHARE_CA_CERT")); caPath != "" {
		if pemBytes, err := os.ReadFile(caPath); err == nil {
			pool, err := x509.SystemCertPool()
			if err != nil || pool == nil {
				pool = x509.NewCertPool()
			}
			if pool.AppendCertsFromPEM(pemBytes) {
				tr.TLSClientConfig = &tls.Config{
					MinVersion: tls.VersionTLS12,
					RootCAs:    pool,
				}
			}
		}
	}
	httpClient := &http.Client{
		Timeout:       30 * time.Second,
		Transport:     tr,
		CheckRedirect: sameOriginRedirectPolicy,
	}
	return &Client{
		HTTPClient:   httpClient,
		AgentVersion: agentVersion,
		NowFunc:      func() time.Time { return time.Now().UTC() },
	}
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
		Timeout:       30 * time.Second,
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

// Enroll exchanges a single-use enroll code for a scoped device bearer token via POST /v1/enroll.
func (c *Client) Enroll(ctx context.Context, hubURL string, req model.EnrollRequest) (*model.EnrollResponse, error) {
	if _, err := ValidateHubURL(hubURL, c.allowInsecureLoopback()); err != nil {
		return nil, err
	}
	if req.AgentVersion == "" {
		req.AgentVersion = c.agentVersion()
	}
	body, err := json.Marshal(req)
	if err != nil {
		return nil, fmt.Errorf("marshal enroll request: %w", err)
	}

	endpoint := strings.TrimRight(strings.TrimSpace(hubURL), "/") + "/v1/enroll"
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("User-Agent", "agy-fairshare/"+c.agentVersion())

	resp, err := c.httpClient().Do(httpReq)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	respBytes, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode == http.StatusUnauthorized {
		return nil, fmt.Errorf("%w: %s", ErrUnauthorized, strings.TrimSpace(string(respBytes)))
	}
	if resp.StatusCode != http.StatusOK {
		return nil, &HTTPStatusError{StatusCode: resp.StatusCode, Body: strings.TrimSpace(string(respBytes))}
	}

	var out model.EnrollResponse
	if err := json.Unmarshal(respBytes, &out); err != nil {
		return nil, fmt.Errorf("decode enroll response: %w", err)
	}
	return &out, nil
}

// ChunkEvents splits events into batches that strictly respect MaxIngestBatchEvents (200)
// and MaxIngestBatchBytes (256KB) for the full serialized IngestBatch JSON envelope.
func ChunkEvents(events []model.UsageEvent, template model.IngestBatch) ([][]model.UsageEvent, error) {
	if len(events) == 0 {
		return nil, nil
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
	if _, err := ValidateHubURL(hubURL, c.allowInsecureLoopback()); err != nil {
		return nil, err
	}
	if len(batch.Events) == 0 {
		return &model.IngestBatchResponse{}, nil
	}
	if batch.SchemaVersion == "" {
		batch.SchemaVersion = model.SchemaVersion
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

	endpoint := strings.TrimRight(strings.TrimSpace(hubURL), "/") + "/v1/ingest"
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+token)
	httpReq.Header.Set("User-Agent", "agy-fairshare/"+c.agentVersion())

	resp, err := c.httpClient().Do(httpReq)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	respBytes, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, err
	}

	switch resp.StatusCode {
	case http.StatusOK:
		var out model.IngestBatchResponse
		if err := json.Unmarshal(respBytes, &out); err != nil {
			return nil, fmt.Errorf("decode ingest response: %w", err)
		}
		if err := ValidateIngestBatchResponse(&out, len(batch.Events)); err != nil {
			return nil, err
		}
		return &out, nil
	case http.StatusUnauthorized:
		return nil, fmt.Errorf("%w: %s", ErrUnauthorized, strings.TrimSpace(string(respBytes)))
	case http.StatusRequestEntityTooLarge:
		return nil, ErrPayloadTooLarge
	default:
		return nil, &HTTPStatusError{StatusCode: resp.StatusCode, Body: strings.TrimSpace(string(respBytes))}
	}
}

// IngestEvents chunks events at <=200 items and <=256KB per request and uploads all chunks.
// Automatically halves chunks on HTTP 413 down to 1 event.
// Partial HTTP 200 rejected[] items are collected into IngestSummary without aborting valid chunks.
func (c *Client) IngestEvents(ctx context.Context, hubURL, token string, events []model.UsageEvent, logsFlushedUntil time.Time, isBackfill bool) (*IngestSummary, error) {
	return c.IngestEventsWithBackfillID(ctx, hubURL, token, events, logsFlushedUntil, isBackfill, "")
}

// IngestEventsWithBackfillID uploads chunked events while tagging all chunks of a manual backfill
// with a shared backfillID so the entire run can be rolled back atomically via DELETE /v1/backfill/:id.
func (c *Client) IngestEventsWithBackfillID(ctx context.Context, hubURL, token string, events []model.UsageEvent, logsFlushedUntil time.Time, isBackfill bool, backfillID string) (*IngestSummary, error) {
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

	var sendChunk func(chunk []model.UsageEvent) error
	sendChunk = func(chunk []model.UsageEvent) error {
		batch := template
		batch.ClientSentAt = c.now().Format("2006-01-02T15:04:05Z")
		batch.Events = chunk

		resp, err := c.IngestBatch(ctx, hubURL, token, batch)
		if err != nil {
			if errors.Is(err, ErrPayloadTooLarge) && len(chunk) > 1 {
				mid := len(chunk) / 2
				if err := sendChunk(chunk[:mid]); err != nil {
					return err
				}
				return sendChunk(chunk[mid:])
			}
			return err
		}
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

	for _, chunk := range chunks {
		if err := sendChunk(chunk); err != nil {
			return summary, err
		}
	}

	return summary, nil
}

// RollbackBackfill deletes usage_events newly inserted by backfillID for this device via DELETE /v1/backfill/:id.
func (c *Client) RollbackBackfill(ctx context.Context, hubURL, token, backfillID string) (*model.BackfillRollbackResponse, error) {
	if _, err := ValidateHubURL(hubURL, c.allowInsecureLoopback()); err != nil {
		return nil, err
	}
	cleanID := strings.TrimSpace(backfillID)
	if cleanID == "" {
		return nil, errors.New("backfill_id is required")
	}

	endpoint := strings.TrimRight(strings.TrimSpace(hubURL), "/") + "/v1/backfill/" + url.PathEscape(cleanID)
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodDelete, endpoint, nil)
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Authorization", "Bearer "+token)
	httpReq.Header.Set("User-Agent", "agy-fairshare/"+c.agentVersion())

	resp, err := c.httpClient().Do(httpReq)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	respBytes, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, err
	}

	switch resp.StatusCode {
	case http.StatusOK:
		var out model.BackfillRollbackResponse
		if err := json.Unmarshal(respBytes, &out); err != nil {
			return nil, fmt.Errorf("decode rollback response: %w", err)
		}
		return &out, nil
	case http.StatusUnauthorized:
		return nil, fmt.Errorf("%w: %s", ErrUnauthorized, strings.TrimSpace(string(respBytes)))
	default:
		return nil, &HTTPStatusError{StatusCode: resp.StatusCode, Body: strings.TrimSpace(string(respBytes))}
	}
}

// Anchor submits account-verified official quota window snapshots to POST /v1/anchor.
func (c *Client) Anchor(ctx context.Context, hubURL, token string, batch model.QuotaAnchorBatch) (*model.AnchorResponse, error) {
	if _, err := ValidateHubURL(hubURL, c.allowInsecureLoopback()); err != nil {
		return nil, err
	}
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

	endpoint := strings.TrimRight(strings.TrimSpace(hubURL), "/") + "/v1/anchor"
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+token)
	httpReq.Header.Set("User-Agent", "agy-fairshare/"+c.agentVersion())

	resp, err := c.httpClient().Do(httpReq)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	respBytes, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, err
	}

	switch resp.StatusCode {
	case http.StatusOK:
		var out model.AnchorResponse
		if err := json.Unmarshal(respBytes, &out); err != nil {
			return nil, fmt.Errorf("decode anchor response: %w", err)
		}
		return &out, nil
	case http.StatusUnauthorized:
		return nil, fmt.Errorf("%w: %s", ErrUnauthorized, strings.TrimSpace(string(respBytes)))
	default:
		return nil, &HTTPStatusError{StatusCode: resp.StatusCode, Body: strings.TrimSpace(string(respBytes))}
	}
}

// FetchState polls GET /v1/state with optional If-None-Match ETag caching.
func (c *Client) FetchState(ctx context.Context, hubURL, token, etag string) (*StateFetchResult, error) {
	if _, err := ValidateHubURL(hubURL, c.allowInsecureLoopback()); err != nil {
		return nil, err
	}
	endpoint := strings.TrimRight(strings.TrimSpace(hubURL), "/") + "/v1/state"
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Authorization", "Bearer "+token)
	httpReq.Header.Set("User-Agent", "agy-fairshare/"+c.agentVersion())
	if etag != "" {
		httpReq.Header.Set("If-None-Match", etag)
	}

	resp, err := c.httpClient().Do(httpReq)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	memberEmail := strings.ToLower(strings.TrimSpace(resp.Header.Get("X-Fairshare-Member-Email")))

	if resp.StatusCode == http.StatusNotModified {
		newETag := resp.Header.Get("ETag")
		if newETag == "" {
			newETag = etag
		}
		return &StateFetchResult{
			NotModified: true,
			ETag:        newETag,
			MemberEmail: memberEmail,
		}, nil
	}

	respBytes, err := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode == http.StatusUnauthorized {
		return nil, fmt.Errorf("%w: %s", ErrUnauthorized, strings.TrimSpace(string(respBytes)))
	}
	if resp.StatusCode != http.StatusOK {
		return nil, &HTTPStatusError{StatusCode: resp.StatusCode, Body: strings.TrimSpace(string(respBytes))}
	}

	var parsed model.LocalStateCache
	if err := json.Unmarshal(respBytes, &parsed); err != nil {
		return nil, fmt.Errorf("decode local state cache: %w", err)
	}
	return &StateFetchResult{
		NotModified: false,
		ETag:        resp.Header.Get("ETag"),
		MemberEmail: memberEmail,
		RawJSON:     respBytes,
		State:       &parsed,
	}, nil
}

// WriteStateAtomic atomically writes the state JSON snapshot to path with 0600 permissions.
func WriteStateAtomic(path string, rawJSON []byte) error {
	return fsutil.WriteFileAtomic(path, rawJSON, 0o600)
}
