package syncer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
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

func TestDaemon_CLIProbeFailureUpdatesCooldown_NoForkStorm(t *testing.T) {
	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	agyBin := "/usr/local/bin/agy"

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

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		QuotaProbe: config.QuotaProbeConfig{
			NormalPollMinutes:  15,
			LowPoolPollMinutes: 5,
			GroupSkipMinutes:   10,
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
			HubURL:         "https://hub.example.com",
			UserID:         "alice",
			DeviceID:       "mbp",
			EnrolledAt:     "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state-home-ultra.json"),
			AccountFilter: config.AccountFilter{
				Enabled:              true,
				FamilyEmails:         []string{"alice@gmail.com"},
				IgnoreGcpTosAccounts: true,
			},
		}},
	}
	tokens := &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}

	cases := []struct {
		name   string
		runner CommandRunner
	}{
		{
			name: "nonzero_exit",
			runner: func(ctx context.Context, bin string, args ...string) ([]byte, error) {
				return nil, errors.New("exit status 1")
			},
		},
		{
			name: "malformed_json",
			runner: func(ctx context.Context, bin string, args ...string) ([]byte, error) {
				return []byte("{bad json"), nil
			},
		},
		{
			name: "account_mismatch",
			runner: func(ctx context.Context, bin string, args ...string) ([]byte, error) {
				return []byte(`{"email":"other-personal@gmail.com","windows":[{"pool_id":"gemini","window_type":"5h","remaining_pct":80.0}]}`), nil
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			d, err := NewDaemon(cfg, tokens, filepath.Join(dataDir, tc.name),
				WithLogger(log.New(io.Discard, "", 0)),
				WithNowFunc(getNow),
				WithIdentityResolver(func(clientApp, rootPath, t3InstanceID string) IdentityHint {
					return IdentityHint{AccountEmail: "alice@gmail.com"}
				}),
				WithCommandRunner(func(ctx context.Context, bin string, args ...string) ([]byte, error) {
					calls.Add(1)
					return tc.runner(ctx, bin, args...)
				}),
			)
			if err != nil {
				t.Fatal(err)
			}

			// Simulate 10 consecutive ticks within 10 seconds -> MUST fork ONLY ONCE!
			for i := 0; i < 10; i++ {
				_ = d.ProbeCLIQuotaAnchors(context.Background(), false)
				advance(1 * time.Second)
			}
			if got := calls.Load(); got != 1 {
				t.Fatalf("%s: expected 1 subprocess fork across 10 ticks, got %d (fork storm!)", tc.name, got)
			}

			// After cooldown elapses (16 minutes), it is allowed to retry once.
			advance(16 * time.Minute)
			_ = d.ProbeCLIQuotaAnchors(context.Background(), false)
			if got := calls.Load(); got != 2 {
				t.Fatalf("%s: expected 2nd fork after cooldown elapsed, got %d", tc.name, got)
			}
		})
	}
}

func TestDaemon_AllGroupsRevoked_EntersGracefulIdleAndReturnsNil(t *testing.T) {
	var netCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		netCalls.Add(1)
		http.Error(w, `{"error":"unauthorized"}`, http.StatusUnauthorized)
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
			StateCachePath: filepath.Join(dataDir, "state-home-ultra.json"),
			AccountFilter:  config.AccountFilter{Enabled: true, FamilyEmails: []string{"alice@gmail.com"}},
		}},
	}
	tokens := &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok-revoked"}}

	var logBuf bytes.Buffer
	d, err := NewDaemon(cfg, tokens, dataDir,
		WithClient(newTestClient("0.1.0")),
		WithLogger(log.New(&logBuf, "", 0)),
		WithScanInterval(10*time.Millisecond),
	)
	if err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	doneCh := make(chan error, 1)
	go func() {
		doneCh <- d.Run(ctx)
	}()

	// Wait briefly to ensure daemon stays parked in low-power idle rather than exiting immediately with an error.
	select {
	case err := <-doneCh:
		t.Fatalf("expected daemon to remain parked in idle when all groups revoked, exited early with: %v", err)
	case <-time.After(80 * time.Millisecond):
	}

	cancel()
	select {
	case err := <-doneCh:
		if err != nil {
			t.Fatalf("expected nil error on ctx cancel while revoked-idle, got %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("daemon did not exit promptly on ctx cancel")
	}

	if got := netCalls.Load(); got != 1 {
		t.Fatalf("expected exactly 1 HTTP 401 call before parking idle, got %d", got)
	}
	if !strings.Contains(logBuf.String(), "idling cleanly") {
		t.Fatalf("expected one-time idle notice in logs, got: %s", logBuf.String())
	}
}

func TestDaemon_LogRotationAndCopyTruncate(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "daemon.log")

	// 1. RotatingLogWriter rotates to .log.1 when exceeding maxBytes.
	w := NewRotatingLogWriter(logPath, 64)
	if _, err := w.Write([]byte(strings.Repeat("A", 50) + "\n")); err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write([]byte(strings.Repeat("B", 30) + "\n")); err != nil {
		t.Fatal(err)
	}
	curBytes, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	bakBytes, err := os.ReadFile(logPath + ".1")
	if err != nil {
		t.Fatalf("expected rotated backup .log.1: %v", err)
	}
	if !strings.Contains(string(bakBytes), strings.Repeat("A", 50)) {
		t.Fatalf("expected old content in .log.1, got %q", string(bakBytes))
	}
	if !strings.Contains(string(curBytes), strings.Repeat("B", 30)) || strings.Contains(string(curBytes), "AAA") {
		t.Fatalf("expected only new content in active log, got %q", string(curBytes))
	}

	// 2. RotateLogCopyTruncate copies to .1 and truncates active file to 0.
	ctPath := filepath.Join(dir, "service.log")
	if err := os.WriteFile(ctPath, []byte(strings.Repeat("Z", 128)), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := RotateLogCopyTruncate(ctPath, 64); err != nil {
		t.Fatal(err)
	}
	st, err := os.Stat(ctPath)
	if err != nil || st.Size() != 0 {
		t.Fatalf("expected active file truncated to 0, got st=%v err=%v", st, err)
	}
	ctBak, err := os.ReadFile(ctPath + ".1")
	if err != nil || len(ctBak) != 128 {
		t.Fatalf("expected 128 bytes in service.log.1, got len=%d err=%v", len(ctBak), err)
	}

	// 3. Daemon periodic maintenance rotates the configured WithLogFile path via copy-truncate.
	collectorLog := filepath.Join(dir, "logs", "collector.log")
	if err := os.MkdirAll(filepath.Dir(collectorLog), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(collectorLog, []byte(strings.Repeat("L", 120)), 0o600); err != nil {
		t.Fatal(err)
	}
	d := &Daemon{
		dataDir:     dir,
		logPath:     collectorLog,
		maxLogBytes: 64,
		nowFunc:     time.Now,
	}
	d.runPeriodicMaintenance()
	if st, err := os.Stat(collectorLog); err != nil || st.Size() != 0 {
		t.Fatalf("expected maintenance to copy-truncate configured logPath to 0, got st=%v err=%v", st, err)
	}
	if bak, err := os.ReadFile(collectorLog + ".1"); err != nil || len(bak) != 120 {
		t.Fatalf("expected 120 bytes in collector.log.1, got len=%d err=%v", len(bak), err)
	}
}

func TestDaemon_TurnAccountNoneCutoffAndPreMarkerSwitchSafety(t *testing.T) {
	dir := t.TempDir()
	brainApp := filepath.Join(dir, "brain-app")
	dataDir := filepath.Join(dir, "data")
	appStoragePath := filepath.Join(dir, "app_storage.json")

	// Currently signed in as family account alice@gmail.com.
	if err := os.WriteFile(appStoragePath, []byte(`{"agy.onboarding.lastLoginUsername":"alice@gmail.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		WatchRoots: []config.WatchRoot{
			{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brainApp, Enabled: true},
		},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         "https://hub.example.com",
			UserID:         "alice",
			DeviceID:       "mbp",
			EnrolledAt:     "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state-home-ultra.json"),
			AccountFilter: config.AccountFilter{
				Enabled:              true,
				FamilyEmails:         []string{"alice@gmail.com"},
				IgnoreGcpTosAccounts: true,
				AppStoragePath:       &appStoragePath,
			},
		}},
	}
	tokens := &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}

	d, err := NewDaemon(cfg, tokens, dataDir, WithLogger(log.New(io.Discard, "", 0)))
	if err != nil {
		t.Fatal(err)
	}
	d.ScanLogs() // baseline root

	turnStore, err := spool.NewTurnAccountStore(dataDir)
	if err != nil {
		t.Fatal(err)
	}

	// Case 1: Same-window family -> explicit "none" cutoff -> turn after "none" MUST NOT stick to alice!
	convCutoff := filepath.Join(brainApp, "conv-cutoff", ".system_generated", "logs", "transcript.jsonl")
	l1 := `{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":111,"output_tokens":10,"event_ts":"2026-12-08T01:00:00Z"}` + "\n"
	l2 := `{"step_index":2,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":222,"output_tokens":20,"event_ts":"2026-12-08T01:05:00Z"}` + "\n"
	_, _ = turnStore.RecordIfChanged(spool.TurnAccountMarker{Path: convCutoff, Offset: 0, Step: 1, Account: "alice@gmail.com", TS: "2026-12-08T01:00:00Z"})
	_, _ = turnStore.RecordNone(convCutoff, int64(len(l1)), 2, "2026-12-08T01:05:00Z")
	writeTranscript(t, convCutoff, l1+l2)

	// Case 2: Pre-marker line (offset 0) before markers that switched (personal -> alice) while current login is alice:
	// MUST NOT blindly attribute pre-marker line (333) to alice!
	convPre := filepath.Join(brainApp, "conv-pre", ".system_generated", "logs", "transcript.jsonl")
	p0 := `{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":333,"output_tokens":30,"event_ts":"2026-12-08T02:00:00Z"}` + "\n"
	p1 := `{"step_index":2,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":444,"output_tokens":40,"event_ts":"2026-12-08T02:05:00Z"}` + "\n"
	p2 := `{"step_index":3,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":555,"output_tokens":50,"event_ts":"2026-12-08T02:10:00Z"}` + "\n"
	_, _ = turnStore.RecordIfChanged(spool.TurnAccountMarker{Path: convPre, Offset: int64(len(p0)), Step: 2, Account: "personal@gmail.com", TS: "2026-12-08T02:05:00Z"})
	_, _ = turnStore.RecordIfChanged(spool.TurnAccountMarker{Path: convPre, Offset: int64(len(p0) + len(p1)), Step: 3, Account: "alice@gmail.com", TS: "2026-12-08T02:10:00Z"})
	writeTranscript(t, convPre, p0+p1+p2)

	if n := d.ScanLogs(); n != 2 {
		t.Fatalf("expected ONLY 2 family events (111 and 555; 222 blocked by 'none', 333 blocked by pre-marker switch), got %d", n)
	}
	evs, err := d.Spool().Peek("home-ultra", 10, 0)
	if err != nil {
		t.Fatal(err)
	}
	got := map[int64]bool{}
	for _, ev := range evs {
		got[ev.InputTokens] = true
	}
	if !got[111] || !got[555] || got[222] || got[333] || got[444] {
		t.Fatalf("unexpected spooled events: %+v", evs)
	}

	// Verify Backfill enforces the exact same cutoff and pre-marker switch safety!
	bf, err := d.Backfill(context.Background(), BackfillOptions{
		Since:  time.Date(2026, 12, 8, 0, 0, 0, 0, time.UTC),
		DryRun: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if g := bf.Groups["home-ultra"]; g == nil || g.MatchedEvents != 2 {
		t.Fatalf("expected Backfill to match strictly 2 safe family events (111 & 555), got %+v", g)
	}
}

func TestDaemon_FutureTimestampBoundedQuarantine_AdvancesWatermarkAndDoesNotBlockPollStates(t *testing.T) {
	var statePolls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/state":
			statePolls.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(sampleStateJSON("home-ultra", 90.0, "2026-12-08T12:00:00Z")))
		case "/v1/ingest":
			var batch model.IngestBatch
			_ = json.NewDecoder(r.Body).Decode(&batch)
			var rej []model.IngestRejectedItem
			for i, ev := range batch.Events {
				id := ev.EventID
				rej = append(rej, model.IngestRejectedItem{
					Index:     i,
					EventID:   &id,
					ErrorCode: "future_timestamp",
					Message:   "clock far ahead",
				})
			}
			_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
				AcceptedCount: 0,
				Rejected:      rej,
				ServerTimeUTC: "2026-12-08T12:00:00Z",
			})
		}
	}))
	defer srv.Close()

	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		Upload:        config.UploadConfig{DebounceSeconds: 1, MaxBatchSeconds: 5, StatePollSeconds: 1},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         srv.URL,
			UserID:         "alice",
			DeviceID:       "mbp",
			EnrolledAt:     "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state-home-ultra.json"),
			AccountFilter:  config.AccountFilter{Enabled: true, FamilyEmails: []string{"alice@gmail.com"}},
		}},
	}
	tokens := &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}

	d, err := NewDaemon(cfg, tokens, dataDir,
		WithClient(newTestClient("0.1.0")),
		WithLogger(log.New(io.Discard, "", 0)),
		WithNowFunc(func() time.Time { return now }),
	)
	if err != nil {
		t.Fatal(err)
	}

	// Simulate scan completion timestamp + enqueue bogus future_timestamp event.
	d.ScanLogs()
	badEv := makeSampleUsageEvent(999)
	if err := d.Spool().Enqueue("home-ultra", []model.UsageEvent{badEv}); err != nil {
		t.Fatal(err)
	}

	// Attempts 1..4 retain the event in spool, AND PollStates(ctx, false) MUST NOT be stalled!
	for attempt := 1; attempt < defaultFutureMaxRetries; attempt++ {
		now = now.Add(20 * time.Second)
		if err := d.FlushDueGroups(context.Background(), true); err != nil {
			t.Fatalf("attempt %d FlushDueGroups failed: %v", attempt, err)
		}
		if n, _ := d.Spool().Len("home-ultra"); n != 1 {
			t.Fatalf("attempt %d: expected event still retained before cap, got len=%d", attempt, n)
		}
		beforePolls := statePolls.Load()
		now = now.Add(2 * time.Second)
		d.PollStates(context.Background(), false)
		if statePolls.Load() <= beforePolls {
			t.Fatalf("attempt %d: PollStates was blocked by future_timestamp retry!", attempt)
		}
	}

	// Final attempt hits max retry cap -> quarantines event, drains spool, and advances logs_flushed_until!
	now = now.Add(20 * time.Second)
	if err := d.FlushDueGroups(context.Background(), true); err != nil {
		t.Fatalf("final FlushDueGroups failed: %v", err)
	}
	if n, _ := d.Spool().Len("home-ultra"); n != 0 {
		t.Fatalf("expected spool drained after future_timestamp exceeded retry cap, got len=%d", n)
	}
	qPath, _ := d.Spool().QuarantinePath("home-ultra")
	qRaw, err := os.ReadFile(qPath)
	if err != nil || !strings.Contains(string(qRaw), badEv.EventID) || !strings.Contains(string(qRaw), "future_timestamp") {
		t.Fatalf("expected event quarantined after retry cap: err=%v raw=%s", err, string(qRaw))
	}
	if wm := d.LastConfirmedFlushedUntil("home-ultra"); !wm.Equal(time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)) {
		t.Fatalf("expected logs_flushed_until watermark to advance after quarantine, got %v", wm)
	}
}

func TestDaemon_PollGroupState_MergesMemberEmailAndConcurrentRaceSafe(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("ETag", `W/"v1"`)
		w.Header().Set("X-Fairshare-Member-Email", "HubSynced@Gmail.com")
		_, _ = w.Write([]byte(sampleStateJSON("home-ultra", 85.0, "2026-12-08T12:00:00Z")))
	}))
	defer srv.Close()

	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	cfgPath := filepath.Join(dir, "config.json")
	brainDir := filepath.Join(dir, "brain")

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		Upload:        config.UploadConfig{DebounceSeconds: 1, MaxBatchSeconds: 5, StatePollSeconds: 1},
		WatchRoots: []config.WatchRoot{
			{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brainDir, Enabled: true},
		},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         srv.URL,
			UserID:         "alice",
			DeviceID:       "mbp",
			EnrolledAt:     "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state-home-ultra.json"),
			AccountFilter: config.AccountFilter{
				Enabled:              true,
				FamilyEmails:         []string{"local1@gmail.com", "local2@gmail.com"},
				IgnoreGcpTosAccounts: true,
			},
		}},
	}
	tokens := &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}

	d, err := NewDaemon(cfg, tokens, dataDir,
		WithClient(newTestClient("0.1.0")),
		WithConfigPath(cfgPath),
		WithLogger(log.New(io.Discard, "", 0)),
		WithIdentityResolver(func(clientApp, rootPath, t3InstanceID string) IdentityHint {
			return IdentityHint{AccountEmail: "local1@gmail.com"}
		}),
	)
	if err != nil {
		t.Fatal(err)
	}

	// Run PollStates and ScanLogs concurrently under -race to verify mutex protection.
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for i := 0; i < 5; i++ {
			d.PollStates(context.Background(), true)
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < 5; i++ {
			d.ScanLogs()
		}
	}()
	wg.Wait()

	saved, err := config.LoadConfig(cfgPath)
	if err != nil {
		t.Fatalf("LoadConfig after email sync failed: %v", err)
	}
	emails := saved.Groups[0].AccountFilter.FamilyEmails
	want := []string{"local1@gmail.com", "local2@gmail.com", "hubsynced@gmail.com"}
	if len(emails) != len(want) {
		t.Fatalf("expected merged multi-email list %v, got %v", want, emails)
	}
	for i := range want {
		if emails[i] != want[i] {
			t.Fatalf("merged email[%d] = %q, want %q (all=%v)", i, emails[i], want[i], emails)
		}
	}
}

func TestDaemon_DefaultScanIntervalAndHistoricalFileSkip(t *testing.T) {
	dir := t.TempDir()
	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
	}
	d, err := NewDaemon(cfg, nil, filepath.Join(dir, "data"), WithLogger(log.New(io.Discard, "", 0)))
	if err != nil {
		t.Fatal(err)
	}
	if d.scanInterval < 3*time.Second {
		t.Fatalf("expected default scanInterval >= 3s to prevent 1s scan storm, got %v", d.scanInterval)
	}

	// Verify isUnchangedHistoricalFile skips cold unchanged files and does NOT skip fresh/changed files.
	p := filepath.Join(dir, "transcript.jsonl")
	if err := os.WriteFile(p, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	oldTime := time.Now().Add(-10 * time.Second).Truncate(time.Second)
	if err := os.Chtimes(p, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	st, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	cp := spool.FileCheckpoint{Size: st.Size(), ModTimeUnix: st.ModTime().UnixNano()}
	if !isUnchangedHistoricalFile(p, cp, time.Now()) {
		t.Fatalf("expected cold unchanged historical file to be skipped")
	}

	// Touch file to now -> within 2s safety window -> MUST NOT skip!
	nowWall := time.Now()
	_ = os.Chtimes(p, nowWall, nowWall)
	stFresh, _ := os.Stat(p)
	cpFresh := spool.FileCheckpoint{Size: stFresh.Size(), ModTimeUnix: stFresh.ModTime().UnixNano()}
	if isUnchangedHistoricalFile(p, cpFresh, nowWall) {
		t.Fatalf("expected freshly modified file within safety window NOT to be skipped")
	}
}

func TestDaemon_SyncClientProxyDynamicReload(t *testing.T) {
	dir := t.TempDir()
	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		ProxyURL:      "http://127.0.0.1:7890",
	}

	// Default client inherits cfg.ProxyURL.
	d, err := NewDaemon(cfg, nil, filepath.Join(dir, "data1"), WithLogger(log.New(io.Discard, "", 0)))
	if err != nil {
		t.Fatal(err)
	}
	if got := d.client.ConfigProxy(); got != "http://127.0.0.1:7890" {
		t.Fatalf("expected NewDaemon default client proxy http://127.0.0.1:7890, got %q", got)
	}

	// Mutating cfg.ProxyURL updates client dynamically on syncClientProxy() without touching Transport.
	d.mu.Lock()
	d.cfg.ProxyURL = "direct"
	d.mu.Unlock()
	d.syncClientProxy()
	if got := d.client.ConfigProxy(); got != "direct" {
		t.Fatalf("expected dynamic proxy update to 'direct', got %q", got)
	}

	// WithClient(NewClient(...)) also receives cfg.ProxyURL on NewDaemon.
	customClient := NewClient("0.1.0")
	d2, err := NewDaemon(cfg, nil, filepath.Join(dir, "data2"),
		WithClient(customClient),
		WithLogger(log.New(io.Discard, "", 0)),
	)
	if err != nil {
		t.Fatal(err)
	}
	if got := d2.client.ConfigProxy(); got != "direct" {
		t.Fatalf("expected WithClient to inherit cfg.ProxyURL 'direct', got %q", got)
	}
}

func TestDaemon_T3AnchorPostExpiryFastRefresh(t *testing.T) {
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
			ServerTimeUTC:  "2026-12-14T02:07:20Z",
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

	curTime := time.Date(2026, 12, 14, 2, 6, 30, 0, time.UTC)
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
	writeT3 := func(usedPct float64, resetAt string, mtime time.Time) {
		t.Helper()
		body := `{"instanceId":"inst-1","email":"alice@gmail.com","fetchedAt":"` + mtime.Format(time.RFC3339) + `","pools":{"gemini":{"7d":{"usedPercent":` +
			strconvFormatFloat(usedPct) + `,"resetAt":"` + resetAt + `"}}}}`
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
			T3CacheMinIntervalSeconds: 120,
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
			EnrolledAt:     "2026-12-07T02:00:00Z",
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

	// 1. Pre-expiry upload at 02:06:30Z with Gemini 7D expiring at 02:07:13Z.
	writeT3(40.0, "2026-12-14T02:07:13Z", getNow())
	if err := d.ScanAndSubmitT3Anchors(ctx, false); err != nil {
		t.Fatalf("initial ScanAndSubmitT3Anchors failed: %v", err)
	}
	if got := anchorCalls.Load(); got != 1 {
		t.Fatalf("expected 1 initial upload, got %d", got)
	}

	// 2. 50s later (02:07:20Z): past 02:07:13Z expiry, still < 120s normal min_interval (>= 15s floor).
	// Fresh T3 cache carrying new 12/21 cycle MUST upload immediately!
	advance(50 * time.Second)
	writeT3(0.0, "2026-12-21T02:07:13Z", getNow())
	if err := d.ScanAndSubmitT3Anchors(ctx, false); err != nil {
		t.Fatalf("post-expiry ScanAndSubmitT3Anchors failed: %v", err)
	}
	if got := anchorCalls.Load(); got != 2 {
		t.Fatalf("expected post-expiry upload to bypass 120s throttle, got %d", got)
	}

	// 3. 40s later (02:08:00Z): future reset_at is now active, so normal 120s throttle MUST resume.
	advance(40 * time.Second)
	writeT3(5.0, "2026-12-21T02:07:13Z", getNow())
	if err := d.ScanAndSubmitT3Anchors(ctx, false); err != nil {
		t.Fatalf("normal-throttle ScanAndSubmitT3Anchors failed: %v", err)
	}
	if got := anchorCalls.Load(); got != 2 {
		t.Fatalf("expected normal 120s throttle to block update after rollover, got %d", got)
	}

	// 4. After remaining 85s elapse (>= 120s since 02:07:20Z), normal update uploads.
	advance(85 * time.Second)
	if err := d.ScanAndSubmitT3Anchors(ctx, false); err != nil {
		t.Fatalf("post-throttle ScanAndSubmitT3Anchors failed: %v", err)
	}
	if got := anchorCalls.Load(); got != 3 {
		t.Fatalf("expected 3rd upload after 120s cooldown, got %d", got)
	}
}

func strconvFormatFloat(v float64) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func TestDaemon_CLIProbePostExpiryBypassesGroupSkipAndKeepsBackoff(t *testing.T) {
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
			ServerTimeUTC:  "2026-12-14T02:08:25Z",
		})
	}))
	defer srv.Close()

	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	agyBin := "/usr/local/bin/agy"

	curTime := time.Date(2026, 12, 14, 2, 6, 0, 0, time.UTC)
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

	var cliCalls atomic.Int32
	var cliResponseMu sync.Mutex
	cliResponse := `{"email":"alice@gmail.com","windows":[{"pool_id":"gemini","window_type":"7d","remaining_pct":60.0,"reset_at":"2026-12-14T02:07:13Z"}]}`
	var cliErr error

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		QuotaProbe: config.QuotaProbeConfig{
			NormalPollMinutes:  15,
			LowPoolPollMinutes: 5,
			GroupSkipMinutes:   10,
		},
		T3AutoDiscovery: config.T3AutoDiscoveryConfig{Enabled: false},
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
			EnrolledAt:     "2026-12-07T02:00:00Z",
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
			cliCalls.Add(1)
			cliResponseMu.Lock()
			defer cliResponseMu.Unlock()
			if cliErr != nil {
				return nil, cliErr
			}
			return []byte(cliResponse), nil
		}),
	)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()

	// Seed pre-expiry observation at 02:06:00Z with the same source so an unchanged post-expiry snapshot is skipped.
	oldReset := "2026-12-14T02:07:13Z"
	d.mu.Lock()
	gr := d.groups["home-ultra"]
	gr.lastAnchorSent = getNow()
	gr.lastObservedAt = getNow()
	recordSentAnchorsLocked(gr, []model.QuotaAnchorItem{{
		PoolID:          "gemini",
		WindowType:      "7d",
		RemainingPct:    60.0,
		ResetAt:         &oldReset,
		ObservedAt:      getNow().Format(time.RFC3339),
		Source:          "agy_cli",
		AccountVerified: true,
	}}, getNow())
	d.mu.Unlock()

	// 1. Before expiry (02:07:00Z): group_skip_minutes (10m) blocks CLI probe.
	advance(1 * time.Minute)
	if err := d.ProbeCLIQuotaAnchors(ctx, false); err != nil {
		t.Fatalf("pre-expiry probe error: %v", err)
	}
	if cliCalls.Load() != 0 {
		t.Fatalf("expected 0 CLI calls before expiry, got %d", cliCalls.Load())
	}

	// 2. Just after expiry (02:07:20Z): bypasses group_skip_minutes; still-stale snapshot does not upload.
	advance(20 * time.Second)
	if err := d.ProbeCLIQuotaAnchors(ctx, false); err != nil {
		t.Fatalf("post-expiry probe 1 error: %v", err)
	}
	if cliCalls.Load() != 1 || anchorCalls.Load() != 0 {
		t.Fatalf("expected 1 CLI call & 0 uploads on unchanged post-expiry snapshot, got cli=%d anchor=%d", cliCalls.Load(), anchorCalls.Load())
	}

	// 3. 30s later (< 60s postExpiryCLIProbeInterval): cooldown prevents rapid re-probing.
	advance(30 * time.Second)
	if err := d.ProbeCLIQuotaAnchors(ctx, false); err != nil {
		t.Fatalf("post-expiry cooldown probe error: %v", err)
	}
	if cliCalls.Load() != 1 {
		t.Fatalf("expected 60s post-expiry cooldown to block 2nd call at +30s, got %d", cliCalls.Load())
	}

	// 4. 35s later (total +65s >= 60s): Google has rolled over -> CLI probe runs & uploads new cycle!
	advance(35 * time.Second)
	cliResponseMu.Lock()
	cliResponse = `{"email":"alice@gmail.com","windows":[{"pool_id":"gemini","window_type":"7d","remaining_pct":100.0,"reset_at":"2026-12-21T02:07:13Z"}]}`
	cliResponseMu.Unlock()
	if err := d.ProbeCLIQuotaAnchors(ctx, false); err != nil {
		t.Fatalf("post-expiry probe 2 error: %v", err)
	}
	if cliCalls.Load() != 2 || anchorCalls.Load() != 1 {
		t.Fatalf("expected 2nd CLI call & 1 upload after rollover, got cli=%d anchor=%d", cliCalls.Load(), anchorCalls.Load())
	}

	// 5. After rollover succeeds, post-expiry fast mode ends and group_skip_minutes resumes.
	advance(2 * time.Minute)
	if err := d.ProbeCLIQuotaAnchors(ctx, false); err != nil {
		t.Fatalf("post-rollover probe error: %v", err)
	}
	if cliCalls.Load() != 2 {
		t.Fatalf("expected group_skip_minutes to resume after rollover, got cli=%d", cliCalls.Load())
	}

	// 6. Failure during post-expiry window MUST still honor normalPoll (15m) backoff (no fork storm).
	advance(7*24*time.Hour - 2*time.Minute) // now past 2026-12-21T02:07:13Z
	cliResponseMu.Lock()
	cliErr = errors.New("exit status 1")
	cliResponseMu.Unlock()
	if err := d.ProbeCLIQuotaAnchors(ctx, false); err == nil {
		t.Fatalf("expected error from failing CLI probe")
	}
	if cliCalls.Load() != 3 {
		t.Fatalf("expected 3rd CLI call at next expiry, got %d", cliCalls.Load())
	}
	advance(2 * time.Minute)
	if err := d.ProbeCLIQuotaAnchors(ctx, false); err != nil {
		t.Fatalf("expected backed-off call to skip cleanly, got %v", err)
	}
	if cliCalls.Load() != 3 {
		t.Fatalf("expected exponential failure backoff to prevent retry at +2m, got %d", cliCalls.Load())
	}
}
