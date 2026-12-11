package syncer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/spool"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

func TestClient_DefaultHTTPTimeoutIs45s(t *testing.T) {
	c := NewClient("0.1.0")
	if got := c.httpClient().Timeout; got != 45*time.Second {
		t.Fatalf("NewClient timeout = %v, want 45s", got)
	}
	var zero Client
	if got := zero.httpClient().Timeout; got != 45*time.Second {
		t.Fatalf("zero Client fallback timeout = %v, want 45s", got)
	}
}

func TestParseRetryAfter(t *testing.T) {
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)

	tests := []struct {
		name string
		raw  string
		want time.Duration
	}{
		{name: "empty", raw: "", want: 0},
		{name: "whitespace", raw: "   ", want: 0},
		{name: "seconds", raw: "5", want: 5 * time.Second},
		{name: "zero seconds", raw: "0", want: 0},
		{name: "negative seconds", raw: "-3", want: 0},
		{name: "clamped seconds", raw: "120", want: 30 * time.Second},
		{name: "huge seconds overflow safe", raw: "99999999999999999", want: 30 * time.Second},
		{name: "invalid string", raw: "soon", want: 0},
		{name: "http date future", raw: now.Add(10 * time.Second).Format(http.TimeFormat), want: 10 * time.Second},
		{name: "http date clamped", raw: now.Add(90 * time.Second).Format(http.TimeFormat), want: 30 * time.Second},
		{name: "http date past", raw: now.Add(-10 * time.Second).Format(http.TimeFormat), want: 0},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := parseRetryAfter(tc.raw, now); got != tc.want {
				t.Fatalf("parseRetryAfter(%q) = %v, want %v", tc.raw, got, tc.want)
			}
		})
	}
}

func TestClient_IngestRetryOnHTTPClientTimeout(t *testing.T) {
	var attempts atomic.Int32
	var mu sync.Mutex
	var batchIDs []string
	var sentAts []string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var batch model.IngestBatch
		if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		mu.Lock()
		batchIDs = append(batchIDs, batch.BatchID)
		sentAts = append(sentAts, batch.ClientSentAt)
		mu.Unlock()

		n := attempts.Add(1)
		if n == 1 {
			// Exceed client.HTTPClient.Timeout while caller ctx stays alive.
			select {
			case <-time.After(150 * time.Millisecond):
			case <-r.Context().Done():
			}
			return
		}
		_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
			AcceptedCount: len(batch.Events),
			ServerTimeUTC: "2026-12-10T12:00:05Z",
		})
	}))
	defer srv.Close()

	var tick atomic.Int64
	client := &Client{
		HTTPClient:            &http.Client{Timeout: 40 * time.Millisecond},
		AgentVersion:          "0.1.0",
		AllowInsecureLoopback: true,
		RetryDelays:           []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond},
		NowFunc: func() time.Time {
			step := tick.Add(1)
			return time.Date(2026, 12, 10, 12, 0, int(step), 0, time.UTC)
		},
	}

	events := []model.UsageEvent{makeSampleUsageEvent(1), makeSampleUsageEvent(2)}
	summary, err := client.IngestEventsWithBackfillIDProgress(
		context.Background(),
		srv.URL,
		"tok",
		events,
		time.Date(2026, 12, 10, 11, 0, 0, 0, time.UTC),
		true,
		"bf_20261210T120000Z_deadbeef",
		nil,
	)
	if err != nil {
		t.Fatalf("expected retry after http.Client.Timeout to succeed, got: %v", err)
	}
	if attempts.Load() != 2 {
		t.Fatalf("attempts = %d, want 2", attempts.Load())
	}
	if summary.BatchesSent != 1 || summary.AcceptedCount != 2 {
		t.Fatalf("unexpected summary: %+v", summary)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(batchIDs) != 2 || batchIDs[0] != batchIDs[1] {
		t.Fatalf("expected identical batch_id across retry, got %v", batchIDs)
	}
	if sentAts[0] == sentAts[1] {
		t.Fatalf("expected ClientSentAt to be refreshed on retry, got %v", sentAts)
	}
}

func TestClient_IngestRetryOnTransientHTTPStatuses_AndRetryAfter(t *testing.T) {
	t.Run("503_502_504_then_200", func(t *testing.T) {
		var attempts atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var batch model.IngestBatch
			if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			switch attempts.Add(1) {
			case 1:
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":"ingest_conflict_retry"}`))
			case 2:
				w.WriteHeader(http.StatusBadGateway)
				_, _ = w.Write([]byte(`bad gateway`))
			case 3:
				w.WriteHeader(http.StatusGatewayTimeout)
				_, _ = w.Write([]byte(`gateway timeout`))
			default:
				_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
					AcceptedCount: len(batch.Events),
					ServerTimeUTC: "2026-12-10T12:00:05Z",
				})
			}
		}))
		defer srv.Close()

		client := newTestClient("0.1.0")
		client.RetryDelays = []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond}

		events := []model.UsageEvent{makeSampleUsageEvent(1)}
		summary, err := client.IngestEventsWithBackfillIDProgress(
			context.Background(), srv.URL, "tok", events, time.Now().UTC(), true, "bf_20261210T120000Z_11223344", nil,
		)
		if err != nil {
			t.Fatalf("expected 503/502/504 sequence to recover on 4th attempt, got: %v", err)
		}
		if attempts.Load() != 4 || summary.AcceptedCount != 1 {
			t.Fatalf("attempts=%d summary=%+v, want 4 attempts and 1 accepted", attempts.Load(), summary)
		}
	})

	t.Run("429_respects_RetryAfter", func(t *testing.T) {
		var attempts atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var batch model.IngestBatch
			if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			if attempts.Add(1) == 1 {
				w.Header().Set("Retry-After", "1")
				w.WriteHeader(http.StatusTooManyRequests)
				_, _ = w.Write([]byte(`{"error":"rate_limited"}`))
				return
			}
			_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
				AcceptedCount: len(batch.Events),
				ServerTimeUTC: "2026-12-10T12:00:05Z",
			})
		}))
		defer srv.Close()

		client := newTestClient("0.1.0")
		client.RetryDelays = []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond}

		start := time.Now()
		summary, err := client.IngestEventsWithBackfillIDProgress(
			context.Background(), srv.URL, "tok", []model.UsageEvent{makeSampleUsageEvent(1)}, time.Now().UTC(), true, "bf_20261210T120000Z_22334455", nil,
		)
		elapsed := time.Since(start)
		if err != nil {
			t.Fatalf("expected 429 retry to succeed, got: %v", err)
		}
		if attempts.Load() != 2 || summary.AcceptedCount != 1 {
			t.Fatalf("attempts=%d summary=%+v, want 2 attempts and 1 accepted", attempts.Load(), summary)
		}
		if elapsed < 900*time.Millisecond {
			t.Fatalf("expected Retry-After: 1 to delay retry by ~1s, elapsed=%v", elapsed)
		}
	})
}

func TestClient_IngestNonRetryableErrorsFailImmediately(t *testing.T) {
	cases := []struct {
		name       string
		statusCode int
		body       string
		wantErr    error
	}{
		{name: "401_unauthorized", statusCode: http.StatusUnauthorized, body: `{"error":"unauthorized"}`, wantErr: ErrUnauthorized},
		{name: "400_bad_request", statusCode: http.StatusBadRequest, body: `{"error":"bad_request"}`},
		{name: "403_forbidden", statusCode: http.StatusForbidden, body: `{"error":"forbidden"}`},
		{name: "404_not_found", statusCode: http.StatusNotFound, body: `{"error":"not_found"}`},
		{name: "422_unprocessable", statusCode: http.StatusUnprocessableEntity, body: `{"error":"invalid"}`},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var attempts atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				attempts.Add(1)
				w.WriteHeader(tc.statusCode)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()

			client := newTestClient("0.1.0")
			client.RetryDelays = []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond}

			_, err := client.IngestEventsWithBackfillIDProgress(
				context.Background(), srv.URL, "tok", []model.UsageEvent{makeSampleUsageEvent(1)}, time.Now().UTC(), true, "bf_20261210T120000Z_aabbccdd", nil,
			)
			if err == nil {
				t.Fatalf("expected error for HTTP %d", tc.statusCode)
			}
			if tc.wantErr != nil && !errors.Is(err, tc.wantErr) {
				t.Fatalf("expected errors.Is(%v), got %v", tc.wantErr, err)
			}
			if attempts.Load() != 1 {
				t.Fatalf("expected 1 attempt (no retries) for HTTP %d, got %d", tc.statusCode, attempts.Load())
			}
		})
	}

	t.Run("caller_context_canceled", func(t *testing.T) {
		var attempts atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			attempts.Add(1)
			w.WriteHeader(http.StatusServiceUnavailable)
		}))
		defer srv.Close()

		ctx, cancel := context.WithCancel(context.Background())
		cancel()

		client := newTestClient("0.1.0")
		client.RetryDelays = []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond}

		_, err := client.IngestEventsWithBackfillIDProgress(
			ctx, srv.URL, "tok", []model.UsageEvent{makeSampleUsageEvent(1)}, time.Now().UTC(), true, "bf_20261210T120000Z_eeff0011", nil,
		)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", err)
		}
		if attempts.Load() != 0 {
			t.Fatalf("expected 0 HTTP attempts for pre-canceled ctx, got %d", attempts.Load())
		}
	})

	t.Run("context_canceled_during_retry_sleep", func(t *testing.T) {
		var attempts atomic.Int32
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			attempts.Add(1)
			w.WriteHeader(http.StatusServiceUnavailable)
			cancel()
		}))
		defer srv.Close()

		client := newTestClient("0.1.0")
		client.RetryDelays = []time.Duration{5 * time.Second, 5 * time.Second, 5 * time.Second}

		start := time.Now()
		_, err := client.IngestEventsWithBackfillIDProgress(
			ctx, srv.URL, "tok", []model.UsageEvent{makeSampleUsageEvent(1)}, time.Now().UTC(), true, "bf_20261210T120000Z_11220099", nil,
		)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", err)
		}
		if attempts.Load() != 1 {
			t.Fatalf("expected 1 attempt before cancel, got %d", attempts.Load())
		}
		if time.Since(start) > time.Second {
			t.Fatalf("expected immediate abort on ctx cancel, took %v", time.Since(start))
		}
	})

	t.Run("invalid_ingest_response", func(t *testing.T) {
		var attempts atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			attempts.Add(1)
			_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{AcceptedCount: 999})
		}))
		defer srv.Close()

		client := newTestClient("0.1.0")
		client.RetryDelays = []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond}

		_, err := client.IngestEventsWithBackfillIDProgress(
			context.Background(), srv.URL, "tok", []model.UsageEvent{makeSampleUsageEvent(1)}, time.Now().UTC(), true, "bf_20261210T120000Z_33445566", nil,
		)
		if !errors.Is(err, ErrInvalidIngestResponse) {
			t.Fatalf("expected ErrInvalidIngestResponse, got %v", err)
		}
		if attempts.Load() != 1 {
			t.Fatalf("expected 1 attempt, got %d", attempts.Load())
		}
	})

	t.Run("x509_untrusted_cert", func(t *testing.T) {
		var attempts atomic.Int32
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			attempts.Add(1)
			w.WriteHeader(http.StatusOK)
		}))
		defer srv.Close()

		client := NewClient("0.1.0")
		client.RetryDelays = []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond}

		_, err := client.IngestEventsWithBackfillIDProgress(
			context.Background(), srv.URL, "tok", []model.UsageEvent{makeSampleUsageEvent(1)}, time.Now().UTC(), true, "bf_20261210T120000Z_77889900", nil,
		)
		if err == nil {
			t.Fatalf("expected TLS certificate error")
		}
		if retryable, _ := isRetryableIngestError(context.Background(), err); retryable {
			t.Fatalf("expected x509 error not to be retryable, got retryable for %v", err)
		}
		if attempts.Load() != 0 {
			t.Fatalf("expected 0 handler attempts for untrusted TLS cert, got %d", attempts.Load())
		}
	})

	t.Run("redirect_blocked", func(t *testing.T) {
		var attempts atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			attempts.Add(1)
			http.Redirect(w, r, "https://other.example.com/v1/ingest", http.StatusFound)
		}))
		defer srv.Close()

		client := newTestClient("0.1.0")
		client.RetryDelays = []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond}

		_, err := client.IngestEventsWithBackfillIDProgress(
			context.Background(), srv.URL, "tok", []model.UsageEvent{makeSampleUsageEvent(1)}, time.Now().UTC(), true, "bf_20261210T120000Z_99001122", nil,
		)
		if !errors.Is(err, ErrRedirectBlocked) {
			t.Fatalf("expected ErrRedirectBlocked, got %v", err)
		}
		if attempts.Load() != 1 {
			t.Fatalf("expected 1 attempt, got %d", attempts.Load())
		}
	})

	t.Run("malformed_HTTPS_PROXY", func(t *testing.T) {
		resetProxyTestHooks(t)
		t.Setenv("HTTPS_PROXY", "http://bob:S3cret-9k2yq1xw@corp-proxy.example:notaport")
		t.Setenv("NO_PROXY", "")

		client := NewClient("0.1.0")
		client.RetryDelays = []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond}

		var attempts atomic.Int32
		origTransport := client.HTTPClient.Transport
		client.HTTPClient.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
			attempts.Add(1)
			return origTransport.RoundTrip(req)
		})

		_, err := client.IngestEventsWithBackfillIDProgress(
			context.Background(), "https://hub.example.com", "tok", []model.UsageEvent{makeSampleUsageEvent(1)}, time.Now().UTC(), true, "bf_20261210T120000Z_aabb3344", nil,
		)
		if !errors.Is(err, ErrInvalidProxyConfig) {
			t.Fatalf("expected ErrInvalidProxyConfig, got %v", err)
		}
		if strings.Contains(err.Error(), "bob") || strings.Contains(err.Error(), "S3cret-9k2yq1xw") {
			t.Fatalf("error leaked proxy credentials: %v", err)
		}
		if attempts.Load() != 1 {
			t.Fatalf("expected 1 attempt (0 retries) for invalid proxy config, got %d", attempts.Load())
		}
	})
}

func TestClient_IngestExhaustsAllRetries(t *testing.T) {
	if len(defaultRetryDelays) != 3 {
		t.Fatalf("expected 3 default retry delays, got %d", len(defaultRetryDelays))
	}

	var attempts atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attempts.Add(1)
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":"ingest_conflict_retry"}`))
	}))
	defer srv.Close()

	client := newTestClient("0.1.0")
	client.RetryDelays = []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond}

	_, err := client.IngestEventsWithBackfillIDProgress(
		context.Background(), srv.URL, "tok", []model.UsageEvent{makeSampleUsageEvent(1)}, time.Now().UTC(), true, "bf_20261210T120000Z_55667788", nil,
	)
	var httpErr *HTTPStatusError
	if !errors.As(err, &httpErr) || httpErr.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected final HTTP 503 error, got %v", err)
	}
	if attempts.Load() != 4 {
		t.Fatalf("expected 4 total attempts (1 initial + 3 retries), got %d", attempts.Load())
	}
}

func TestClient_Ingest413SplitsImmediatelyWithoutRetrying(t *testing.T) {
	var attempts atomic.Int32
	var seenCounts []int
	var mu sync.Mutex

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attempts.Add(1)
		var batch model.IngestBatch
		if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		mu.Lock()
		seenCounts = append(seenCounts, len(batch.Events))
		mu.Unlock()

		if len(batch.Events) > 1 {
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			_, _ = w.Write([]byte(`{"error":"payload_too_large"}`))
			return
		}
		_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
			AcceptedCount: len(batch.Events),
			ServerTimeUTC: "2026-12-10T12:00:05Z",
		})
	}))
	defer srv.Close()

	client := newTestClient("0.1.0")
	client.RetryDelays = []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond}

	events := []model.UsageEvent{makeSampleUsageEvent(1), makeSampleUsageEvent(2)}
	summary, err := client.IngestEventsWithBackfillIDProgress(
		context.Background(), srv.URL, "tok", events, time.Now().UTC(), true, "bf_20261210T120000Z_66778899", nil,
	)
	if err != nil {
		t.Fatalf("expected 413 split to succeed, got: %v", err)
	}
	if attempts.Load() != 3 {
		t.Fatalf("expected 3 attempts (1x 2-event 413 + 2x 1-event 200, no 413 retry), got %d (counts=%v)", attempts.Load(), seenCounts)
	}
	if summary.BatchesSent != 2 || summary.AcceptedCount != 2 {
		t.Fatalf("unexpected summary: %+v", summary)
	}
}

func TestClient_IngestRetryOnTransientTransportErrors(t *testing.T) {
	var attempts atomic.Int32
	client := &Client{
		HTTPClient: &http.Client{
			Timeout: 5 * time.Second,
			Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				switch attempts.Add(1) {
				case 1:
					return nil, io.EOF
				case 2:
					return nil, io.ErrUnexpectedEOF
				case 3:
					return nil, &net.OpError{Op: "read", Net: "tcp", Err: errors.New("connection reset by peer")}
				default:
					body, _ := json.Marshal(model.IngestBatchResponse{
						AcceptedCount: 1,
						ServerTimeUTC: "2026-12-10T12:00:05Z",
					})
					return &http.Response{
						StatusCode: http.StatusOK,
						Header:     make(http.Header),
						Body:       io.NopCloser(bytes.NewReader(body)),
					}, nil
				}
			}),
		},
		AgentVersion:          "0.1.0",
		AllowInsecureLoopback: true,
		RetryDelays:           []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond},
	}

	summary, err := client.IngestEventsWithBackfillIDProgress(
		context.Background(), "https://hub.example.com", "tok", []model.UsageEvent{makeSampleUsageEvent(1)}, time.Now().UTC(), true, "bf_20261210T120000Z_00112233", nil,
	)
	if err != nil {
		t.Fatalf("expected transient transport errors to retry and succeed, got: %v", err)
	}
	if attempts.Load() != 4 || summary.AcceptedCount != 1 {
		t.Fatalf("attempts=%d summary=%+v, want 4 attempts and 1 accepted", attempts.Load(), summary)
	}
}

func TestDaemon_BackfillRespectsContextCancellation(t *testing.T) {
	dir := t.TempDir()
	brainDir := filepath.Join(dir, "brain")
	dataDir := filepath.Join(dir, "data")
	convDir := filepath.Join(brainDir, "conv-cancel", ".system_generated", "logs")
	if err := os.MkdirAll(convDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(convDir, "transcript.jsonl"), []byte(`{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":50,"output_tokens":10,"event_ts":"2026-12-08T05:00:00Z"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		WatchRoots:    []config.WatchRoot{{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brainDir, Enabled: true}},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         "https://hub.example.com",
			UserID:         "alice",
			DeviceID:       "mbp",
			EnrolledAt:     "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state", "quota-home-ultra.json"),
			AccountFilter:  config.AccountFilter{Enabled: true, FamilyEmails: []string{"alice@gmail.com"}, IgnoreGcpTosAccounts: true},
		}},
	}
	d, err := NewDaemon(cfg, &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}, dataDir,
		WithBackfillOnly(),
		WithLogger(log.New(io.Discard, "", 0)),
		WithIdentityResolver(func(clientApp, rootPath, t3InstanceID string) IdentityHint {
			return IdentityHint{AccountEmail: "alice@gmail.com"}
		}),
	)
	if err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := d.Backfill(ctx, BackfillOptions{
		Since:  time.Date(2026, 12, 8, 0, 0, 0, 0, time.UTC),
		DryRun: true,
	}); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}

	// Also verify cancellation mid-discover/parse via OnProgress callback.
	ctx2, cancel2 := context.WithCancel(context.Background())
	_, err = d.Backfill(ctx2, BackfillOptions{
		Since:  time.Date(2026, 12, 8, 0, 0, 0, 0, time.UTC),
		DryRun: true,
		OnProgress: func(p BackfillProgress) {
			if p.Stage == BackfillStageDiscover {
				cancel2()
			}
		},
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled after OnProgress cancel, got %v", err)
	}
}

func TestDaemon_BackfillProgressFilesSkipped(t *testing.T) {
	dir := t.TempDir()
	brainDir := filepath.Join(dir, "brain")
	dataDir := filepath.Join(dir, "data")

	ownedDir := filepath.Join(brainDir, "conv-owned", ".system_generated", "logs")
	conflictDir := filepath.Join(brainDir, "conv-conflict", ".system_generated", "logs")
	unownedDir := filepath.Join(brainDir, "conv-unowned", ".system_generated", "logs")
	for _, d := range []string{ownedDir, conflictDir, unownedDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	line := `{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":50,"output_tokens":10,"event_ts":"2026-12-08T05:00:00Z"}` + "\n"
	for _, f := range []string{
		filepath.Join(ownedDir, "transcript.jsonl"),
		filepath.Join(conflictDir, "transcript.jsonl"),
		filepath.Join(unownedDir, "transcript.jsonl"),
	} {
		if err := os.WriteFile(f, []byte(line), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		WatchRoots:    []config.WatchRoot{{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brainDir, Enabled: true}},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         "https://hub.example.com",
			UserID:         "alice",
			DeviceID:       "mbp",
			EnrolledAt:     "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state", "quota-home-ultra.json"),
			AccountFilter:  config.AccountFilter{Enabled: true, FamilyEmails: []string{"alice@gmail.com"}, IgnoreGcpTosAccounts: true},
		}},
	}
	d, err := NewDaemon(cfg, &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}, dataDir,
		WithBackfillOnly(),
		WithLogger(log.New(io.Discard, "", 0)),
		WithIdentityResolver(func(clientApp, rootPath, t3InstanceID string) IdentityHint {
			return IdentityHint{AccountEmail: "alice@gmail.com"}
		}),
	)
	if err != nil {
		t.Fatal(err)
	}

	groupKey := d.keyForBinding(&cfg.Groups[0])
	d.scan.SetOwner(conversationOwnerKey("agy_app", "conv-owned"), spool.ConversationOwner{
		GroupID:    groupKey,
		EmailHash:  model.HashAccountEmail("alice@gmail.com"),
		VerifiedAt: "2026-12-08T04:00:00Z",
	})
	d.scan.SetOwner(conversationOwnerKey("agy_app", "conv-conflict"), spool.ConversationOwner{
		GroupID:    "other-group",
		EmailHash:  model.HashAccountEmail("bob@gmail.com"),
		VerifiedAt: "2026-12-08T04:00:00Z",
	})

	var lastParse BackfillProgress
	hasParse := false
	res, err := d.Backfill(context.Background(), BackfillOptions{
		Since:     time.Date(2026, 12, 8, 0, 0, 0, 0, time.UTC),
		DryRun:    true,
		OwnedOnly: true,
		OnProgress: func(p BackfillProgress) {
			if p.Stage == BackfillStageParse {
				lastParse = p
				hasParse = true
			}
		},
	})
	if err != nil {
		t.Fatalf("Backfill failed: %v", err)
	}
	if !hasParse {
		t.Fatalf("expected parse progress callbacks")
	}
	if lastParse.FilesDone != 3 || lastParse.FilesTotal != 3 || lastParse.FilesSkipped != 2 || lastParse.EventsMatched != 1 {
		t.Fatalf("unexpected final parse progress: %+v", lastParse)
	}
	if res.SkippedConflictFiles != 1 || res.SkippedOwnedOnlyFiles != 1 {
		t.Fatalf("unexpected skipped file counts in result: conflict=%d owned_only=%d", res.SkippedConflictFiles, res.SkippedOwnedOnlyFiles)
	}
}
