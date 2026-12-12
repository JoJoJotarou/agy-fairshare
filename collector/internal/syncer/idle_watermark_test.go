package syncer

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
)

func TestClient_SendWatermarkHeartbeat(t *testing.T) {
	t.Run("validation_errors", func(t *testing.T) {
		c := NewClient("0.2.0")
		if _, err := c.SendWatermarkHeartbeat(context.Background(), "http://hub.example.com", "tok", time.Now().UTC()); !errors.Is(err, ErrInsecureHubURL) {
			t.Fatalf("expected ErrInsecureHubURL, got %v", err)
		}

		cLoop := newTestClient("0.2.0")
		if _, err := cLoop.SendWatermarkHeartbeat(context.Background(), "http://127.0.0.1:8080", "tok", time.Time{}); err == nil {
			t.Fatalf("expected error for zero logsFlushedUntil")
		}
	})

	t.Run("sends_empty_events_payload_and_keeps_IngestBatch_noop", func(t *testing.T) {
		var mu sync.Mutex
		var rawBody []byte
		var authHeader string
		var calls atomic.Int32

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			calls.Add(1)
			b, err := io.ReadAll(r.Body)
			if err != nil {
				t.Fatal(err)
			}
			mu.Lock()
			rawBody = b
			authHeader = r.Header.Get("Authorization")
			mu.Unlock()

			_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
				AcceptedCount: 0,
				ServerTimeUTC: "2026-12-10T12:15:00Z",
			})
		}))
		defer srv.Close()

		c := newTestClient("0.2.0")
		c.NowFunc = func() time.Time {
			return time.Date(2026, 12, 10, 12, 15, 5, 0, time.UTC)
		}

		// Existing IngestBatch no-op guard for empty events must remain intact.
		noopResp, err := c.IngestBatch(context.Background(), srv.URL, "tok-secret", model.IngestBatch{
			LogsFlushedUntil: "2026-12-10T12:15:00Z",
			Events:           []model.UsageEvent{},
		})
		if err != nil {
			t.Fatalf("IngestBatch empty noop failed: %v", err)
		}
		if noopResp == nil || calls.Load() != 0 {
			t.Fatalf("expected IngestBatch with empty events to perform 0 HTTP calls, got %d", calls.Load())
		}

		wm := time.Date(2026, 12, 10, 12, 15, 0, 500000000, time.UTC)
		resp, err := c.SendWatermarkHeartbeat(context.Background(), srv.URL, "tok-secret", wm)
		if err != nil {
			t.Fatalf("SendWatermarkHeartbeat failed: %v", err)
		}
		if resp == nil || resp.ServerTimeUTC != "2026-12-10T12:15:00Z" {
			t.Fatalf("unexpected response: %+v", resp)
		}
		if calls.Load() != 1 {
			t.Fatalf("expected 1 HTTP call, got %d", calls.Load())
		}

		mu.Lock()
		defer mu.Unlock()
		if authHeader != "Bearer tok-secret" {
			t.Fatalf("Authorization header = %q, want %q", authHeader, "Bearer tok-secret")
		}

		var decoded map[string]any
		if err := json.Unmarshal(rawBody, &decoded); err != nil {
			t.Fatalf("decode raw JSON failed: %v", err)
		}
		if _, hasBatchID := decoded["batch_id"]; hasBatchID {
			t.Fatalf("expected batch_id omitted, got %v", decoded["batch_id"])
		}
		if decoded["schema_version"] != model.SchemaVersion {
			t.Fatalf("schema_version = %v, want %s", decoded["schema_version"], model.SchemaVersion)
		}
		if decoded["client_sent_at"] != "2026-12-10T12:15:05Z" {
			t.Fatalf("client_sent_at = %v, want 2026-12-10T12:15:05Z", decoded["client_sent_at"])
		}
		if decoded["logs_flushed_until"] != "2026-12-10T12:15:00Z" {
			t.Fatalf("logs_flushed_until = %v, want 2026-12-10T12:15:00Z", decoded["logs_flushed_until"])
		}
		if decoded["agent_version"] != "0.2.0" {
			t.Fatalf("agent_version = %v, want 0.2.0", decoded["agent_version"])
		}
		if decoded["is_backfill"] != false {
			t.Fatalf("is_backfill = %v, want false", decoded["is_backfill"])
		}
		evs, ok := decoded["events"].([]any)
		if !ok || len(evs) != 0 {
			t.Fatalf("expected events to be empty JSON array [], got %#v", decoded["events"])
		}
	})
}

func newIdleWatermarkTestDaemon(t *testing.T, hubURL string, enrolledAt string, nowFn func() time.Time) (*Daemon, string) {
	t.Helper()
	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		Upload:        config.UploadConfig{DebounceSeconds: 1, MaxBatchSeconds: 5, StatePollSeconds: 60},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         hubURL,
			UserID:         "alice",
			DeviceID:       "mbp",
			EnrolledAt:     enrolledAt,
			StateCachePath: filepath.Join(dataDir, "state-home-ultra.json"),
			AccountFilter:  config.AccountFilter{Enabled: true, FamilyEmails: []string{"alice@gmail.com"}},
		}},
	}
	tokens := &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok-live"}}
	d, err := NewDaemon(cfg, tokens, dataDir,
		WithClient(newTestClient("0.2.0")),
		WithLogger(log.New(io.Discard, "", 0)),
		WithNowFunc(nowFn),
	)
	if err != nil {
		t.Fatal(err)
	}
	return d, "home-ultra"
}

func TestDaemon_SendIdleWatermarks_IntervalAndZeroWatermark(t *testing.T) {
	var mu sync.Mutex
	var received []model.IngestBatch

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/ingest" {
			http.NotFound(w, r)
			return
		}
		var batch model.IngestBatch
		if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		mu.Lock()
		received = append(received, batch)
		mu.Unlock()
		_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
			AcceptedCount: 0,
			ServerTimeUTC: "2026-12-10T12:00:00Z",
		})
	}))
	defer srv.Close()

	now := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	d, groupID := newIdleWatermarkTestDaemon(t, srv.URL, "2026-12-10T11:55:00Z", func() time.Time { return now })

	// 1. Before 15 minutes have elapsed since confirmedWM (11:55 -> 12:00 = 5m): must be a no-op.
	d.ScanLogs()
	if err := d.SendIdleWatermarks(context.Background()); err != nil {
		t.Fatalf("SendIdleWatermarks failed: %v", err)
	}
	mu.Lock()
	gotCalls := len(received)
	mu.Unlock()
	if gotCalls != 0 {
		t.Fatalf("expected 0 HTTP calls within 15m of confirmedWM, got %d", gotCalls)
	}

	// 2. At 11:55 + 14m59s -> still < 15m -> no-op.
	now = time.Date(2026, 12, 10, 12, 9, 59, 0, time.UTC)
	d.ScanLogs()
	if err := d.SendIdleWatermarks(context.Background()); err != nil {
		t.Fatalf("SendIdleWatermarks failed: %v", err)
	}
	mu.Lock()
	gotCalls = len(received)
	mu.Unlock()
	if gotCalls != 0 {
		t.Fatalf("expected 0 HTTP calls at 14m59s, got %d", gotCalls)
	}

	// 3. At 11:55 + 15m00s -> sends heartbeat with empty events and advances watermark.
	now = time.Date(2026, 12, 10, 12, 10, 0, 0, time.UTC)
	d.ScanLogs()
	if err := d.SendIdleWatermarks(context.Background()); err != nil {
		t.Fatalf("SendIdleWatermarks at 15m failed: %v", err)
	}
	mu.Lock()
	if len(received) != 1 {
		mu.Unlock()
		t.Fatalf("expected 1 HTTP call at 15m, got %d", len(received))
	}
	b := received[0]
	mu.Unlock()
	if b.IsBackfill {
		t.Fatalf("expected is_backfill=false")
	}
	if b.Events == nil || len(b.Events) != 0 {
		t.Fatalf("expected non-nil empty events slice, got %#v", b.Events)
	}
	if b.LogsFlushedUntil != "2026-12-10T12:10:00Z" {
		t.Fatalf("logs_flushed_until = %q, want 2026-12-10T12:10:00Z", b.LogsFlushedUntil)
	}
	if gotWM := d.LastConfirmedFlushedUntil(groupID); !gotWM.Equal(now) {
		t.Fatalf("LastConfirmedFlushedUntil = %v, want %v", gotWM, now)
	}
	if persisted, ok := d.syncState.GetWatermark(groupID); !ok || !persisted.Equal(now) {
		t.Fatalf("persisted watermark = (%v, %v), want %v", persisted, ok, now)
	}

	// 4. Subsequent call immediately after -> no-op (scannedAt == confirmedWM).
	if err := d.SendIdleWatermarks(context.Background()); err != nil {
		t.Fatalf("SendIdleWatermarks repeat failed: %v", err)
	}
	mu.Lock()
	gotCalls = len(received)
	mu.Unlock()
	if gotCalls != 1 {
		t.Fatalf("expected still 1 HTTP call right after commit, got %d", gotCalls)
	}

	// 5. When lastConfirmedFlushedUntil is zero, SendIdleWatermarks sends immediately after ScanLogs().
	d.mu.Lock()
	d.groups[groupID].lastConfirmedFlushedUntil = time.Time{}
	d.mu.Unlock()
	now = now.Add(5 * time.Second)
	d.ScanLogs()
	if err := d.SendIdleWatermarks(context.Background()); err != nil {
		t.Fatalf("SendIdleWatermarks with zero confirmedWM failed: %v", err)
	}
	mu.Lock()
	gotCalls = len(received)
	mu.Unlock()
	if gotCalls != 2 {
		t.Fatalf("expected 2nd HTTP call when confirmedWM is zero, got %d", gotCalls)
	}
	if gotWM := d.LastConfirmedFlushedUntil(groupID); !gotWM.Equal(now) {
		t.Fatalf("LastConfirmedFlushedUntil = %v, want %v", gotWM, now)
	}
}

func TestDaemon_SendIdleWatermarks_P16SafetyGates(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{ServerTimeUTC: "2026-12-10T12:30:00Z"})
	}))
	defer srv.Close()

	now := time.Date(2026, 12, 10, 12, 30, 0, 0, time.UTC)
	initialWM := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
	d, groupID := newIdleWatermarkTestDaemon(t, srv.URL, initialWM.Format(time.RFC3339), func() time.Time { return now })

	// 1. Before ScanLogs() runs (pendingScannedAt is zero): 0 HTTP calls, watermark unchanged.
	if err := d.SendIdleWatermarks(context.Background()); err != nil {
		t.Fatalf("SendIdleWatermarks pre-scan failed: %v", err)
	}
	if calls.Load() != 0 {
		t.Fatalf("expected 0 calls before ScanLogs(), got %d", calls.Load())
	}
	if !d.LastConfirmedFlushedUntil(groupID).Equal(initialWM) {
		t.Fatalf("watermark changed before ScanLogs()")
	}

	// Complete a clean scan so pendingScannedAt = now (30m after initialWM).
	d.ScanLogs()

	// 2. When spool has pending events (pendingCount > 0): 0 HTTP calls, watermark MUST NOT advance.
	if err := d.Spool().Enqueue(groupID, []model.UsageEvent{makeSampleUsageEvent(1)}); err != nil {
		t.Fatal(err)
	}
	if err := d.SendIdleWatermarks(context.Background()); err != nil {
		t.Fatalf("SendIdleWatermarks with pending spool failed: %v", err)
	}
	if calls.Load() != 0 {
		t.Fatalf("expected 0 calls when spool has pending events, got %d", calls.Load())
	}
	if !d.LastConfirmedFlushedUntil(groupID).Equal(initialWM) {
		t.Fatalf("watermark advanced while spool had pending events!")
	}

	// Ack the pending event so spool is empty again, then set spoolBlocked = true.
	if err := d.Spool().AckIDs(groupID, map[string]struct{}{makeSampleUsageEvent(1).EventID: {}}); err != nil {
		t.Fatal(err)
	}
	d.mu.Lock()
	d.groups[groupID].spoolBlocked = true
	d.mu.Unlock()

	// 3. When spoolBlocked == true: 0 HTTP calls, watermark MUST NOT advance.
	if err := d.SendIdleWatermarks(context.Background()); err != nil {
		t.Fatalf("SendIdleWatermarks when spoolBlocked failed: %v", err)
	}
	if calls.Load() != 0 {
		t.Fatalf("expected 0 calls when spoolBlocked == true, got %d", calls.Load())
	}
	if !d.LastConfirmedFlushedUntil(groupID).Equal(initialWM) {
		t.Fatalf("watermark advanced while spoolBlocked == true!")
	}
}

func TestDaemon_SendIdleWatermarks_ErrorHandling_401_503_400(t *testing.T) {
	t.Run("401_revokes_group", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Error(w, `{"error":"unauthorized"}`, http.StatusUnauthorized)
		}))
		defer srv.Close()

		now := time.Date(2026, 12, 10, 12, 30, 0, 0, time.UTC)
		initialWM := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
		d, groupID := newIdleWatermarkTestDaemon(t, srv.URL, initialWM.Format(time.RFC3339), func() time.Time { return now })
		d.ScanLogs()

		if err := d.SendIdleWatermarks(context.Background()); err != nil {
			t.Fatalf("expected nil error on 401 revocation, got %v", err)
		}
		if !d.IsGroupRevoked(groupID) {
			t.Fatalf("expected group to be marked revoked on HTTP 401")
		}
		if !d.LastConfirmedFlushedUntil(groupID).Equal(initialWM) {
			t.Fatalf("watermark advanced on HTTP 401")
		}
	})

	t.Run("503_does_not_advance_watermark_and_does_not_block_normal_uploads", func(t *testing.T) {
		var status atomic.Int32
		status.Store(http.StatusServiceUnavailable)
		var normalUploads atomic.Int32

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var batch model.IngestBatch
			if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			if len(batch.Events) > 0 {
				normalUploads.Add(1)
				_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
					AcceptedCount: len(batch.Events),
					ServerTimeUTC: "2026-12-10T12:30:05Z",
				})
				return
			}
			w.WriteHeader(int(status.Load()))
			_, _ = w.Write([]byte(`{"error":"service_unavailable"}`))
		}))
		defer srv.Close()

		now := time.Date(2026, 12, 10, 12, 30, 0, 0, time.UTC)
		initialWM := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
		d, groupID := newIdleWatermarkTestDaemon(t, srv.URL, initialWM.Format(time.RFC3339), func() time.Time { return now })
		d.ScanLogs()

		if err := d.SendIdleWatermarks(context.Background()); err == nil {
			t.Fatalf("expected error on HTTP 503")
		}
		if !d.LastConfirmedFlushedUntil(groupID).Equal(initialWM) {
			t.Fatalf("watermark must NOT advance on HTTP 503")
		}

		// Verify nextRetryAfter was NOT set so normal event uploads are completely unblocked!
		d.mu.Lock()
		retryAfter := d.groups[groupID].nextRetryAfter
		idleAfter := d.groups[groupID].nextIdleHeartbeatAfter
		d.mu.Unlock()
		if !retryAfter.IsZero() {
			t.Fatalf("expected nextRetryAfter to remain zero, got %v", retryAfter)
		}
		if !idleAfter.After(now) {
			t.Fatalf("expected nextIdleHeartbeatAfter in the future, got %v", idleAfter)
		}

		// Normal event upload immediately afterwards (force=false) MUST NOT be blocked.
		if err := d.Spool().Enqueue(groupID, []model.UsageEvent{makeSampleUsageEvent(42)}); err != nil {
			t.Fatal(err)
		}
		d.markGroupQueued(groupID, now)
		now = now.Add(5 * time.Second)
		if err := d.FlushDueGroups(context.Background(), false); err != nil {
			t.Fatalf("FlushDueGroups failed after idle 503: %v", err)
		}
		if normalUploads.Load() != 1 {
			t.Fatalf("expected normal upload to proceed without backoff block, got %d", normalUploads.Load())
		}
	})

	t.Run("400_old_server_backs_off_15m_without_returning_error_or_setting_nextRetryAfter", func(t *testing.T) {
		var heartbeatCalls atomic.Int32
		var normalUploads atomic.Int32

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var batch model.IngestBatch
			if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			if len(batch.Events) == 0 {
				heartbeatCalls.Add(1)
				http.Error(w, `{"error":"bad_request","message":"events must contain at least 1 item"}`, http.StatusBadRequest)
				return
			}
			normalUploads.Add(1)
			_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
				AcceptedCount: len(batch.Events),
				ServerTimeUTC: "2026-12-10T12:30:05Z",
			})
		}))
		defer srv.Close()

		now := time.Date(2026, 12, 10, 12, 30, 0, 0, time.UTC)
		initialWM := time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC)
		d, groupID := newIdleWatermarkTestDaemon(t, srv.URL, initialWM.Format(time.RFC3339), func() time.Time { return now })
		d.ScanLogs()

		// 1. Old server returns HTTP 400 -> SendIdleWatermarks returns nil, watermark stays unchanged.
		if err := d.SendIdleWatermarks(context.Background()); err != nil {
			t.Fatalf("expected nil error on HTTP 400 old-server compat, got %v", err)
		}
		if heartbeatCalls.Load() != 1 {
			t.Fatalf("expected 1 heartbeat attempt, got %d", heartbeatCalls.Load())
		}
		if !d.LastConfirmedFlushedUntil(groupID).Equal(initialWM) {
			t.Fatalf("watermark must NOT advance on HTTP 400")
		}

		d.mu.Lock()
		retryAfter := d.groups[groupID].nextRetryAfter
		idleAfter := d.groups[groupID].nextIdleHeartbeatAfter
		d.mu.Unlock()
		if !retryAfter.IsZero() {
			t.Fatalf("expected nextRetryAfter to remain zero on HTTP 400, got %v", retryAfter)
		}
		if !idleAfter.Equal(now.Add(idleWatermarkHeartbeatInterval)) {
			t.Fatalf("nextIdleHeartbeatAfter = %v, want %v", idleAfter, now.Add(idleWatermarkHeartbeatInterval))
		}

		// 2. Within 15m backoff window, SendIdleWatermarks makes 0 HTTP calls.
		now = now.Add(14 * time.Minute)
		d.ScanLogs()
		if err := d.SendIdleWatermarks(context.Background()); err != nil {
			t.Fatalf("SendIdleWatermarks during 400 backoff failed: %v", err)
		}
		if heartbeatCalls.Load() != 1 {
			t.Fatalf("expected still 1 heartbeat call during 15m backoff, got %d", heartbeatCalls.Load())
		}

		// 3. After 15m backoff expires (still idle, empty spool), heartbeat retries once.
		now = now.Add(1 * time.Minute)
		d.ScanLogs()
		if err := d.SendIdleWatermarks(context.Background()); err != nil {
			t.Fatalf("SendIdleWatermarks after 15m backoff failed: %v", err)
		}
		if heartbeatCalls.Load() != 2 {
			t.Fatalf("expected 2nd heartbeat attempt after 15m backoff, got %d", heartbeatCalls.Load())
		}

		// 4. Normal event upload with force=false is completely unaffected even while 15m heartbeat backoff is active.
		if err := d.Spool().Enqueue(groupID, []model.UsageEvent{makeSampleUsageEvent(99)}); err != nil {
			t.Fatal(err)
		}
		d.markGroupQueued(groupID, now)
		now = now.Add(5 * time.Second)
		if err := d.FlushDueGroups(context.Background(), false); err != nil {
			t.Fatalf("FlushDueGroups failed after idle 400: %v", err)
		}
		if normalUploads.Load() != 1 {
			t.Fatalf("expected normal upload to proceed unaffected, got %d", normalUploads.Load())
		}
	})
}

func TestDaemon_Run_StartupSendsIdleWatermarkHeartbeat(t *testing.T) {
	heartbeatCh := make(chan model.IngestBatch, 4)
	stateCalledCh := make(chan struct{}, 4)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/ingest":
			var batch model.IngestBatch
			if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
				AcceptedCount: 0,
				ServerTimeUTC: "2026-12-10T12:30:00Z",
			})
			heartbeatCh <- batch
		case "/v1/state":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(sampleStateJSON("home-ultra", 90.0, "2026-12-10T12:30:00Z")))
			select {
			case stateCalledCh <- struct{}{}:
			default:
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	now := time.Date(2026, 12, 10, 12, 30, 0, 0, time.UTC)
	d, groupID := newIdleWatermarkTestDaemon(t, srv.URL, "2026-12-10T12:00:00Z", func() time.Time { return now })
	d.scanInterval = 20 * time.Millisecond

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	doneCh := make(chan error, 1)
	go func() {
		doneCh <- d.Run(ctx)
	}()

	select {
	case batch := <-heartbeatCh:
		if batch.IsBackfill || len(batch.Events) != 0 || batch.LogsFlushedUntil != "2026-12-10T12:30:00Z" {
			t.Fatalf("unexpected startup idle heartbeat batch: %+v", batch)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for startup idle watermark heartbeat")
	}

	// Wait until PollStates starts (strictly after SendIdleWatermarks commits watermark) before cancelling.
	select {
	case <-stateCalledCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for startup state poll after idle heartbeat")
	}

	cancel()
	select {
	case err := <-doneCh:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("daemon did not exit promptly")
	}

	if gotWM := d.LastConfirmedFlushedUntil(groupID); !gotWM.Equal(now) {
		t.Fatalf("LastConfirmedFlushedUntil = %v, want %v", gotWM, now)
	}
}

func TestDaemon_SendIdleWatermarks_IncompleteScanDoesNotAdvanceWatermark(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{ServerTimeUTC: "2026-12-10T12:50:00Z"})
	}))
	defer srv.Close()

	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	rootDir := filepath.Join(dir, "brain-app")
	convDir := filepath.Join(rootDir, "conv-1", ".system_generated", "logs")
	if err := os.MkdirAll(convDir, 0o755); err != nil {
		t.Fatal(err)
	}
	appStoragePath := filepath.Join(dir, "app_storage.json")
	validIdentity := `{"agy.onboarding.lastLoginUsername":"alice@gmail.com"}`
	if err := os.WriteFile(appStoragePath, []byte(validIdentity), 0o600); err != nil {
		t.Fatal(err)
	}
	transcriptPath := filepath.Join(convDir, "transcript.jsonl")
	if err := os.WriteFile(transcriptPath, []byte(""), 0o600); err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 12, 10, 12, 30, 0, 0, time.UTC)
	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		Upload:        config.UploadConfig{DebounceSeconds: 1, MaxBatchSeconds: 5, StatePollSeconds: 60},
		WatchRoots: []config.WatchRoot{{
			SourceRootID: "agy_app",
			ClientApp:    "antigravity-app",
			Path:         rootDir,
			Enabled:      true,
		}},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         srv.URL,
			UserID:         "alice",
			DeviceID:       "mbp",
			EnrolledAt:     "2026-12-10T12:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state-home-ultra.json"),
			AccountFilter: config.AccountFilter{
				Enabled:              true,
				FamilyEmails:         []string{"alice@gmail.com"},
				IgnoreGcpTosAccounts: true,
				AppStoragePath:       &appStoragePath,
			},
		}},
	}
	tokens := &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok-live"}}
	d, err := NewDaemon(cfg, tokens, dataDir,
		WithClient(newTestClient("0.2.0")),
		WithLogger(log.New(io.Discard, "", 0)),
		WithNowFunc(func() time.Time { return now }),
	)
	if err != nil {
		t.Fatal(err)
	}

	// 1. Initial clean baseline scan + idle heartbeat advances watermark to 12:30.
	d.ScanLogs()
	if err := d.SendIdleWatermarks(context.Background()); err != nil {
		t.Fatalf("baseline SendIdleWatermarks failed: %v", err)
	}
	if calls.Load() != 1 || !d.LastConfirmedFlushedUntil("home-ultra").Equal(now) {
		t.Fatalf("baseline heartbeat failed: calls=%d wm=%v", calls.Load(), d.LastConfirmedFlushedUntil("home-ultra"))
	}

	// 2. Append a new eligible transcript line and corrupt app_storage.json (transient identity error).
	now = now.Add(20 * time.Minute)
	newLine := `{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":1000,"output_tokens":500,"event_ts":"2026-12-10T12:45:00Z"}` + "\n"
	if err := os.WriteFile(transcriptPath, []byte(newLine), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(appStoragePath, []byte("{truncated"), 0o600); err != nil {
		t.Fatal(err)
	}
	d.ScanLogs()
	if err := d.SendIdleWatermarks(context.Background()); err != nil {
		t.Fatalf("SendIdleWatermarks after transient identity error failed: %v", err)
	}
	if calls.Load() != 1 {
		t.Fatalf("expected 0 new idle heartbeats after incomplete transient scan, got %d total calls", calls.Load())
	}

	// Restore valid identity; on non-root Unix also verify unreadable transcript.jsonl blocks pendingScannedAt.
	if err := os.WriteFile(appStoragePath, []byte(validIdentity), 0o600); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && os.Geteuid() != 0 {
		if err := os.Chmod(transcriptPath, 0o000); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = os.Chmod(transcriptPath, 0o600) }()

		now = now.Add(20 * time.Minute)
		d.ScanLogs()
		if err := d.SendIdleWatermarks(context.Background()); err != nil {
			t.Fatalf("SendIdleWatermarks after ParseUsageFileDetailed error failed: %v", err)
		}
		if calls.Load() != 1 {
			t.Fatalf("expected 0 new idle heartbeats when ParseUsageFileDetailed fails, got %d total calls", calls.Load())
		}
		if err := os.Chmod(transcriptPath, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// 3. Once readable again, ScanLogs enqueues the pending line cleanly (spool > 0 still blocks idle heartbeat).
	if got := d.ScanLogs(); got == 0 {
		t.Fatalf("expected ScanLogs to enqueue event once transcript is readable")
	}
	if err := d.SendIdleWatermarks(context.Background()); err != nil {
		t.Fatalf("SendIdleWatermarks with newly enqueued event failed: %v", err)
	}
	if calls.Load() != 1 {
		t.Fatalf("expected 0 idle heartbeats while newly recovered event sits in spool, got %d", calls.Load())
	}
}
