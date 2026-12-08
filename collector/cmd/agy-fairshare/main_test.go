package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/spool"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/syncer"
)

func withTestTLSClient(t *testing.T, srv *httptest.Server) {
	t.Helper()
	prev := newClientFunc
	t.Cleanup(func() { newClientFunc = prev })
	newClientFunc = func() *syncer.Client {
		c := syncer.NewClient(Version)
		c.HTTPClient = srv.Client()
		return c
	}
}

func TestCLI_VersionEnrollStatusAndBackfillDryRun(t *testing.T) {
	// 1. version
	var out, errOut bytes.Buffer
	if code := runCLI([]string{"version"}, &out, &errOut); code != 0 {
		t.Fatalf("version exited %d: %s", code, errOut.String())
	}
	if !strings.Contains(out.String(), "agy-fairshare ") {
		t.Fatalf("unexpected version output: %q", out.String())
	}

	// 2. enroll against HTTPS mock Hub
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/enroll" {
			http.NotFound(w, r)
			return
		}
		var req model.EnrollRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		_ = json.NewEncoder(w).Encode(model.EnrollResponse{
			GroupID:     "home-ultra",
			UserID:      "alice",
			DeviceID:    req.DeviceID,
			DeviceToken: "tok-secret-xyz",
			EnrolledAt:  "2026-12-07T04:00:00Z",
		})
	}))
	defer srv.Close()
	withTestTLSClient(t, srv)

	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "device-config.json")

	out.Reset()
	errOut.Reset()
	code := runCLI([]string{
		"enroll",
		"--hub", srv.URL,
		"--code", "enroll-code-1234567890",
		"--group", "home-ultra",
		"--device-id", "alice-macbook",
		"--email", "alice@gmail.com,bob@gmail.com",
		"--t3-instance", "china0001-20x",
		"--config", cfgPath,
	}, &out, &errOut)
	if code != 0 {
		t.Fatalf("enroll exited %d: %s", code, errOut.String())
	}

	cfg, err := config.LoadConfig(cfgPath)
	if err != nil {
		t.Fatalf("LoadConfig failed: %v", err)
	}
	if len(cfg.Groups) != 1 || cfg.Groups[0].GroupID != "home-ultra" {
		t.Fatalf("unexpected enrolled groups: %+v", cfg.Groups)
	}
	tokens, err := config.LoadTokens(config.TokensPathForConfig(cfgPath))
	if err != nil {
		t.Fatalf("LoadTokens failed: %v", err)
	}
	bKey := config.BindingKey(srv.URL, "home-ultra")
	if tok, ok := tokens.GetForBinding(srv.URL, "home-ultra", false); !ok || tok != "tok-secret-xyz" {
		t.Fatalf("expected saved token for %q, got ok=%v tok=%q", bKey, ok, tok)
	}

	// 3. status (--json and human-readable) from local state_cache_path (<5ms)
	stateJSON := `{"schema_version":"2.1.0","group_id":"home-ultra","group_name":"Home Ultra","state_version":3,"synced_at":"2026-12-07T14:30:00Z","valid_until":"2026-12-07T14:35:00Z","user_id":"alice","status":"OK","advisory_markdown":"OK card","members_online":[],"pools":{"gemini":{"member_7d_exhausted":false,"w5h":{"idle":false,"cap_usd":150,"cap_source":"preset","official_remaining_pct":80,"logged_group_used_pct":20,"unexplained_pct":0,"tail_borrow_open":false,"shared_borrow_usd":0,"reset_at":null,"observed_at":null,"user_api_usd":5,"user_quota_usd":10,"user_pool_pct":6.6,"user_fair_share_pct":33.3,"user_share_progress_pct":20,"user_remaining_quota_usd":40,"remaining_reason":"normal","status":"OK"},"w7d":{"idle":false,"cap_usd":600,"cap_source":"preset","official_remaining_pct":90,"logged_group_used_pct":10,"unexplained_pct":0,"tail_borrow_open":false,"shared_borrow_usd":0,"reset_at":null,"observed_at":null,"user_api_usd":5,"user_quota_usd":10,"user_pool_pct":1.6,"user_fair_share_pct":33.3,"user_share_progress_pct":5,"user_remaining_quota_usd":190,"remaining_reason":"normal","status":"OK"}},"3p":{"member_7d_exhausted":false,"w5h":{"idle":true,"cap_usd":12.5,"cap_source":"preset","official_remaining_pct":100,"logged_group_used_pct":0,"unexplained_pct":0,"tail_borrow_open":false,"shared_borrow_usd":0,"reset_at":null,"observed_at":null,"user_api_usd":0,"user_quota_usd":0,"user_pool_pct":0,"user_fair_share_pct":33.3,"user_share_progress_pct":0,"user_remaining_quota_usd":4.17,"remaining_reason":"normal","status":"OK"},"w7d":{"idle":true,"cap_usd":25,"cap_source":"preset","official_remaining_pct":100,"logged_group_used_pct":0,"unexplained_pct":0,"tail_borrow_open":false,"shared_borrow_usd":0,"reset_at":null,"observed_at":null,"user_api_usd":0,"user_quota_usd":0,"user_pool_pct":0,"user_fair_share_pct":33.3,"user_share_progress_pct":0,"user_remaining_quota_usd":8.33,"remaining_reason":"normal","status":"OK"}}}}`
	if err := os.WriteFile(cfg.Groups[0].StateCachePath, []byte(stateJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"status", "--config", cfgPath, "--group", "home-ultra", "--json"}, &out, &errOut); code != 0 {
		t.Fatalf("status --json exited %d: %s", code, errOut.String())
	}
	if !strings.Contains(out.String(), `"group_id":"home-ultra"`) {
		t.Fatalf("unexpected status --json output: %s", out.String())
	}

	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"status", "--config", cfgPath, "--group", "home-ultra"}, &out, &errOut); code != 0 {
		t.Fatalf("status human exited %d: %s", code, errOut.String())
	}
	if !strings.Contains(out.String(), "Home Ultra") || !strings.Contains(out.String(), "OK card") {
		t.Fatalf("unexpected status human output: %s", out.String())
	}

	// 4. backfill --dry-run
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"backfill", "--since", "2026-12-07T00:00:00Z", "--group", "home-ultra", "--dry-run", "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("backfill --dry-run exited %d: %s", code, errOut.String())
	}
	if !strings.Contains(out.String(), "[DRY RUN]") {
		t.Fatalf("expected [DRY RUN] output, got: %s", out.String())
	}
}

func TestCLI_EnrollRejectsInsecureHTTPByDefault(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "device-config.json")

	var out, errOut bytes.Buffer
	code := runCLI([]string{
		"enroll",
		"--hub", "http://127.0.0.1:8787",
		"--code", "code-1234",
		"--config", cfgPath,
	}, &out, &errOut)
	if code == 0 {
		t.Fatalf("expected enroll to reject http:// Hub URL by default")
	}
	if !strings.Contains(errOut.String(), "https://") {
		t.Fatalf("expected https:// error message, got: %s", errOut.String())
	}
}

func TestCLI_RunOnceExclusiveLockAndNonZeroExitOnUploadFailure(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/enroll":
			_ = json.NewEncoder(w).Encode(model.EnrollResponse{
				GroupID:     "home-ultra",
				UserID:      "alice",
				DeviceID:    "alice-mbp",
				DeviceToken: "tok-1",
				EnrolledAt:  "2026-12-07T04:00:00Z",
			})
		case "/v1/ingest":
			http.Error(w, "server exploded", http.StatusInternalServerError)
		case "/v1/state":
			w.WriteHeader(http.StatusNotModified)
		}
	}))
	defer srv.Close()
	withTestTLSClient(t, srv)

	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "device-config.json")

	var out, errOut bytes.Buffer
	if code := runCLI([]string{"enroll", "--hub", srv.URL, "--code", "abc", "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("enroll failed: %d %s", code, errOut.String())
	}

	// Enqueue an event in the spool so run --once attempts an upload.
	sp, err := spool.NewSpool(dir)
	if err != nil {
		t.Fatal(err)
	}
	bKey := config.BindingKey(srv.URL, "home-ultra")
	if err := sp.Enqueue(bKey, []model.UsageEvent{{
		SchemaVersion: model.SchemaVersion,
		EventID:       fmt.Sprintf("%064x", 1),
		OS:            "macos",
		ClientApp:     "antigravity-app",
		Model:         "gemini-4-carbon",
		InputTokens:   100,
		OutputTokens:  50,
		EventTS:       "2026-12-07T14:00:00Z",
	}}); err != nil {
		t.Fatal(err)
	}

	// 1. Hold exclusive lock -> concurrent `run --once` MUST fail immediately!
	lock, err := fsutil.TryAcquireLock(fsutil.DataDirLockPath(dir))
	if err != nil {
		t.Fatalf("acquire test lock failed: %v", err)
	}
	out.Reset()
	errOut.Reset()
	code := runCLI([]string{"run", "--once", "--config", cfgPath}, &out, &errOut)
	if code == 0 {
		_ = lock.Release()
		t.Fatalf("expected concurrent run --once to fail while exclusive lock is held")
	}
	_ = lock.Release()

	// 2. Release lock -> `run --once` runs, hits HTTP 500 on ingest, MUST exit non-zero!
	out.Reset()
	errOut.Reset()
	code = runCLI([]string{"run", "--once", "--config", cfgPath}, &out, &errOut)
	if code == 0 {
		t.Fatalf("expected run --once to return non-zero exit code when ingest upload fails")
	}
	// Event MUST remain in spool!
	if n, _ := sp.Len(bKey); n != 1 {
		t.Fatalf("expected unuploaded event preserved in spool, got len=%d", n)
	}
}

func TestCLI_ReenrollQuarantinesOldSpoolOnUserChange(t *testing.T) {
	enrollUser := "alice"
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/enroll" {
			_ = json.NewEncoder(w).Encode(model.EnrollResponse{
				GroupID:     "home-ultra",
				UserID:      enrollUser,
				DeviceID:    "shared-mac",
				DeviceToken: "tok-" + enrollUser,
				EnrolledAt:  "2026-12-07T04:00:00Z",
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()
	withTestTLSClient(t, srv)

	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "device-config.json")

	var out, errOut bytes.Buffer
	if code := runCLI([]string{"enroll", "--hub", srv.URL, "--code", "c1", "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("initial enroll failed: %s", errOut.String())
	}

	sp, err := spool.NewSpool(dir)
	if err != nil {
		t.Fatal(err)
	}
	bKey := config.BindingKey(srv.URL, "home-ultra")
	if err := sp.Enqueue(bKey, []model.UsageEvent{{
		SchemaVersion: model.SchemaVersion,
		EventID:       fmt.Sprintf("%064x", 99),
		OS:            "macos",
		ClientApp:     "antigravity-app",
		Model:         "gemini-4-carbon",
		InputTokens:   500,
		OutputTokens:  100,
		EventTS:       "2026-12-07T14:00:00Z",
	}}); err != nil {
		t.Fatal(err)
	}

	// Re-enroll same group_id as different user "bob" -> old alice spool MUST be quarantined!
	enrollUser = "bob"
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"enroll", "--hub", srv.URL, "--code", "c2", "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("re-enroll failed: %s", errOut.String())
	}
	if !strings.Contains(out.String(), "Quarantined previous spool") {
		t.Fatalf("expected quarantine notice on re-enrollment, got: %s", out.String())
	}
	if n, _ := sp.Len(bKey); n != 0 {
		t.Fatalf("expected empty live spool after re-enrollment quarantine, got len=%d", n)
	}
}

func TestCLI_MultiHubSameGroupIDCoexistenceAndEmailConflict(t *testing.T) {
	srvB := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/enroll" {
			_ = json.NewEncoder(w).Encode(model.EnrollResponse{
				GroupID:     "default",
				GroupName:   "Family B",
				UserID:      "usr_a_in_b",
				GoogleEmail: "a-for-b@gmail.com",
				DeviceID:    "a-mac",
				DeviceToken: "tok-hub-b",
				EnrolledAt:  "2026-12-07T04:00:00Z",
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer srvB.Close()

	emailForC := "a-for-c@gmail.com"
	srvC := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/enroll" {
			_ = json.NewEncoder(w).Encode(model.EnrollResponse{
				GroupID:     "default",
				GroupName:   "Family C",
				UserID:      "usr_a_in_c",
				GoogleEmail: emailForC,
				DeviceID:    "a-mac",
				DeviceToken: "tok-hub-c",
				EnrolledAt:  "2026-12-07T05:00:00Z",
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer srvC.Close()

	// Trust both TLS test servers
	origFactory := newClientFunc
	t.Cleanup(func() { newClientFunc = origFactory })
	newClientFunc = func() *syncer.Client {
		c := syncer.NewClient(Version)
		c.HTTPClient = srvB.Client()
		return c
	}

	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "device-config.json")
	var out, errOut bytes.Buffer

	// 1. Enroll into Hub B without passing --group or --email (auto-populated from Hub response)
	if code := runCLI([]string{"enroll", "--hub", srvB.URL, "--code", "code-b", "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("enroll Hub B failed: %s", errOut.String())
	}

	// Switch HTTP client to trust Hub C
	newClientFunc = func() *syncer.Client {
		c := syncer.NewClient(Version)
		c.HTTPClient = srvC.Client()
		return c
	}

	// 2. Duplicate Google email across Hub B and Hub C MUST be rejected!
	emailForC = "a-for-b@gmail.com"
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"enroll", "--hub", srvC.URL, "--code", "code-c-dup", "--config", cfgPath}, &out, &errOut); code == 0 {
		t.Fatalf("expected enroll to reject duplicate Google email across Hubs")
	}
	if !strings.Contains(errOut.String(), "already bound") {
		t.Fatalf("expected already bound error, got: %s", errOut.String())
	}

	// 3. Distinct Google email with SAME group_id="default" on Hub C MUST coexist cleanly!
	emailForC = "a-for-c@gmail.com"
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"enroll", "--hub", srvC.URL, "--code", "code-c-ok", "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("enroll Hub C failed: %s", errOut.String())
	}

	cfg, err := config.LoadConfig(cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.Groups) != 2 {
		t.Fatalf("expected 2 coexisting group bindings for Hub B and Hub C, got %d: %+v", len(cfg.Groups), cfg.Groups)
	}
	if cfg.Groups[0].StateCachePath == cfg.Groups[1].StateCachePath {
		t.Fatalf("expected distinct state cache paths for Hub B and Hub C, both were %q", cfg.Groups[0].StateCachePath)
	}
	if len(cfg.Groups[0].AccountFilter.FamilyEmails) != 1 || cfg.Groups[0].AccountFilter.FamilyEmails[0] != "a-for-b@gmail.com" {
		t.Fatalf("expected Hub B auto-matched email a-for-b@gmail.com, got %+v", cfg.Groups[0].AccountFilter.FamilyEmails)
	}
	if len(cfg.Groups[1].AccountFilter.FamilyEmails) != 1 || cfg.Groups[1].AccountFilter.FamilyEmails[0] != "a-for-c@gmail.com" {
		t.Fatalf("expected Hub C auto-matched email a-for-c@gmail.com, got %+v", cfg.Groups[1].AccountFilter.FamilyEmails)
	}

	tokens, err := config.LoadTokens(config.TokensPathForConfig(cfgPath))
	if err != nil {
		t.Fatal(err)
	}
	if tokB, ok := tokens.GetForBinding(srvB.URL, "default", false); !ok || tokB != "tok-hub-b" {
		t.Fatalf("expected Hub B token preserved, got ok=%v tok=%q", ok, tokB)
	}
	if tokC, ok := tokens.GetForBinding(srvC.URL, "default", false); !ok || tokC != "tok-hub-c" {
		t.Fatalf("expected Hub C token saved, got ok=%v tok=%q", ok, tokC)
	}
}

func TestCLI_BackfillUntilSourceListRollback_AndNoLockContention(t *testing.T) {
	var lastBackfillID string
	var rolledBackID string

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/ingest" && r.Method == http.MethodPost:
			var batch model.IngestBatch
			if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			lastBackfillID = batch.BackfillID
			_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
				AcceptedCount: len(batch.Events),
				Rejected:      []model.IngestRejectedItem{},
				ServerTimeUTC: "2026-12-08T07:00:00Z",
				BackfillID:    batch.BackfillID,
			})
		case strings.HasPrefix(r.URL.Path, "/v1/backfill/") && r.Method == http.MethodDelete:
			rolledBackID = strings.TrimPrefix(r.URL.Path, "/v1/backfill/")
			_ = json.NewEncoder(w).Encode(model.BackfillRollbackResponse{
				BackfillID:    rolledBackID,
				DeletedCount:  1,
				ServerTimeUTC: "2026-12-08T07:01:00Z",
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	withTestTLSClient(t, srv)

	dir := t.TempDir()
	brainApp := filepath.Join(dir, "brain-app")
	appStoragePath := filepath.Join(dir, "app_storage.json")
	if err := os.WriteFile(appStoragePath, []byte(`{"agy.onboarding.lastLoginUsername":"alice@gmail.com","agy.onboarding.lastLoginIsGcpTos":"false"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	logFile := filepath.Join(brainApp, "conv-pre", ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(logFile), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(logFile, []byte(
		`{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":100,"output_tokens":50,"event_ts":"2026-12-08T02:30:00Z"}`+"\n"+
			`{"step_index":2,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":200,"output_tokens":50,"event_ts":"2026-12-08T05:00:00Z"}`+"\n",
	), 0o600); err != nil {
		t.Fatal(err)
	}

	cfgPath := filepath.Join(dir, "device-config.json")
	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		WatchRoots: []config.WatchRoot{
			{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brainApp, Enabled: true},
		},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         srv.URL,
			UserID:         "alice",
			DeviceID:       "alice-mac",
			EnrolledAt:     "2026-12-08T01:00:00Z",
			StateCachePath: filepath.Join(dir, "state-home-ultra.json"),
			AccountFilter: config.AccountFilter{
				Enabled:              true,
				FamilyEmails:         []string{"alice@gmail.com"},
				IgnoreGcpTosAccounts: true,
				AppStoragePath:       &appStoragePath,
			},
		}},
	}
	if err := config.SaveConfig(cfgPath, cfg); err != nil {
		t.Fatal(err)
	}
	tokens := &config.TokenStore{Tokens: map[string]string{config.BindingKey(srv.URL, "home-ultra"): "tok-1"}}
	if err := config.SaveTokens(config.TokensPathForConfig(cfgPath), tokens); err != nil {
		t.Fatal(err)
	}

	// Simulate an active background `agy-fairshare run` daemon holding the exclusive dataDir lock!
	lock, err := fsutil.TryAcquireLock(fsutil.DataDirLockPath(dir))
	if err != nil {
		t.Fatalf("acquire test daemon lock: %v", err)
	}
	defer func() { _ = lock.Release() }()

	var out, errOut bytes.Buffer

	// 1. --dry-run with --until and --source MUST succeed even while daemon holds lock!
	code := runCLI([]string{
		"backfill",
		"--since", "2026-12-08T02:00:00Z",
		"--until", "2026-12-08T04:00:00Z",
		"--source", "agy_app",
		"--dry-run",
		"--config", cfgPath,
	}, &out, &errOut)
	if code != 0 {
		t.Fatalf("backfill --dry-run failed while daemon lock held: code=%d stderr=%s", code, errOut.String())
	}
	if !strings.Contains(out.String(), "matched=1") || !strings.Contains(out.String(), "agy_app=1") || !strings.Contains(out.String(), "unowned=1") {
		t.Fatalf("unexpected dry-run breakdown output: %s", out.String())
	}

	// 2. Real backfill MUST upload the 1 matched event, print backfill_id + undo command, and record history!
	out.Reset()
	errOut.Reset()
	code = runCLI([]string{
		"backfill",
		"--since", "2026-12-08T02:00:00Z",
		"--until", "2026-12-08T04:00:00Z",
		"--source", "agy_app",
		"--config", cfgPath,
	}, &out, &errOut)
	if code != 0 {
		t.Fatalf("real backfill failed: code=%d stderr=%s", code, errOut.String())
	}
	if lastBackfillID == "" || !strings.Contains(out.String(), "backfill_id="+lastBackfillID) || !strings.Contains(out.String(), "--rollback "+lastBackfillID) {
		t.Fatalf("expected backfill_id & undo hint in output, got: %s", out.String())
	}

	// 3. --list MUST show the active backfill record.
	out.Reset()
	errOut.Reset()
	code = runCLI([]string{"backfill", "--list", "--config", cfgPath}, &out, &errOut)
	if code != 0 || !strings.Contains(out.String(), lastBackfillID) || !strings.Contains(out.String(), "status=active") {
		t.Fatalf("unexpected --list output (code=%d err=%s): %s", code, errOut.String(), out.String())
	}

	// 4. --rollback MUST call Hub DELETE /v1/backfill/:id and mark local history rolled_back!
	out.Reset()
	errOut.Reset()
	code = runCLI([]string{"backfill", "--rollback", lastBackfillID, "--config", cfgPath}, &out, &errOut)
	if code != 0 || rolledBackID != lastBackfillID || !strings.Contains(out.String(), "deleted=1") {
		t.Fatalf("unexpected --rollback output (code=%d err=%s): %s", code, errOut.String(), out.String())
	}

	out.Reset()
	errOut.Reset()
	code = runCLI([]string{"backfill", "--list", "--config", cfgPath}, &out, &errOut)
	if code != 0 || !strings.Contains(out.String(), "status=rolled_back") {
		t.Fatalf("expected rolled_back status in --list (code=%d err=%s): %s", code, errOut.String(), out.String())
	}
}

func TestCLI_HookPreInvocation_MarkersAdvisoriesAndFailOpen(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "device-config.json")
	appStoragePath := filepath.Join(dir, "app_storage.json")
	statePath := filepath.Join(dir, "state-home-ultra.json")
	txPath := filepath.Join(dir, ".gemini", "antigravity", "brain", "conv-1", ".system_generated", "logs", "transcript.jsonl")

	// Clear VS Code env vars so /antigravity/ classifies deterministically as antigravity-app.
	t.Setenv("VSCODE_IPC_HOOK", "")
	t.Setenv("VSCODE_PID", "")
	t.Setenv("TERM_PROGRAM", "")
	t.Setenv("AGY_FAIRSHARE_STATE", "")

	// 1. Fail-open on missing config -> prints {} and exits 0.
	var out, errOut bytes.Buffer
	code := runCLIWithStdin(
		[]string{"hook", "pre-invocation", "--config", cfgPath},
		strings.NewReader(fmt.Sprintf(`{"conversationId":"conv-1","transcriptPath":%q,"initialNumSteps":1,"hookEventName":"PreInvocation"}`, txPath)),
		&out, &errOut,
	)
	if code != 0 || strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("expected fail-open {} exit 0 on missing config, got code=%d out=%q err=%q", code, out.String(), errOut.String())
	}

	// Setup valid config, app_storage, transcript, and state cache.
	if err := os.MkdirAll(filepath.Dir(txPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(txPath, []byte(`{"step_index":0}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(appStoragePath, []byte(`{"agy.onboarding.lastLoginUsername":"alice@gmail.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         "https://hub.example.com",
			UserID:         "alice",
			DeviceID:       "alice-mac",
			EnrolledAt:     "2026-12-08T01:00:00Z",
			StateCachePath: statePath,
			AccountFilter: config.AccountFilter{
				Enabled:              true,
				FamilyEmails:         []string{"alice@gmail.com"},
				IgnoreGcpTosAccounts: true,
				AppStoragePath:       &appStoragePath,
			},
		}},
	}
	if err := config.SaveConfig(cfgPath, cfg); err != nil {
		t.Fatal(err)
	}

	writeState := func(status, advisory string) {
		t.Helper()
		raw := fmt.Sprintf(`{"schema_version":"2.1.0","group_id":"home-ultra","group_name":"Home Ultra","state_version":1,"synced_at":"2026-12-08T01:00:00Z","valid_until":"2026-12-08T01:05:00Z","user_id":"alice","status":%q,"advisory_markdown":%q,"members_online":[],"pools":{}}`, status, advisory)
		if err := os.WriteFile(statePath, []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// 2. Fail-open on malformed JSON stdin -> prints {} and exits 0.
	out.Reset()
	code = runCLIWithStdin([]string{"hook", "pre-invocation", "--config", cfgPath}, strings.NewReader("{bad json"), &out, &errOut)
	if code != 0 || strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("expected fail-open {} on bad stdin JSON, got code=%d out=%q", code, out.String())
	}

	// 3. First call on OK status -> records marker, emits {}.
	writeState("OK", "All good")
	out.Reset()
	code = runCLIWithStdin(
		[]string{"hook", "pre-invocation", "--config", cfgPath},
		strings.NewReader(fmt.Sprintf(`{"conversationId":"conv-1","transcriptPath":%q,"initialNumSteps":1,"hookEventName":"PreInvocation"}`, txPath)),
		&out, &errOut,
	)
	if code != 0 || strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("expected {} on OK status, got code=%d out=%q", code, out.String())
	}
	turnPath := filepath.Join(dir, "turn-accounts.jsonl")
	rawMarkers1, err := os.ReadFile(turnPath)
	if err != nil {
		t.Fatalf("expected turn-accounts.jsonl created: %v", err)
	}
	lines1 := strings.Split(strings.TrimSpace(string(rawMarkers1)), "\n")
	aliceHash := model.HashAccountEmail("alice@gmail.com")
	if len(lines1) != 1 || !strings.Contains(lines1[0], aliceHash) {
		t.Fatalf("expected 1 hashed marker for alice (%s), got: %s", aliceHash, string(rawMarkers1))
	}
	if strings.Contains(string(rawMarkers1), "alice@gmail.com") || strings.Contains(string(rawMarkers1), "transcript.jsonl") {
		t.Fatalf("turn-accounts.jsonl MUST NOT leak plaintext email or raw path: %s", string(rawMarkers1))
	}

	// 4. Second call with SAME account & higher offset + WARN_80 -> skips duplicate marker write, emits native injectSteps JSON!
	f, err := os.OpenFile(txPath, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString(`{"step_index":1,"source":"MODEL","status":"DONE"}` + "\n")
	_ = f.Close()
	writeState("WARN_80", "5h pool at 82% — pace lightly")

	out.Reset()
	code = runCLIWithStdin(
		[]string{"hook", "pre-invocation", "--config", cfgPath},
		strings.NewReader(fmt.Sprintf(`{"conversationId":"conv-1","transcriptPath":%q,"initialNumSteps":2,"hookEventName":"PreInvocation"}`, txPath)),
		&out, &errOut,
	)
	if code != 0 {
		t.Fatalf("expected exit 0 on WARN_80, got %d", code)
	}
	var parsed hookInjectOutput
	if err := json.Unmarshal(out.Bytes(), &parsed); err != nil {
		t.Fatalf("expected valid injectSteps JSON, got %q: %v", out.String(), err)
	}
	if len(parsed.InjectSteps) != 1 || parsed.InjectSteps[0].SystemMessage.Metadata.UserMarkdown != "5h pool at 82% — pace lightly" {
		t.Fatalf("unexpected injectSteps payload: %+v", parsed)
	}
	rawMarkers2, err := os.ReadFile(turnPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(rawMarkers2) != string(rawMarkers1) {
		t.Fatalf("expected zero duplicate marker write when account unchanged, got:\n%s", string(rawMarkers2))
	}

	// 5. Switch to personal account -> appends second marker, emits {} (personal does not receive family advisory!).
	if err := os.WriteFile(appStoragePath, []byte(`{"agy.onboarding.lastLoginUsername":"personal@gmail.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	code = runCLIWithStdin(
		[]string{"hook", "pre-invocation", "--config", cfgPath},
		strings.NewReader(fmt.Sprintf(`{"conversationId":"conv-1","transcriptPath":%q,"initialNumSteps":3,"hookEventName":"PreInvocation"}`, txPath)),
		&out, &errOut,
	)
	if code != 0 || strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("expected {} for personal account even when family group is WARN_80, got code=%d out=%q", code, out.String())
	}
	rawMarkers3, err := os.ReadFile(turnPath)
	if err != nil {
		t.Fatal(err)
	}
	lines3 := strings.Split(strings.TrimSpace(string(rawMarkers3)), "\n")
	personalHash := model.HashAccountEmail("personal@gmail.com")
	if len(lines3) != 2 || !strings.Contains(lines3[1], personalHash) {
		t.Fatalf("expected 2nd hashed marker appended for personal (%s), got: %s", personalHash, string(rawMarkers3))
	}

	// 6. Switch back to alice & OVER_100 -> emits injectSteps!
	if err := os.WriteFile(appStoragePath, []byte(`{"agy.onboarding.lastLoginUsername":"alice@gmail.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	writeState("OVER_100", "Quota reached 100%")
	out.Reset()
	code = runCLIWithStdin(
		[]string{"hook", "pre-invocation", "--config", cfgPath},
		strings.NewReader(fmt.Sprintf(`{"conversationId":"conv-1","transcriptPath":%q,"initialNumSteps":4,"hookEventName":"PreInvocation"}`, txPath)),
		&out, &errOut,
	)
	if code != 0 || !strings.Contains(out.String(), "Quota reached 100%") {
		t.Fatalf("expected OVER_100 advisory, got code=%d out=%q", code, out.String())
	}

	// 7. T3 Code userdata transcript -> skips writing turn-accounts.jsonl marker, still allows AGY_FAIRSHARE_STATE advisory.
	t3Tx := filepath.Join(dir, ".t3", "userdata", "inst-1", "brain", "conv-t3", "transcript.jsonl")
	rawBeforeT3, _ := os.ReadFile(turnPath)
	t.Setenv("AGY_FAIRSHARE_STATE", statePath)
	out.Reset()
	code = runCLIWithStdin(
		[]string{"hook", "pre-invocation", "--config", cfgPath},
		strings.NewReader(fmt.Sprintf(`{"conversationId":"conv-t3","transcriptPath":%q,"initialNumSteps":1,"hookEventName":"PreInvocation"}`, t3Tx)),
		&out, &errOut,
	)
	if code != 0 || !strings.Contains(out.String(), "Quota reached 100%") {
		t.Fatalf("expected T3 AGY_FAIRSHARE_STATE advisory fallback, got code=%d out=%q", code, out.String())
	}
	rawAfterT3, _ := os.ReadFile(turnPath)
	if string(rawAfterT3) != string(rawBeforeT3) {
		t.Fatalf("T3 transcript must NEVER write to turn-accounts.jsonl")
	}

	// 8. Empty stdin + AGY_FAIRSHARE_STATE -> still emits advisory without recording any marker.
	out.Reset()
	code = runCLIWithStdin([]string{"hook", "pre-invocation", "--config", cfgPath}, strings.NewReader(""), &out, &errOut)
	if code != 0 || !strings.Contains(out.String(), "Quota reached 100%") {
		t.Fatalf("expected empty stdin + AGY_FAIRSHARE_STATE to emit advisory, got code=%d out=%q", code, out.String())
	}

	// 9. P1-1: Unrecognized/empty app_storage.json ({}) MUST NOT write an empty-account marker.
	t.Setenv("AGY_FAIRSHARE_STATE", "")
	if err := os.WriteFile(appStoragePath, []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	rawBeforeEmpty, _ := os.ReadFile(turnPath)
	out.Reset()
	code = runCLIWithStdin(
		[]string{"hook", "pre-invocation", "--config", cfgPath},
		strings.NewReader(fmt.Sprintf(`{"conversationId":"conv-1","transcriptPath":%q,"initialNumSteps":5,"hookEventName":"PreInvocation"}`, txPath)),
		&out, &errOut,
	)
	if code != 0 || strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("expected {} on empty app_storage, got code=%d out=%q", code, out.String())
	}
	rawAfterEmpty, _ := os.ReadFile(turnPath)
	if string(rawAfterEmpty) != string(rawBeforeEmpty) {
		t.Fatalf("empty-account state MUST NOT append a marker to turn-accounts.jsonl")
	}

	// 10. P1-2: IDE session (VSCODE_IPC_HOOK set) on shared /antigravity/ path MUST NEVER borrow App credentials!
	if err := os.WriteFile(appStoragePath, []byte(`{"agy.onboarding.lastLoginUsername":"alice@gmail.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("VSCODE_IPC_HOOK", "/tmp/fake-vscode.sock")
	rawBeforeIDE, _ := os.ReadFile(turnPath)
	out.Reset()
	code = runCLIWithStdin(
		[]string{"hook", "pre-invocation", "--config", cfgPath},
		strings.NewReader(fmt.Sprintf(`{"conversationId":"conv-ide","transcriptPath":%q,"initialNumSteps":1,"hookEventName":"PreInvocation"}`, filepath.Join(dir, ".gemini", "antigravity", "brain", "conv-ide", "transcript.jsonl"))),
		&out, &errOut,
	)
	if code != 0 || strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("expected {} when IDE has no ide_vscdb_path (must not borrow App account), got code=%d out=%q", code, out.String())
	}
	rawAfterIDE, _ := os.ReadFile(turnPath)
	if string(rawAfterIDE) != string(rawBeforeIDE) {
		t.Fatalf("IDE session MUST NOT borrow App credentials to write a turn marker")
	}
}

func TestCLI_DetectLocalAccountEmails_CLILogFallback(t *testing.T) {
	dir := t.TempDir()
	cliRoot := filepath.Join(dir, ".gemini", "antigravity-cli")
	logDir := filepath.Join(cliRoot, "log")
	if err := os.MkdirAll(logDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(logDir, "cli-20261208-010000.log"), []byte(
		"I1208 01:00:00.100000 1234 auth.go:10] applyAuthResult: email=cli-user@gmail.com, authMethod=consumer\n",
	), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := &config.DeviceConfig{
		WatchRoots: []config.WatchRoot{
			{SourceRootID: "agy_cli", ClientApp: "antigravity-cli", Path: filepath.Join(cliRoot, "brain"), Enabled: true},
		},
		Groups: []config.GroupBinding{{
			GroupID: "home-ultra",
			AccountFilter: config.AccountFilter{
				Enabled:            true,
				FamilyEmails:       []string{"cli-user@gmail.com"},
				CLIOAuthTokenPaths: []string{filepath.Join(cliRoot, "antigravity-oauth-token")},
			},
		}},
	}
	// Also verify a leftover 0-byte antigravity-oauth-token file does NOT block CLI log fallback (P2-4).
	if err := os.WriteFile(filepath.Join(cliRoot, "antigravity-oauth-token"), []byte{}, 0o600); err != nil {
		t.Fatal(err)
	}
	emails := detectLocalAccountEmails(cfg)
	if len(emails) != 1 || emails[0] != "cli-user@gmail.com" {
		t.Fatalf("expected cli-user@gmail.com from CLI log fallback even with empty token file, got %v", emails)
	}
}
