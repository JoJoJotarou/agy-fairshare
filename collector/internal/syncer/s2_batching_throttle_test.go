package syncer

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/spool"
)

func TestBatchIDDeterminismAndMaxBatchSize100(t *testing.T) {
	if MaxIngestBatchEvents != 100 {
		t.Fatalf("expected MaxIngestBatchEvents=100, got %d", MaxIngestBatchEvents)
	}
	if empty := model.DeterministicBatchID(nil); empty != "" {
		t.Fatalf("expected empty batch_id for empty slice, got %q", empty)
	}

	ev1 := makeSampleUsageEvent(1)
	ev2 := makeSampleUsageEvent(2)
	ev3 := makeSampleUsageEvent(3)

	idA := model.DeterministicBatchID([]model.UsageEvent{ev1, ev2, ev3})
	idB := model.DeterministicBatchID([]model.UsageEvent{ev3, ev1, ev2})
	if idA == "" || idA != idB {
		t.Fatalf("expected identical batch_id regardless of order, got %q vs %q", idA, idB)
	}
	if len(idA) < 8 || len(idA) > 96 {
		t.Fatalf("expected batch_id length 8..96, got %d (%q)", len(idA), idA)
	}
	batchIDRe := regexp.MustCompile(`^[a-zA-Z0-9._:-]+$`)
	if !batchIDRe.MatchString(idA) {
		t.Fatalf("batch_id %q does not match server regex", idA)
	}
	if idDiff := model.DeterministicBatchID([]model.UsageEvent{ev1, ev2}); idDiff == idA {
		t.Fatalf("expected different batch_id for different event sets, both got %q", idA)
	}

	var mu sync.Mutex
	var seenBatchIDs []string
	var seenCounts []int
	failFirst := atomic.Bool{}
	failFirst.Store(true)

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
		if len(batch.Events) > 100 {
			http.Error(w, "batch > 100 events", http.StatusRequestEntityTooLarge)
			return
		}
		wantID := model.DeterministicBatchID(batch.Events)
		if batch.BatchID != wantID {
			http.Error(w, fmt.Sprintf("unexpected batch_id %q != %q", batch.BatchID, wantID), http.StatusBadRequest)
			return
		}
		mu.Lock()
		seenBatchIDs = append(seenBatchIDs, batch.BatchID)
		seenCounts = append(seenCounts, len(batch.Events))
		mu.Unlock()

		if failFirst.CompareAndSwap(true, false) {
			http.Error(w, `{"error":"transient"}`, http.StatusServiceUnavailable)
			return
		}
		_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
			AcceptedCount: len(batch.Events),
			Rejected:      []model.IngestRejectedItem{},
			ServerTimeUTC: "2026-12-08T12:00:00Z",
		})
	}))
	defer srv.Close()

	// 1. Client.IngestEvents chunks 250 events into 100 + 100 + 50 (never > 100).
	client := newTestClient("0.1.0")
	events := make([]model.UsageEvent, 250)
	for i := range events {
		events[i] = makeSampleUsageEvent(i + 1)
	}
	failFirst.Store(false)
	summary, err := client.IngestEvents(context.Background(), srv.URL, "tok", events, time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC), false)
	if err != nil {
		t.Fatalf("IngestEvents failed: %v", err)
	}
	if summary.BatchesSent != 3 {
		t.Fatalf("expected 3 batches (100+100+50), got %d (counts=%v)", summary.BatchesSent, seenCounts)
	}
	if seenCounts[0] != 100 || seenCounts[1] != 100 || seenCounts[2] != 50 {
		t.Fatalf("expected chunk counts [100 100 50], got %v", seenCounts)
	}

	// 2. Live Daemon flush retry after 503 sends the EXACT same batch_id for the same chunk.
	mu.Lock()
	seenBatchIDs = nil
	seenCounts = nil
	mu.Unlock()
	failFirst.Store(true)

	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		Upload:        config.UploadConfig{DebounceSeconds: 30, MaxBatchSeconds: 30, StatePollSeconds: 180},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         srv.URL,
			UserID:         "alice",
			DeviceID:       "mbp",
			EnrolledAt:     "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state", "quota-home-ultra.json"),
			AccountFilter:  config.AccountFilter{Enabled: true, FamilyEmails: []string{"alice@gmail.com"}},
		}},
	}
	d, err := NewDaemon(cfg, &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}, dataDir,
		WithClient(client),
		WithLogger(log.New(io.Discard, "", 0)),
	)
	if err != nil {
		t.Fatal(err)
	}
	if err := d.Spool().Enqueue("home-ultra", events[:25]); err != nil {
		t.Fatal(err)
	}
	if err := d.FlushDueGroups(context.Background(), true); err == nil {
		t.Fatalf("expected transient 503 error on first attempt")
	}
	if err := d.FlushDueGroups(context.Background(), true); err != nil {
		t.Fatalf("retry FlushDueGroups failed: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(seenBatchIDs) != 2 || seenBatchIDs[0] != seenBatchIDs[1] {
		t.Fatalf("expected identical deterministic batch_id across retry, got %v", seenBatchIDs)
	}
}

func TestDaemon_LiveBatching30sOr50Events_AndNoPostIngestStatePoll(t *testing.T) {
	def := config.DefaultConfig("/tmp/home", "darwin")
	if def.Upload.DebounceSeconds != 30 || def.Upload.MaxBatchSeconds != 30 || def.Upload.StatePollSeconds != 180 {
		t.Fatalf("expected default upload config (30, 30, 180), got %+v", def.Upload)
	}

	var ingestCalls atomic.Int32
	var stateCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/ingest":
			ingestCalls.Add(1)
			var batch model.IngestBatch
			if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
				AcceptedCount: len(batch.Events),
				Rejected:      []model.IngestRejectedItem{},
				ServerTimeUTC: "2026-12-08T12:00:00Z",
			})
		case "/v1/state":
			stateCalls.Add(1)
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("ETag", `W/"v1"`)
			_, _ = w.Write([]byte(sampleStateJSON("home-ultra", 90.0, "2026-12-08T12:00:00Z")))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	dir := t.TempDir()
	brainDir := filepath.Join(dir, "brain")
	dataDir := filepath.Join(dir, "data")
	txPath := filepath.Join(brainDir, "conv-live", ".system_generated", "logs", "transcript.jsonl")
	writeTranscript(t, txPath, "")

	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	var nowMu sync.Mutex
	getNow := func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return now
	}
	advance := func(dt time.Duration) {
		nowMu.Lock()
		now = now.Add(dt)
		nowMu.Unlock()
	}

	// Also verify zero-valued UploadConfig falls back to 30s / 30s / 180s.
	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		WatchRoots:    []config.WatchRoot{{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brainDir, Enabled: true}},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         srv.URL,
			UserID:         "alice",
			DeviceID:       "mbp",
			EnrolledAt:     "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state", "quota-home-ultra.json"),
			AccountFilter:  config.AccountFilter{Enabled: true, FamilyEmails: []string{"alice@gmail.com"}, IgnoreGcpTosAccounts: true},
		}},
	}

	d, err := NewDaemon(cfg, &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}, dataDir,
		WithClient(newTestClient("0.1.0")),
		WithLogger(log.New(io.Discard, "", 0)),
		WithNowFunc(getNow),
		WithIdentityResolver(func(clientApp, rootPath, t3InstanceID string) IdentityHint {
			return IdentityHint{AccountEmail: "alice@gmail.com"}
		}),
	)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	d.ScanLogs() // baseline root

	// 1. Enqueue 10 events (< 50): must wait for 30s debounce/max-batch window!
	var sb10 strings.Builder
	for i := 1; i <= 10; i++ {
		fmt.Fprintf(&sb10, `{"step_index":%d,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":%d,"output_tokens":10,"event_ts":"2026-12-08T12:00:00Z"}`+"\n", i, 100+i)
	}
	appendTranscript(t, txPath, sb10.String())
	if n := d.ScanLogs(); n != 10 {
		t.Fatalf("expected 10 scanned events, got %d", n)
	}

	advance(29 * time.Second)
	if err := d.FlushDueGroups(ctx, false); err != nil {
		t.Fatalf("FlushDueGroups at 29s failed: %v", err)
	}
	if ingestCalls.Load() != 0 {
		t.Fatalf("expected 0 ingest calls at 29s (<30s and <50 events), got %d", ingestCalls.Load())
	}

	advance(1 * time.Second) // 30s elapsed
	if err := d.FlushDueGroups(ctx, false); err != nil {
		t.Fatalf("FlushDueGroups at 30s failed: %v", err)
	}
	if ingestCalls.Load() != 1 {
		t.Fatalf("expected 1 ingest call at 30s, got %d", ingestCalls.Load())
	}
	if stateCalls.Load() != 0 {
		t.Fatalf("expected 0 automatic /v1/state calls right after live ingest flush, got %d", stateCalls.Load())
	}

	// 2. Enqueue 50 events: MUST trigger immediate flush at 0s elapsed without waiting 30s!
	var sb50 strings.Builder
	for i := 11; i <= 60; i++ {
		fmt.Fprintf(&sb50, `{"step_index":%d,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":%d,"output_tokens":10,"event_ts":"2026-12-08T12:00:30Z"}`+"\n", i, 100+i)
	}
	appendTranscript(t, txPath, sb50.String())
	if n := d.ScanLogs(); n != 50 {
		t.Fatalf("expected 50 scanned events, got %d", n)
	}
	if err := d.FlushDueGroups(ctx, false); err != nil {
		t.Fatalf("FlushDueGroups for 50 events failed: %v", err)
	}
	if ingestCalls.Load() != 2 {
		t.Fatalf("expected immediate flush when spool >= 50 events (total 2 ingest calls), got %d", ingestCalls.Load())
	}
	if stateCalls.Load() != 0 {
		t.Fatalf("expected STILL 0 automatic /v1/state calls after 50-event flush, got %d", stateCalls.Load())
	}

	// 3. PollStates respects 180s interval.
	d.PollStates(ctx, false) // initial poll (lastStatePoll is zero)
	if stateCalls.Load() != 1 {
		t.Fatalf("expected initial PollStates call, got %d", stateCalls.Load())
	}
	advance(179 * time.Second)
	d.PollStates(ctx, false)
	if stateCalls.Load() != 1 {
		t.Fatalf("expected PollStates skipped at 179s (<180s), got %d", stateCalls.Load())
	}
	advance(1 * time.Second) // 180s
	d.PollStates(ctx, false)
	if stateCalls.Load() != 2 {
		t.Fatalf("expected PollStates at 180s, got %d", stateCalls.Load())
	}

	// 4. RunOnce still flushes and polls state immediately.
	appendTranscript(t, txPath, `{"step_index":61,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":999,"output_tokens":10,"event_ts":"2026-12-08T12:03:30Z"}`+"\n")
	if err := d.RunOnce(ctx); err != nil {
		t.Fatalf("RunOnce failed: %v", err)
	}
	if ingestCalls.Load() != 3 || stateCalls.Load() != 3 {
		t.Fatalf("expected RunOnce to flush and poll state immediately (ingest=3 state=3), got ingest=%d state=%d", ingestCalls.Load(), stateCalls.Load())
	}
}

func TestDaemon_AnchorLocalChangeDetectionAnd15MinHeartbeatThrottle(t *testing.T) {
	var anchorCalls atomic.Int32
	var lastSources []string
	var mu sync.Mutex

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/anchor" {
			http.NotFound(w, r)
			return
		}
		var batch model.QuotaAnchorBatch
		if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		anchorCalls.Add(1)
		mu.Lock()
		if len(batch.Anchors) > 0 {
			lastSources = append(lastSources, batch.Anchors[0].Source)
		}
		mu.Unlock()
		_ = json.NewEncoder(w).Encode(model.AnchorResponse{
			UpdatedWindows: len(batch.Anchors),
			ServerTimeUTC:  "2026-12-08T12:00:00Z",
		})
	}))
	defer srv.Close()

	dir := t.TempDir()
	userdataDir := filepath.Join(dir, "userdata")
	cachesDir := filepath.Join(dir, "caches")
	dataDir := filepath.Join(dir, "data")
	agyBin := "/usr/local/bin/agy"
	if err := os.MkdirAll(userdataDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(cachesDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(userdataDir, "settings.json"), []byte(`{"providerInstances":{"inst-1":{"driver":"antigravity","enabled":true}}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	curTime := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	var nowMu sync.Mutex
	getNow := func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return curTime
	}
	advance := func(dt time.Duration) {
		nowMu.Lock()
		curTime = curTime.Add(dt)
		nowMu.Unlock()
	}

	writeT3Cache := func(usedPct float64, resetAt string) {
		t.Helper()
		now := getNow()
		cachePath := filepath.Join(cachesDir, "inst-1.json")
		body := fmt.Sprintf(
			`{"instanceId":"inst-1","email":"alice@gmail.com","fetchedAt":%q,"pools":{"gemini":{"5h":{"usedPercent":%.4f,"resetAt":%q}}}}`,
			now.Format(time.RFC3339), usedPct, resetAt,
		)
		if err := os.WriteFile(cachePath, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		_ = os.Chtimes(cachePath, now, now)
	}

	cliPct := 80.0
	cliReset := "2026-12-08T17:00:00Z"

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		QuotaProbe: config.QuotaProbeConfig{
			NormalPollMinutes:         1,
			LowPoolPollMinutes:        1,
			T3CacheMinIntervalSeconds: 60,
			GroupSkipMinutes:          1,
		},
		T3AutoDiscovery: config.T3AutoDiscoveryConfig{
			Enabled:                     true,
			UserdataDir:                 userdataDir,
			CachesDir:                   cachesDir,
			SkipProxyAndAPIKeyInstances: true,
			ReadT3LimitsCache:           true,
		},
		WatchRoots: []config.WatchRoot{{
			SourceRootID:  "agy_cli",
			ClientApp:     "antigravity-cli",
			Path:          filepath.Join(dir, "cli-brain"),
			Enabled:       true,
			AgyBinaryPath: &agyBin,
		}},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         srv.URL,
			UserID:         "alice",
			DeviceID:       "mbp",
			EnrolledAt:     "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state", "quota-home-ultra.json"),
			AccountFilter: config.AccountFilter{
				Enabled:              true,
				FamilyEmails:         []string{"alice@gmail.com"},
				T3Instances:          []string{"inst-1"},
				IgnoreGcpTosAccounts: true,
			},
		}},
	}

	d, err := NewDaemon(cfg, &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}, dataDir,
		WithClient(newTestClient("0.1.0")),
		WithLogger(log.New(io.Discard, "", 0)),
		WithNowFunc(getNow),
		WithIdentityResolver(func(clientApp, rootPath, t3InstanceID string) IdentityHint {
			return IdentityHint{AccountEmail: "alice@gmail.com"}
		}),
		WithCommandRunner(func(ctx context.Context, binaryPath string, args ...string) ([]byte, error) {
			return []byte(fmt.Sprintf(
				`{"email":"alice@gmail.com","windows":[{"pool_id":"gemini","window_type":"5h","remaining_pct":%.4f,"reset_at":%q}]}`,
				cliPct, cliReset,
			)), nil
		}),
	)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()

	// 1. First T3 anchor since daemon start -> sent immediately (call #1).
	writeT3Cache(20.0, "2026-12-08T17:00:00Z") // remaining = 80.0
	if err := d.ScanAndSubmitT3Anchors(ctx, false); err != nil {
		t.Fatal(err)
	}
	if anchorCalls.Load() != 1 {
		t.Fatalf("expected 1st anchor upload immediately, got %d", anchorCalls.Load())
	}

	// 2. Identical snapshot at +5m -> skipped locally (0 new HTTP calls).
	advance(5 * time.Minute)
	writeT3Cache(20.0, "2026-12-08T17:00:00Z")
	if err := d.ScanAndSubmitT3Anchors(ctx, false); err != nil {
		t.Fatal(err)
	}
	if anchorCalls.Load() != 1 {
		t.Fatalf("expected identical snapshot within 15m skipped, got %d calls", anchorCalls.Load())
	}

	// 3. <0.01% delta (remaining 80.0 -> 79.995) and reset_at within 60s (+30s) at +7m -> still skipped!
	advance(2 * time.Minute) // +7m
	writeT3Cache(20.005, "2026-12-08T17:00:30Z")
	if err := d.ScanAndSubmitT3Anchors(ctx, false); err != nil {
		t.Fatal(err)
	}
	if anchorCalls.Load() != 1 {
		t.Fatalf("expected <0.01%% delta and <=60s reset_at jitter skipped, got %d calls", anchorCalls.Load())
	}

	// 4. >=0.01% delta (remaining 80.0 -> 79.98) at +8m -> sent immediately (call #2)!
	advance(1 * time.Minute) // +8m
	writeT3Cache(20.02, "2026-12-08T17:00:00Z")
	if err := d.ScanAndSubmitT3Anchors(ctx, false); err != nil {
		t.Fatal(err)
	}
	if anchorCalls.Load() != 2 {
		t.Fatalf("expected >=0.01%% delta uploaded immediately (call #2), got %d", anchorCalls.Load())
	}

	// 5. reset_at rollover (>60s change) at +10m -> sent immediately (call #3)!
	advance(2 * time.Minute) // +10m (2m after call #2)
	writeT3Cache(20.02, "2026-12-08T22:00:00Z")
	if err := d.ScanAndSubmitT3Anchors(ctx, false); err != nil {
		t.Fatal(err)
	}
	if anchorCalls.Load() != 3 {
		t.Fatalf("expected reset_at rollover uploaded immediately (call #3), got %d", anchorCalls.Load())
	}

	// 6. Identical snapshot via CLI probe (source changed from t3_cache -> agy_cli) at +12m -> sent immediately (call #4)!
	advance(2 * time.Minute) // 2m after call #3
	cliPct = 79.98
	cliReset = "2026-12-08T22:00:00Z"
	if err := d.ProbeCLIQuotaAnchors(ctx, false); err != nil {
		t.Fatal(err)
	}
	if anchorCalls.Load() != 4 {
		t.Fatalf("expected source change t3_cache->agy_cli uploaded immediately (call #4), got %d", anchorCalls.Load())
	}

	// 7. Same CLI snapshot at +14m (2m after call #4) -> skipped locally!
	advance(2 * time.Minute)
	if err := d.ProbeCLIQuotaAnchors(ctx, false); err != nil {
		t.Fatal(err)
	}
	if anchorCalls.Load() != 4 {
		t.Fatalf("expected identical agy_cli snapshot within 15m skipped, got %d", anchorCalls.Load())
	}

	// 8. 15m elapsed since call #4 with identical snapshot -> periodic heartbeat sent (call #5)!
	advance(13 * time.Minute) // total 15m since call #4
	if err := d.ProbeCLIQuotaAnchors(ctx, false); err != nil {
		t.Fatal(err)
	}
	if anchorCalls.Load() != 5 {
		t.Fatalf("expected 15m heartbeat anchor uploaded (call #5), got %d", anchorCalls.Load())
	}

	// 9. force=true (used by run --once) ALWAYS uploads immediately even within 15m with identical values (call #6)!
	advance(1 * time.Minute)
	writeT3Cache(20.02, "2026-12-08T22:00:00Z")
	if err := d.ScanAndSubmitT3Anchors(ctx, true); err != nil {
		t.Fatal(err)
	}
	if anchorCalls.Load() != 6 {
		t.Fatalf("expected force=true anchor uploaded immediately (call #6), got %d", anchorCalls.Load())
	}

	mu.Lock()
	defer mu.Unlock()
	if len(lastSources) != 6 || lastSources[0] != "t3_cache" || lastSources[3] != "agy_cli" {
		t.Fatalf("unexpected source sequence: %v", lastSources)
	}
}

func TestDaemon_PaginatedBackfillRollbackLoop(t *testing.T) {
	var deleteCalls atomic.Int32
	var forceInfinite atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/v1/backfill/") || r.Method != http.MethodDelete {
			http.NotFound(w, r)
			return
		}
		id := strings.TrimPrefix(r.URL.Path, "/v1/backfill/")
		n := deleteCalls.Add(1)
		if forceInfinite.Load() {
			_ = json.NewEncoder(w).Encode(model.BackfillRollbackResponse{
				BackfillID:    id,
				DeletedCount:  1,
				HasMore:       true,
				ServerTimeUTC: "2026-12-08T12:00:00Z",
			})
			return
		}
		var deleted int
		var hasMore bool
		switch n {
		case 1:
			deleted = 100
			hasMore = true
		case 2:
			deleted = 100
			hasMore = true
		default:
			deleted = 42
			hasMore = false
		}
		_ = json.NewEncoder(w).Encode(model.BackfillRollbackResponse{
			BackfillID:    id,
			DeletedCount:  deleted,
			HasMore:       hasMore,
			ServerTimeUTC: "2026-12-08T12:05:00Z",
		})
	}))
	defer srv.Close()

	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         srv.URL,
			UserID:         "alice",
			DeviceID:       "mbp",
			EnrolledAt:     "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state", "quota-home-ultra.json"),
			AccountFilter:  config.AccountFilter{Enabled: true, FamilyEmails: []string{"alice@gmail.com"}},
		}},
	}
	fixedNow := time.Date(2026, 12, 8, 12, 5, 0, 0, time.UTC)
	d, err := NewDaemon(cfg, &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}, dataDir,
		WithClient(newTestClient("0.1.0")),
		WithBackfillOnly(),
		WithLogger(log.New(io.Discard, "", 0)),
		WithNowFunc(func() time.Time { return fixedNow }),
	)
	if err != nil {
		t.Fatal(err)
	}

	bfID := "bf_20261208T120000Z_deadbeef"
	if err := d.backfills.Record(spool.BackfillRecord{
		BackfillID:    bfID,
		GroupID:       "home-ultra",
		BindingKey:    "home-ultra",
		HubURL:        srv.URL,
		Since:         "2026-12-08T00:00:00Z",
		MatchedEvents: 242,
		AcceptedCount: 242,
		CreatedAt:     "2026-12-08T12:00:00Z",
	}); err != nil {
		t.Fatal(err)
	}

	res, err := d.RollbackBackfill(context.Background(), bfID, "")
	if err != nil {
		t.Fatalf("RollbackBackfill failed: %v", err)
	}
	if deleteCalls.Load() != 3 {
		t.Fatalf("expected 3 paginated DELETE calls, got %d", deleteCalls.Load())
	}
	if res.DeletedCount != 242 || res.BackfillID != bfID {
		t.Fatalf("expected summed DeletedCount=242 for %s, got %+v", bfID, res)
	}
	rec, ok := d.backfills.Find(bfID)
	if !ok || rec.RolledBackAt == "" || rec.DeletedCount != 242 {
		t.Fatalf("expected local backfill record updated with DeletedCount=242, got ok=%v rec=%+v", ok, rec)
	}

	// Verify safety cap (100 iterations) rejects runaway has_more=true without marking rolled back.
	bfID2 := "bf_20261208T120100Z_cafebabe"
	if err := d.backfills.Record(spool.BackfillRecord{
		BackfillID:    bfID2,
		GroupID:       "home-ultra",
		BindingKey:    "home-ultra",
		HubURL:        srv.URL,
		Since:         "2026-12-08T00:00:00Z",
		MatchedEvents: 999,
		AcceptedCount: 999,
		CreatedAt:     "2026-12-08T12:01:00Z",
	}); err != nil {
		t.Fatal(err)
	}
	deleteCalls.Store(0)
	forceInfinite.Store(true)
	if _, err := d.RollbackBackfill(context.Background(), bfID2, ""); err == nil {
		t.Fatalf("expected error when pagination cap (100) exceeded")
	}
	if deleteCalls.Load() != 100 {
		t.Fatalf("expected exactly 100 paginated DELETE attempts before cap abort, got %d", deleteCalls.Load())
	}
	rec2, ok2 := d.backfills.Find(bfID2)
	if !ok2 || rec2.RolledBackAt != "" {
		t.Fatalf("expected record NOT marked rolled back after pagination cap error, got %+v", rec2)
	}
}

func TestDaemon_HTTP503PreservesSpoolAndWatermark(t *testing.T) {
	var return503 atomic.Bool
	return503.Store(true)
	var seenFlushed []string
	var mu sync.Mutex

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/ingest":
			var batch model.IngestBatch
			if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			mu.Lock()
			seenFlushed = append(seenFlushed, batch.LogsFlushedUntil)
			mu.Unlock()
			if return503.Load() {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":"ingest_conflict_retry","message":"Concurrent write conflict; retry batch"}`))
				return
			}
			_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
				AcceptedCount: len(batch.Events),
				Rejected:      []model.IngestRejectedItem{},
				ServerTimeUTC: "2026-12-08T12:05:00Z",
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	dir := t.TempDir()
	brainDir := filepath.Join(dir, "brain")
	dataDir := filepath.Join(dir, "data")
	txPath := filepath.Join(brainDir, "conv-503", ".system_generated", "logs", "transcript.jsonl")
	writeTranscript(t, txPath, "")

	curTime := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	var nowMu sync.Mutex
	getNow := func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return curTime
	}
	advance := func(dt time.Duration) {
		nowMu.Lock()
		curTime = curTime.Add(dt)
		nowMu.Unlock()
	}

	enrolledAt := "2026-12-07T04:00:00Z"
	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		WatchRoots:    []config.WatchRoot{{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brainDir, Enabled: true}},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         srv.URL,
			UserID:         "alice",
			DeviceID:       "mbp",
			EnrolledAt:     enrolledAt,
			StateCachePath: filepath.Join(dataDir, "state", "quota-home-ultra.json"),
			AccountFilter:  config.AccountFilter{Enabled: true, FamilyEmails: []string{"alice@gmail.com"}, IgnoreGcpTosAccounts: true},
		}},
	}

	d, err := NewDaemon(cfg, &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}, dataDir,
		WithClient(newTestClient("0.1.0")),
		WithLogger(log.New(io.Discard, "", 0)),
		WithNowFunc(getNow),
		WithIdentityResolver(func(clientApp, rootPath, t3InstanceID string) IdentityHint {
			return IdentityHint{AccountEmail: "alice@gmail.com"}
		}),
	)
	if err != nil {
		t.Fatal(err)
	}
	d.ScanLogs()

	advance(5 * time.Minute)
	appendTranscript(t, txPath, `{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":500,"output_tokens":50,"event_ts":"2026-12-08T12:04:00Z"}`+"\n")
	if n := d.ScanLogs(); n != 1 {
		t.Fatalf("expected 1 scanned event, got %d", n)
	}

	initialWM := d.LastConfirmedFlushedUntil("home-ultra")
	ctx := context.Background()

	// 1. Hub returns HTTP 503 -> FlushDueGroups returns error, keeps event in spool, does NOT advance logs_flushed_until.
	if err := d.FlushDueGroups(ctx, true); err == nil {
		t.Fatalf("expected error on HTTP 503 ingest")
	}
	if rem, err := d.Spool().Len("home-ultra"); err != nil || rem != 1 {
		t.Fatalf("expected 1 event preserved in spool after 503, got rem=%d err=%v", rem, err)
	}
	if wm := d.LastConfirmedFlushedUntil("home-ultra"); !wm.Equal(initialWM) {
		t.Fatalf("expected confirmed watermark unchanged at %v after 503, got %v", initialWM, wm)
	}
	if persistedWM, ok := d.syncState.GetWatermark("home-ultra"); ok && persistedWM.After(initialWM) {
		t.Fatalf("expected persisted watermark not advanced after 503, got %v", persistedWM)
	}

	// 2. Hub recovers to HTTP 200 -> retry drains spool and advances confirmed watermark!
	return503.Store(false)
	advance(10 * time.Second)
	if err := d.FlushDueGroups(ctx, true); err != nil {
		t.Fatalf("expected retry FlushDueGroups to succeed after 503 recovery, got: %v", err)
	}
	if rem, err := d.Spool().Len("home-ultra"); err != nil || rem != 0 {
		t.Fatalf("expected 0 events remaining in spool after recovery, got rem=%d err=%v", rem, err)
	}
	if wm := d.LastConfirmedFlushedUntil("home-ultra"); !wm.After(initialWM) {
		t.Fatalf("expected confirmed watermark to advance past %v after recovery, got %v", initialWM, wm)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(seenFlushed) != 2 || seenFlushed[1] <= enrolledAt {
		t.Fatalf("expected 2 ingest attempts with advanced logs_flushed_until on retry, got %v", seenFlushed)
	}
}

func TestDaemon_RunOnceForcesCLIFallbackBypassingThrottleAndGroupSkip(t *testing.T) {
	var anchorCalls atomic.Int32
	var stateCalls atomic.Int32
	var cliProbeCalls atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/anchor":
			var batch model.QuotaAnchorBatch
			if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			anchorCalls.Add(1)
			_ = json.NewEncoder(w).Encode(model.AnchorResponse{
				UpdatedWindows: len(batch.Anchors),
				ServerTimeUTC:  "2026-12-08T12:00:00Z",
			})
		case "/v1/state":
			stateCalls.Add(1)
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("ETag", `W/"v1"`)
			_, _ = w.Write([]byte(sampleStateJSON("home-ultra", 82.0, "2026-12-08T12:00:00Z")))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	cliBrainDir := filepath.Join(dir, "cli-brain")
	agyBin := "/usr/local/bin/agy"

	curTime := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	var nowMu sync.Mutex
	getNow := func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return curTime
	}
	advance := func(dt time.Duration) {
		nowMu.Lock()
		curTime = curTime.Add(dt)
		nowMu.Unlock()
	}

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		QuotaProbe: config.QuotaProbeConfig{
			NormalPollMinutes:  15,
			LowPoolPollMinutes: 5,
			GroupSkipMinutes:   10,
		},
		// CLI-only setup: T3AutoDiscovery disabled
		T3AutoDiscovery: config.T3AutoDiscoveryConfig{Enabled: false},
		WatchRoots: []config.WatchRoot{{
			SourceRootID:  "agy_cli",
			ClientApp:     "antigravity-cli",
			Path:          cliBrainDir,
			Enabled:       true,
			AgyBinaryPath: &agyBin,
		}},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         srv.URL,
			UserID:         "alice",
			DeviceID:       "mbp",
			EnrolledAt:     "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state", "quota-home-ultra.json"),
			AccountFilter: config.AccountFilter{
				Enabled:              true,
				FamilyEmails:         []string{"alice@gmail.com"},
				IgnoreGcpTosAccounts: true,
			},
		}},
	}

	d, err := NewDaemon(cfg, &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}, dataDir,
		WithClient(newTestClient("0.1.0")),
		WithLogger(log.New(io.Discard, "", 0)),
		WithNowFunc(getNow),
		WithIdentityResolver(func(clientApp, rootPath, t3InstanceID string) IdentityHint {
			return IdentityHint{AccountEmail: "alice@gmail.com"}
		}),
		WithCommandRunner(func(ctx context.Context, binaryPath string, args ...string) ([]byte, error) {
			cliProbeCalls.Add(1)
			return []byte(`{"email":"alice@gmail.com","windows":[{"pool_id":"gemini","window_type":"5h","remaining_pct":82.0,"reset_at":"2026-12-08T17:00:00Z"}]}`), nil
		}),
	)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()

	// 1. First RunOnce uploads CLI anchor immediately.
	if err := d.RunOnce(ctx); err != nil {
		t.Fatalf("first RunOnce failed: %v", err)
	}
	if anchorCalls.Load() != 1 || cliProbeCalls.Load() != 1 {
		t.Fatalf("expected 1 CLI probe and 1 anchor upload on first RunOnce, got probe=%d anchor=%d", cliProbeCalls.Load(), anchorCalls.Load())
	}

	// 2. Within GroupSkipMinutes (10m) & NormalPollMinutes (15m) & 15m anchor throttle: non-forced probe skips!
	advance(1 * time.Minute)
	if err := d.ProbeCLIQuotaAnchors(ctx, false); err != nil {
		t.Fatalf("non-forced ProbeCLIQuotaAnchors failed: %v", err)
	}
	if anchorCalls.Load() != 1 || cliProbeCalls.Load() != 1 {
		t.Fatalf("expected non-forced probe within group_skip/throttle to skip, got probe=%d anchor=%d", cliProbeCalls.Load(), anchorCalls.Load())
	}

	// 3. Second RunOnce (--once) MUST force CLI fallback probe & upload despite identical snapshot and recent group observation!
	advance(1 * time.Minute)
	if err := d.RunOnce(ctx); err != nil {
		t.Fatalf("second RunOnce failed: %v", err)
	}
	if anchorCalls.Load() != 2 || cliProbeCalls.Load() != 2 || stateCalls.Load() != 2 {
		t.Fatalf("expected RunOnce to bypass throttle/group_skip and upload (probe=2 anchor=2 state=2), got probe=%d anchor=%d state=%d",
			cliProbeCalls.Load(), anchorCalls.Load(), stateCalls.Load())
	}
}

func TestDaemon_T3ThrottledSnapshotReevaluatedAfter15mWithoutMtimeChange(t *testing.T) {
	var anchorCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/anchor" {
			http.NotFound(w, r)
			return
		}
		var batch model.QuotaAnchorBatch
		if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		anchorCalls.Add(1)
		_ = json.NewEncoder(w).Encode(model.AnchorResponse{
			UpdatedWindows: len(batch.Anchors),
			ServerTimeUTC:  "2026-12-08T12:00:00Z",
		})
	}))
	defer srv.Close()

	dir := t.TempDir()
	userdataDir := filepath.Join(dir, "userdata")
	cachesDir := filepath.Join(dir, "caches")
	dataDir := filepath.Join(dir, "data")
	if err := os.MkdirAll(userdataDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(cachesDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(userdataDir, "settings.json"), []byte(`{"providerInstances":{"inst-1":{"driver":"antigravity","enabled":true}}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	curTime := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	var nowMu sync.Mutex
	getNow := func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return curTime
	}
	advance := func(dt time.Duration) {
		nowMu.Lock()
		curTime = curTime.Add(dt)
		nowMu.Unlock()
	}

	cachePath := filepath.Join(cachesDir, "inst-1.json")
	writeT3 := func(usedPct float64, mtime time.Time) {
		t.Helper()
		body := fmt.Sprintf(
			`{"instanceId":"inst-1","email":"alice@gmail.com","fetchedAt":%q,"pools":{"gemini":{"5h":{"usedPercent":%.4f,"resetAt":"2026-12-08T17:00:00Z"}}}}`,
			mtime.Format(time.RFC3339), usedPct,
		)
		if err := os.WriteFile(cachePath, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(cachePath, mtime, mtime); err != nil {
			t.Fatal(err)
		}
	}

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		QuotaProbe: config.QuotaProbeConfig{
			T3CacheMinIntervalSeconds: 60,
		},
		T3AutoDiscovery: config.T3AutoDiscoveryConfig{
			Enabled:                     true,
			UserdataDir:                 userdataDir,
			CachesDir:                   cachesDir,
			SkipProxyAndAPIKeyInstances: true,
			ReadT3LimitsCache:           true,
		},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         srv.URL,
			UserID:         "alice",
			DeviceID:       "mbp",
			EnrolledAt:     "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state", "quota-home-ultra.json"),
			AccountFilter: config.AccountFilter{
				Enabled:              true,
				FamilyEmails:         []string{"alice@gmail.com"},
				T3Instances:          []string{"inst-1"},
				IgnoreGcpTosAccounts: true,
			},
		}},
	}

	d, err := NewDaemon(cfg, &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}, dataDir,
		WithClient(newTestClient("0.1.0")),
		WithLogger(log.New(io.Discard, "", 0)),
		WithNowFunc(getNow),
	)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()

	// 1. T=0: initial T3 cache uploaded (call #1).
	writeT3(20.0, getNow())
	if err := d.ScanAndSubmitT3Anchors(ctx, false); err != nil {
		t.Fatal(err)
	}
	if anchorCalls.Load() != 1 {
		t.Fatalf("expected 1st anchor upload at T=0, got %d", anchorCalls.Load())
	}

	// 2. T=+2m: T3 cache rewritten with identical quota values & new mtime (T=+2m), skipped due to 15m throttle!
	advance(2 * time.Minute)
	writeT3(20.0, getNow())
	if err := d.ScanAndSubmitT3Anchors(ctx, false); err != nil {
		t.Fatal(err)
	}
	if anchorCalls.Load() != 1 {
		t.Fatalf("expected throttled skip at T=+2m, got %d calls", anchorCalls.Load())
	}

	// 3. T=+10m: file mtime NEVER changed since T=+2m, still <15m -> still skipped!
	advance(8 * time.Minute)
	if err := d.ScanAndSubmitT3Anchors(ctx, false); err != nil {
		t.Fatal(err)
	}
	if anchorCalls.Load() != 1 {
		t.Fatalf("expected still throttled at T=+10m, got %d calls", anchorCalls.Load())
	}

	// 4. T=+15m: 15m elapsed since call #1; file mtime STILL T=+2m (never changed again!),
	// yet MUST be re-evaluated and uploaded as 15m heartbeat (call #2)!
	advance(5 * time.Minute)
	if err := d.ScanAndSubmitT3Anchors(ctx, false); err != nil {
		t.Fatal(err)
	}
	if anchorCalls.Load() != 2 {
		t.Fatalf("expected unchanged T3 file to be re-evaluated and uploaded after 15m (call #2), got %d", anchorCalls.Load())
	}
}
