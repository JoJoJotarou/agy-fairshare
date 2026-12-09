package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/lifecycle"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/spool"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/syncer"
)

func runCLI(args []string, stdout, stderr io.Writer) int {
	return Run(args, stdout, stderr)
}

func runCLIWithStdin(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	return RunWithStdin(args, stdin, stdout, stderr)
}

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

	// 1. Hold exclusive lock -> concurrent `run --once` MUST fail immediately,
	// while read-only `status` MUST still succeed!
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
	// Seed a minimal state cache and confirm `status` works while daemon holds the lock.
	loadedCfg, err := config.LoadConfig(cfgPath)
	if err != nil {
		_ = lock.Release()
		t.Fatal(err)
	}
	if err := os.WriteFile(loadedCfg.Groups[0].StateCachePath, []byte(`{"schema_version":"2.1.0","group_id":"home-ultra","status":"OK","advisory_markdown":"ok"}`), 0o600); err != nil {
		_ = lock.Release()
		t.Fatal(err)
	}
	out.Reset()
	errOut.Reset()
	if sCode := runCLI([]string{"status", "--config", cfgPath, "--json"}, &out, &errOut); sCode != 0 {
		_ = lock.Release()
		t.Fatalf("expected read-only status to succeed while daemon lock is held, got code=%d stderr=%s", sCode, errOut.String())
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
	if len(parsed.InjectSteps) != 1 || parsed.InjectSteps[0].ErrorMessage == nil || parsed.InjectSteps[0].ErrorMessage.UserMessage != "🟠 5h pool at 82% — pace lightly" {
		t.Fatalf("unexpected injectSteps payload: %+v", parsed)
	}
	if strings.Contains(out.String(), `"metadata"`) || strings.Contains(out.String(), `"terminationBehavior"`) {
		t.Fatalf("injectSteps must omit metadata and terminationBehavior: %s", out.String())
	}
	rawMarkers2, err := os.ReadFile(turnPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(rawMarkers2) != string(rawMarkers1) {
		t.Fatalf("expected zero duplicate marker write when account unchanged, got:\n%s", string(rawMarkers2))
	}

	// 4b. Repeated WARN_80 in same cycle MUST be deduplicated (returns {})!
	out.Reset()
	code = runCLIWithStdin(
		[]string{"hook", "pre-invocation", "--config", cfgPath},
		strings.NewReader(fmt.Sprintf(`{"conversationId":"conv-1","transcriptPath":%q,"initialNumSteps":2,"hookEventName":"PreInvocation"}`, txPath)),
		&out, &errOut,
	)
	if code != 0 || strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("expected duplicate WARN_80 in same cycle to return {}, got code=%d out=%q", code, out.String())
	}

	// 4c. Escalating WARN_80 -> WARN_95 emits once with 🟠, then deduplicates!
	writeState("WARN_95", "5h pool at 96% — near limit")
	out.Reset()
	code = runCLIWithStdin(
		[]string{"hook", "pre-invocation", "--config", cfgPath},
		strings.NewReader(fmt.Sprintf(`{"conversationId":"conv-1","transcriptPath":%q,"initialNumSteps":2,"hookEventName":"PreInvocation"}`, txPath)),
		&out, &errOut,
	)
	if code != 0 || !strings.Contains(out.String(), "🟠 5h pool at 96% — near limit") {
		t.Fatalf("expected WARN_95 escalation to emit once, got code=%d out=%q", code, out.String())
	}
	out.Reset()
	code = runCLIWithStdin(
		[]string{"hook", "pre-invocation", "--config", cfgPath},
		strings.NewReader(fmt.Sprintf(`{"conversationId":"conv-1","transcriptPath":%q,"initialNumSteps":2,"hookEventName":"PreInvocation"}`, txPath)),
		&out, &errOut,
	)
	if code != 0 || strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("expected second WARN_95 in same cycle to return {}, got code=%d out=%q", code, out.String())
	}

	// 5. Switch to personal account -> appends "none" cutoff marker, emits {} (personal does not receive family advisory!).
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
		t.Fatalf("expected {} for personal account even when family group is WARN_95, got code=%d out=%q", code, out.String())
	}
	rawMarkers3, err := os.ReadFile(turnPath)
	if err != nil {
		t.Fatal(err)
	}
	lines3 := strings.Split(strings.TrimSpace(string(rawMarkers3)), "\n")
	if len(lines3) != 2 || !strings.Contains(lines3[1], `"account_hash":"none"`) {
		t.Fatalf("expected 2nd cutoff marker (\"none\") appended for non-family account, got: %s", string(rawMarkers3))
	}

	// 6. Switch back to alice & OVER_100 -> emits 🔴 on EVERY turn (not deduplicated)!
	if err := os.WriteFile(appStoragePath, []byte(`{"agy.onboarding.lastLoginUsername":"alice@gmail.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	writeState("OVER_100", "Quota reached 100%")
	for attempt := 1; attempt <= 2; attempt++ {
		out.Reset()
		code = runCLIWithStdin(
			[]string{"hook", "pre-invocation", "--config", cfgPath},
			strings.NewReader(fmt.Sprintf(`{"conversationId":"conv-1","transcriptPath":%q,"initialNumSteps":4,"hookEventName":"PreInvocation"}`, txPath)),
			&out, &errOut,
		)
		if code != 0 || !strings.Contains(out.String(), "🔴 Quota reached 100%") {
			t.Fatalf("attempt %d: expected OVER_100 advisory on every turn, got code=%d out=%q", attempt, code, out.String())
		}
	}

	// 6b. Returning to OK clears seen state so a later WARN_80 fires once again!
	writeState("OK", "Quota plenty")
	out.Reset()
	code = runCLIWithStdin(
		[]string{"hook", "pre-invocation", "--config", cfgPath},
		strings.NewReader(fmt.Sprintf(`{"conversationId":"conv-1","transcriptPath":%q,"initialNumSteps":5,"hookEventName":"PreInvocation"}`, txPath)),
		&out, &errOut,
	)
	if code != 0 || strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("expected OK to emit {} and reset seen state, got code=%d out=%q", code, out.String())
	}
	writeState("WARN_80", "5h pool at 81% again")
	out.Reset()
	code = runCLIWithStdin(
		[]string{"hook", "pre-invocation", "--config", cfgPath},
		strings.NewReader(fmt.Sprintf(`{"conversationId":"conv-1","transcriptPath":%q,"initialNumSteps":6,"hookEventName":"PreInvocation"}`, txPath)),
		&out, &errOut,
	)
	if code != 0 || !strings.Contains(out.String(), "🟠 5h pool at 81% again") {
		t.Fatalf("expected WARN_80 after OK reset to emit once again, got code=%d out=%q", code, out.String())
	}
	// Leave state at OVER_100 for T3 test below.
	writeState("OVER_100", "Quota reached 100%")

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

	// 9. Empty/logged-out app_storage.json ({}) MUST record explicit "none" cutoff marker so subsequent turns never stick to prior family account.
	t.Setenv("AGY_FAIRSHARE_STATE", "")
	if err := os.WriteFile(appStoragePath, []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	rawBeforeEmpty, _ := os.ReadFile(turnPath)
	linesBeforeEmpty := strings.Split(strings.TrimSpace(string(rawBeforeEmpty)), "\n")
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
	linesAfterEmpty := strings.Split(strings.TrimSpace(string(rawAfterEmpty)), "\n")
	if len(linesAfterEmpty) != len(linesBeforeEmpty)+1 || !strings.Contains(linesAfterEmpty[len(linesAfterEmpty)-1], `"account_hash":"none"`) {
		t.Fatalf("empty-account state MUST append explicit \"none\" cutoff marker, got:\n%s", string(rawAfterEmpty))
	}

	// 10. P1-2: IDE session (VSCODE_IPC_HOOK set) on shared /antigravity/ path MUST NEVER borrow App credentials,
	// and MUST record a "none" cutoff marker when untrusted/missing ide_vscdb_path!
	if err := os.WriteFile(appStoragePath, []byte(`{"agy.onboarding.lastLoginUsername":"alice@gmail.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("VSCODE_IPC_HOOK", "/tmp/fake-vscode.sock")
	ideTx := filepath.Join(dir, ".gemini", "antigravity", "brain", "conv-ide", "transcript.jsonl")
	out.Reset()
	code = runCLIWithStdin(
		[]string{"hook", "pre-invocation", "--config", cfgPath},
		strings.NewReader(fmt.Sprintf(`{"conversationId":"conv-ide","transcriptPath":%q,"initialNumSteps":1,"hookEventName":"PreInvocation"}`, ideTx)),
		&out, &errOut,
	)
	if code != 0 || strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("expected {} when IDE has no ide_vscdb_path (must not borrow App account), got code=%d out=%q", code, out.String())
	}
	rawAfterIDE, _ := os.ReadFile(turnPath)
	if strings.Contains(string(rawAfterIDE), spool.HashMarkerPath(ideTx)+`"`+`,`+`"offset":0`+`,"step":1,"account_hash":"`+aliceHash) {
		t.Fatalf("IDE session MUST NOT borrow App credentials to write alice hash")
	}
	if !strings.Contains(string(rawAfterIDE), spool.HashMarkerPath(ideTx)) || !strings.Contains(string(rawAfterIDE), `"account_hash":"none"`) {
		t.Fatalf("IDE session without ide_vscdb_path should record \"none\" cutoff marker, got:\n%s", string(rawAfterIDE))
	}

	// 11. Corrupt/unreadable app_storage.json (transientErr) MUST also record "none" cutoff marker when prior marker was family account.
	t.Setenv("VSCODE_IPC_HOOK", "")
	if err := os.WriteFile(appStoragePath, []byte(`{corrupt`), 0o600); err != nil {
		t.Fatal(err)
	}
	// First switch conv-1 back to alice cleanly so we test family -> corrupt transition.
	if err := os.WriteFile(appStoragePath, []byte(`{"agy.onboarding.lastLoginUsername":"alice@gmail.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = runCLIWithStdin(
		[]string{"hook", "pre-invocation", "--config", cfgPath},
		strings.NewReader(fmt.Sprintf(`{"conversationId":"conv-1","transcriptPath":%q,"initialNumSteps":7,"hookEventName":"PreInvocation"}`, txPath)),
		&out, &errOut,
	)
	if err := os.WriteFile(appStoragePath, []byte(`{corrupt`), 0o600); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	code = runCLIWithStdin(
		[]string{"hook", "pre-invocation", "--config", cfgPath},
		strings.NewReader(fmt.Sprintf(`{"conversationId":"conv-1","transcriptPath":%q,"initialNumSteps":8,"hookEventName":"PreInvocation"}`, txPath)),
		&out, &errOut,
	)
	if code != 0 || strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("expected fail-open {} on corrupt app_storage, got code=%d out=%q", code, out.String())
	}
	rawAfterCorrupt, _ := os.ReadFile(turnPath)
	linesAfterCorrupt := strings.Split(strings.TrimSpace(string(rawAfterCorrupt)), "\n")
	if !strings.Contains(linesAfterCorrupt[len(linesAfterCorrupt)-1], `"account_hash":"none"`) {
		t.Fatalf("expected \"none\" cutoff marker on corrupt app_storage, got:\n%s", string(rawAfterCorrupt))
	}
}

func TestCLI_DetectLocalAccountEmails_CLIOAuthTokenOnly(t *testing.T) {
	dir := t.TempDir()
	cliRoot := filepath.Join(dir, ".gemini", "antigravity-cli")
	logDir := filepath.Join(cliRoot, "log")
	if err := os.MkdirAll(logDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// Even if a cli-*.log exists on disk, detectLocalAccountEmails MUST NEVER scrape it.
	if err := os.WriteFile(filepath.Join(logDir, "cli-20261208-010000.log"), []byte(
		"I1208 01:00:00.100000 1234 auth.go:10] applyAuthResult: email=cli-log-only@gmail.com, authMethod=consumer\n",
	), 0o600); err != nil {
		t.Fatal(err)
	}

	tokPath := filepath.Join(cliRoot, "antigravity-oauth-token")
	cfg := &config.DeviceConfig{
		WatchRoots: []config.WatchRoot{
			{SourceRootID: "agy_cli", ClientApp: "antigravity-cli", Path: filepath.Join(cliRoot, "brain"), Enabled: true},
		},
		Groups: []config.GroupBinding{{
			GroupID: "home-ultra",
			AccountFilter: config.AccountFilter{
				Enabled:            true,
				FamilyEmails:       []string{"cli-user@gmail.com"},
				CLIOAuthTokenPaths: []string{tokPath},
			},
		}},
	}

	// 1. Missing antigravity-oauth-token -> returns empty (never reads cli-*.log).
	if emails := detectLocalAccountEmails(cfg); len(emails) != 0 {
		t.Fatalf("expected empty emails when CLI OAuth token is missing (must not read cli-*.log), got %v", emails)
	}

	// 2. Empty 0-byte antigravity-oauth-token -> still returns empty.
	if err := os.WriteFile(tokPath, []byte{}, 0o600); err != nil {
		t.Fatal(err)
	}
	if emails := detectLocalAccountEmails(cfg); len(emails) != 0 {
		t.Fatalf("expected empty emails when CLI OAuth token is 0 bytes, got %v", emails)
	}

	// 3. Valid antigravity-oauth-token -> extracts email cleanly.
	if err := os.WriteFile(tokPath, []byte(`{"id_token_email":"CLI-User@Gmail.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	emails := detectLocalAccountEmails(cfg)
	if len(emails) != 1 || emails[0] != "cli-user@gmail.com" {
		t.Fatalf("expected [cli-user@gmail.com] from antigravity-oauth-token, got %v", emails)
	}
}

func withMockServiceDeps(t *testing.T, homeDir string, runCmd lifecycle.RunCmdFunc) {
	t.Helper()
	prev := newServiceDepsFunc
	t.Cleanup(func() { newServiceDepsFunc = prev })
	newServiceDepsFunc = func(cfgPath string) lifecycle.ServiceDeps {
		return lifecycle.ServiceDeps{
			GOOS:       runtime.GOOS,
			HomeDir:    homeDir,
			DataDir:    filepath.Dir(cfgPath),
			ConfigPath: cfgPath,
			BinaryPath: "/usr/local/bin/agy-fairshare",
			UID:        501,
			Username:   "tester",
			RunCmd:     runCmd,
		}
	}
}

func TestCLI_PluginTrustServiceDoctorAndUninstall(t *testing.T) {
	homeDir := t.TempDir()
	t.Setenv("HOME", homeDir)

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/health":
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "version": "2.1.0"})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	withTestTLSClient(t, srv)

	dataDir := filepath.Join(homeDir, ".agy-fairshare")
	cfgPath := filepath.Join(dataDir, "device-config.json")
	pluginDir := lifecycle.DefaultPluginDir(homeDir)

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            config.NormalizeOS(runtime.GOOS),
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         srv.URL,
			UserID:         "alice",
			DeviceID:       "alice-mac",
			EnrolledAt:     "2026-12-08T01:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state-home-ultra.json"),
			AccountFilter: config.AccountFilter{
				Enabled:              true,
				FamilyEmails:         []string{"alice@gmail.com"},
				IgnoreGcpTosAccounts: true,
			},
		}},
	}
	if err := config.SaveConfig(cfgPath, cfg); err != nil {
		t.Fatal(err)
	}
	tokens := &config.TokenStore{Tokens: map[string]string{
		config.BindingKey(srv.URL, "home-ultra"): "agy_dev_secret_token_999",
	}}
	if err := config.SaveTokens(config.TokensPathForConfig(cfgPath), tokens); err != nil {
		t.Fatal(err)
	}

	serviceRunning := false
	withMockServiceDeps(t, homeDir, func(_ context.Context, name string, args ...string) (string, error) {
		joined := name + " " + strings.Join(args, " ")
		switch {
		case strings.Contains(joined, "bootstrap"), strings.Contains(joined, "enable --now"), strings.Contains(joined, "/Run"), strings.Contains(joined, " start "):
			serviceRunning = true
			return "", nil
		case strings.Contains(joined, "bootout"), strings.Contains(joined, " stop "), strings.Contains(joined, "/End"), strings.Contains(joined, "disable --now"):
			if !serviceRunning && strings.Contains(joined, "bootout") {
				return "not loaded", errors.New("exit 3")
			}
			serviceRunning = false
			return "", nil
		case strings.Contains(joined, "print"):
			if serviceRunning {
				return "state = running\npid = 7777\n", nil
			}
			return "not loaded", errors.New("exit 113")
		case strings.Contains(joined, "is-active"):
			if serviceRunning {
				return "active\n", nil
			}
			return "inactive\n", errors.New("exit 3")
		case strings.Contains(joined, "/Query"):
			if serviceRunning {
				return "Status: Running\n", nil
			}
			return "Status: Ready\n", nil
		default:
			return "", nil
		}
	})

	var out, errOut bytes.Buffer

	// 1. install-plugin sets cfg.PluginHooksInstalled = true
	if code := runCLI([]string{"install-plugin", "--plugin-dir", pluginDir, "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("install-plugin failed (%d): %s", code, errOut.String())
	}
	cfgLoaded, err := config.LoadConfig(cfgPath)
	if err != nil || !cfgLoaded.PluginHooksInstalled {
		t.Fatalf("expected PluginHooksInstalled=true after install-plugin, got err=%v cfg=%+v", err, cfgLoaded)
	}

	// 2. trust --t3 & --cli (auto-selects single group), then --untrust
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"trust", "--t3", "china0001-20x", "--cli", "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("trust failed (%d): %s", code, errOut.String())
	}
	cfgLoaded, _ = config.LoadConfig(cfgPath)
	if len(cfgLoaded.Groups[0].AccountFilter.T3Instances) != 1 || cfgLoaded.Groups[0].AccountFilter.T3Instances[0] != "china0001-20x" {
		t.Fatalf("expected T3Instances=[china0001-20x], got %+v", cfgLoaded.Groups[0].AccountFilter.T3Instances)
	}
	if len(cfgLoaded.Groups[0].AccountFilter.TrustedClients) != 1 || cfgLoaded.Groups[0].AccountFilter.TrustedClients[0] != "antigravity-cli" {
		t.Fatalf("expected TrustedClients=[antigravity-cli], got %+v", cfgLoaded.Groups[0].AccountFilter.TrustedClients)
	}

	// Add second group to verify conflict rejection & --group requirement.
	cfgLoaded.UpsertGroup(config.GroupBinding{
		GroupID:        "friends-pro",
		HubURL:         srv.URL,
		UserID:         "alice2",
		DeviceID:       "alice-mac",
		EnrolledAt:     "2026-12-08T01:00:00Z",
		StateCachePath: filepath.Join(dataDir, "state-friends-pro.json"),
		AccountFilter:  config.AccountFilter{Enabled: true, FamilyEmails: []string{"alice2@gmail.com"}, IgnoreGcpTosAccounts: true},
	})
	if err := config.SaveConfig(cfgPath, cfgLoaded); err != nil {
		t.Fatal(err)
	}

	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"trust", "--cli", "--config", cfgPath}, &out, &errOut); code == 0 {
		t.Fatalf("expected trust without --group to fail when >1 groups configured")
	}

	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"trust", "--group", "friends-pro", "--cli", "--config", cfgPath}, &out, &errOut); code == 0 {
		t.Fatalf("expected conflict error when two groups attempt to trust antigravity-cli")
	}

	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"trust", "--group", "friends-pro", "--t3", "china0001-20x", "--config", cfgPath}, &out, &errOut); code == 0 {
		t.Fatalf("expected conflict error when two groups attempt to trust same T3 instance")
	}

	// Untrust from home-ultra cleanly.
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"trust", "--group", "home-ultra", "--t3", "china0001-20x", "--untrust", "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("trust --untrust failed (%d): %s", code, errOut.String())
	}
	cfgLoaded, _ = config.LoadConfig(cfgPath)
	if len(cfgLoaded.Groups[0].AccountFilter.T3Instances) != 0 {
		t.Fatalf("expected T3Instances empty after --untrust, got %+v", cfgLoaded.Groups[0].AccountFilter.T3Instances)
	}

	// Remove second group so doctor sees clean single-group tokens.
	cfgLoaded.Groups = cfgLoaded.Groups[:1]
	_ = config.SaveConfig(cfgPath, cfgLoaded)

	// 3. service install / status / logs
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"service", "install", "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("service install failed (%d): %s", code, errOut.String())
	}
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"service", "status", "--config", cfgPath}, &out, &errOut); code != 0 || !strings.Contains(out.String(), "Running:   true") {
		t.Fatalf("unexpected service status (%d): out=%s err=%s", code, out.String(), errOut.String())
	}
	if err := os.WriteFile(filepath.Join(dataDir, "logs", "collector.log"), []byte("boot\nready\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"service", "logs", "-n", "1", "--config", cfgPath}, &out, &errOut); code != 0 || out.String() != "ready\n" {
		t.Fatalf("unexpected service logs (%d): out=%q err=%s", code, out.String(), errOut.String())
	}

	// 4. doctor --json (default shows plaintext email, zero token leak, healthy hub & service & plugin)
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"doctor", "--config", cfgPath, "--json"}, &out, &errOut); code != 0 {
		t.Fatalf("doctor --json failed (%d): out=%s err=%s", code, out.String(), errOut.String())
	}
	if strings.Contains(out.String(), "agy_dev_secret_token_999") {
		t.Fatalf("doctor --json leaked device token:\n%s", out.String())
	}
	if !strings.Contains(out.String(), "alice@gmail.com") {
		t.Fatalf("expected plaintext email in default doctor --json output:\n%s", out.String())
	}
	if strings.Contains(out.String(), "a***@gmail.com") {
		t.Fatalf("did not expect redacted email in default doctor --json output:\n%s", out.String())
	}
	var report lifecycle.DoctorReport
	if err := json.Unmarshal(out.Bytes(), &report); err != nil {
		t.Fatalf("parse doctor json: %v\n%s", err, out.String())
	}
	if report.OverallStatus != "ok" {
		t.Fatalf("expected doctor OverallStatus=ok, got %q (%+v)", report.OverallStatus, report.Checks)
	}

	// 4b. doctor --redact --json (masks email, zero plaintext email & zero token leak)
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"doctor", "--config", cfgPath, "--redact", "--json"}, &out, &errOut); code != 0 {
		t.Fatalf("doctor --redact --json failed (%d): out=%s err=%s", code, out.String(), errOut.String())
	}
	if strings.Contains(out.String(), "alice@gmail.com") || strings.Contains(out.String(), "agy_dev_secret_token_999") {
		t.Fatalf("doctor --redact --json leaked plaintext email or token:\n%s", out.String())
	}
	if !strings.Contains(out.String(), "a***@gmail.com") {
		t.Fatalf("expected redacted email a***@gmail.com in doctor --redact --json output:\n%s", out.String())
	}

	// 5. uninstall-plugin sets PluginHooksInstalled=false
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"uninstall-plugin", "--plugin-dir", pluginDir, "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("uninstall-plugin failed (%d): %s", code, errOut.String())
	}
	cfgLoaded, _ = config.LoadConfig(cfgPath)
	if cfgLoaded.PluginHooksInstalled {
		t.Fatalf("expected PluginHooksInstalled=false after uninstall-plugin")
	}

	// 6. uninstall --purge without --yes on non-TTY refuses cleanly
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"uninstall", "--purge", "--config", cfgPath}, &out, &errOut); code == 0 {
		t.Fatalf("expected uninstall --purge without --yes on non-TTY to fail")
	}

	// 6b. P0 safety guard: uninstall --purge --yes MUST refuse /device-config.json and $HOME/device-config.json without touching disk.
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"uninstall", "--purge", "--yes", "--config", "/device-config.json"}, &out, &errOut); code == 0 {
		t.Fatalf("expected uninstall --purge --yes --config /device-config.json to be refused")
	}
	homeCfg := filepath.Join(homeDir, "device-config.json")
	if err := os.WriteFile(homeCfg, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"uninstall", "--purge", "--yes", "--config", homeCfg}, &out, &errOut); code == 0 {
		t.Fatalf("expected uninstall --purge --yes --config $HOME/device-config.json to be refused")
	}
	if _, err := os.Stat(homeCfg); err != nil {
		t.Fatalf("$HOME/device-config.json MUST NOT be deleted when purge is refused: %v", err)
	}

	// 7. uninstall --purge --yes removes plugin, service, and dataDir
	if _, err := lifecycle.InstallPlugin(lifecycle.PluginOptions{PluginDir: pluginDir, Version: Version, GOOS: runtime.GOOS}); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"uninstall", "--purge", "--yes", "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("uninstall --purge --yes failed (%d): %s", code, errOut.String())
	}
	if _, err := os.Stat(dataDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected dataDir purged, got stat err=%v", err)
	}
	if _, err := os.Stat(pluginDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected pluginDir removed, got stat err=%v", err)
	}
	if !strings.Contains(out.String(), "Next steps:") {
		t.Fatalf("expected uninstall next steps, got:\n%s", out.String())
	}
}

type blockingReader struct{}

func (blockingReader) Read([]byte) (int, error) {
	panic("enroll MUST NEVER read stdin in non-TTY / --non-interactive mode")
}

func TestCLI_EnrollInteractivePromptsAndNonTTYNeverBlocks(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/enroll" {
			var req model.EnrollRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(model.EnrollResponse{
				GroupID:     "home-ultra",
				GroupName:   "Home Ultra",
				UserID:      "alice",
				GoogleEmail: "alice@gmail.com",
				DeviceID:    req.DeviceID,
				DeviceToken: "tok-123",
				EnrolledAt:  "2026-12-08T01:00:00Z",
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()
	withTestTLSClient(t, srv)

	// Part A: Non-TTY stdin MUST NEVER read or block on stdin, releases lock cleanly, and rejects removed enroll flags.
	t.Run("non_tty_never_blocks_and_removed_flags_rejected", func(t *testing.T) {
		homeDir := t.TempDir()
		t.Setenv("HOME", homeDir)
		cfgPath := filepath.Join(homeDir, ".agy-fairshare", "device-config.json")

		// Seed T3 & CLI dirs so prompts WOULD trigger if TTY guard failed.
		userdataDir := filepath.Join(homeDir, ".t3", "userdata")
		_ = os.MkdirAll(userdataDir, 0o755)
		_ = os.WriteFile(filepath.Join(userdataDir, "settings.json"), []byte(`{"providerInstances":{"t3-inst":{"driver":"antigravity","enabled":true,"displayName":"T3 Inst"}}}`), 0o600)
		_ = os.MkdirAll(filepath.Join(homeDir, ".gemini", "antigravity-cli", "brain"), 0o755)

		var out, errOut bytes.Buffer
		// Removed flags --install-plugin / --install-service MUST fail flag parsing cleanly.
		for _, badFlag := range []string{"--install-plugin", "--install-service"} {
			out.Reset()
			errOut.Reset()
			if badCode := runCLIWithStdin([]string{
				"enroll",
				"--hub", srv.URL,
				"--code", "code-1",
				badFlag,
				"--config", cfgPath,
			}, blockingReader{}, &out, &errOut); badCode != 2 {
				t.Fatalf("expected exit 2 when passing removed flag %s to enroll, got %d", badFlag, badCode)
			}
		}

		out.Reset()
		errOut.Reset()
		code := runCLIWithStdin([]string{
			"enroll",
			"--hub", srv.URL,
			"--code", "code-1",
			"--config", cfgPath,
		}, blockingReader{}, &out, &errOut)
		if code != 0 {
			t.Fatalf("non-TTY enroll failed (%d): %s", code, errOut.String())
		}
		// Verify data dir lock was released by enroll.
		l, lockErr := fsutil.TryAcquireLock(fsutil.DataDirLockPath(filepath.Dir(cfgPath)))
		if lockErr != nil {
			t.Fatalf("expected data dir lock to be released after enroll: %v", lockErr)
		}
		_ = l.Release()

		cfg, err := config.LoadConfig(cfgPath)
		if err != nil {
			t.Fatal(err)
		}
		if cfg.PluginHooksInstalled {
			t.Fatalf("expected PluginHooksInstalled=false after pure enroll")
		}
		if len(cfg.Groups[0].AccountFilter.T3Instances) != 0 || len(cfg.Groups[0].AccountFilter.TrustedClients) != 0 {
			t.Fatalf("non-TTY enroll should not auto-trust without prompt/flag, got %+v", cfg.Groups[0].AccountFilter)
		}
		if !strings.Contains(out.String(), "agy-fairshare install-plugin") || !strings.Contains(out.String(), "agy-fairshare service install") {
			t.Fatalf("expected two-step next-step hints in enroll output, got:\n%s", out.String())
		}
	})

	// Part B: Interactive TTY prompts for discovered T3 instance and CLI brain dir.
	t.Run("interactive_tty_t3_and_cli_prompts", func(t *testing.T) {
		homeDir := t.TempDir()
		t.Setenv("HOME", homeDir)
		cfgPath := filepath.Join(homeDir, ".agy-fairshare", "device-config.json")

		userdataDir := filepath.Join(homeDir, ".t3", "userdata")
		_ = os.MkdirAll(userdataDir, 0o755)
		_ = os.WriteFile(filepath.Join(userdataDir, "settings.json"), []byte(`{"providerInstances":{"china0001-20x":{"driver":"antigravity","enabled":true,"displayName":"China 20x"}}}`), 0o600)
		_ = os.MkdirAll(filepath.Join(homeDir, ".gemini", "antigravity-cli", "brain"), 0o755)

		prevInteractive := isInteractiveStdinFunc
		t.Cleanup(func() { isInteractiveStdinFunc = prevInteractive })
		isInteractiveStdinFunc = func(r io.Reader) bool { return true }

		var out, errOut bytes.Buffer
		code := runCLIWithStdin([]string{
			"enroll",
			"--hub", srv.URL,
			"--code", "code-2",
			"--config", cfgPath,
		}, strings.NewReader("y\ny\n"), &out, &errOut)
		if code != 0 {
			t.Fatalf("interactive enroll failed (%d): %s", code, errOut.String())
		}

		cfg, err := config.LoadConfig(cfgPath)
		if err != nil {
			t.Fatal(err)
		}
		af := cfg.Groups[0].AccountFilter
		if len(af.T3Instances) != 1 || af.T3Instances[0] != "china0001-20x" {
			t.Fatalf("expected T3Instances=[china0001-20x] from interactive prompt, got %+v", af.T3Instances)
		}
		if len(af.TrustedClients) != 1 || af.TrustedClients[0] != "antigravity-cli" {
			t.Fatalf("expected TrustedClients=[antigravity-cli] from interactive prompt, got %+v", af.TrustedClients)
		}
		if !strings.Contains(out.String(), "Next steps:") {
			t.Fatalf("expected Next steps in enroll output, got:\n%s", out.String())
		}
	})
}

func TestCLI_WarnUnmatchedBindings_RedactsLocalEmails(t *testing.T) {
	dir := t.TempDir()
	appStoragePath := filepath.Join(dir, "app_storage.json")
	if err := os.WriteFile(appStoragePath, []byte(`{"agy.onboarding.lastLoginUsername":"secret.personal@company.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := &config.DeviceConfig{
		Groups: []config.GroupBinding{{
			GroupID: "home-ultra",
			AccountFilter: config.AccountFilter{
				Enabled:        true,
				FamilyEmails:   []string{"family.member@gmail.com"},
				AppStoragePath: &appStoragePath,
			},
		}},
	}

	var errOut bytes.Buffer
	warnUnmatchedBindings(cfg, &errOut)
	got := errOut.String()
	if got == "" {
		t.Fatalf("expected unmatched binding warning on stderr")
	}
	if strings.Contains(got, "secret.personal@company.com") || strings.Contains(got, "family.member@gmail.com") {
		t.Fatalf("warnUnmatchedBindings leaked plaintext email:\n%s", got)
	}
	if !strings.Contains(got, "se***@company.com") || !strings.Contains(got, "fa***@gmail.com") {
		t.Fatalf("expected redacted emails in warnUnmatchedBindings output, got:\n%s", got)
	}
}

func TestCLI_RunOnce_ConfiguresRotatingLogFile(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/enroll":
			_ = json.NewEncoder(w).Encode(model.EnrollResponse{
				GroupID:     "home-ultra",
				UserID:      "alice",
				DeviceID:    "alice-mbp",
				DeviceToken: "tok-log-1",
				EnrolledAt:  "2026-12-08T01:00:00Z",
			})
		case "/v1/state":
			w.WriteHeader(http.StatusNotModified)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	withTestTLSClient(t, srv)

	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "device-config.json")
	var out, errOut bytes.Buffer
	if code := runCLI([]string{"enroll", "--hub", srv.URL, "--code", "c1", "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("enroll failed: %s", errOut.String())
	}

	// Enqueue an invalid/revoked event or trigger a sync error so daemon.logger writes a line to logs/collector.log.
	sp, err := spool.NewSpool(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := sp.Enqueue(config.BindingKey(srv.URL, "home-ultra"), []model.UsageEvent{{
		SchemaVersion: model.SchemaVersion,
		EventID:       fmt.Sprintf("%064x", 42),
		OS:            "macos",
		ClientApp:     "antigravity-app",
		Model:         "gemini-4-neon",
		InputTokens:   10,
		OutputTokens:  5,
		EventTS:       "2026-12-08T01:00:00Z",
	}}); err != nil {
		t.Fatal(err)
	}

	out.Reset()
	errOut.Reset()
	// /v1/ingest returns 404 -> daemon logs upload error to RotatingLogWriter at <dir>/logs/collector.log.
	code := runCLI([]string{"run", "--once", "--config", cfgPath}, &out, &errOut)
	if code == 0 {
		t.Fatalf("expected non-zero exit when ingest returns 404")
	}

	logPath := filepath.Join(dir, "logs", "collector.log")
	rawLog, err := os.ReadFile(logPath)
	if err != nil || len(rawLog) == 0 {
		t.Fatalf("expected rotating log file %q to be created with daemon logs, err=%v len=%d", logPath, err, len(rawLog))
	}
}

func TestCLI_HelpUsageOmitsRemovedEnrollFlags(t *testing.T) {
	var out, errOut bytes.Buffer
	if code := runCLI([]string{"--help"}, &out, &errOut); code != 0 {
		t.Fatalf("--help exited %d: %s", code, errOut.String())
	}
	usage := out.String()
	if strings.Contains(usage, "[--install-plugin]") || strings.Contains(usage, "[--install-service]") {
		t.Fatalf("usage still advertises removed enroll flags:\n%s", usage)
	}
	if !strings.Contains(usage, "install-plugin") || !strings.Contains(usage, "service") {
		t.Fatalf("usage missing install-plugin or service subcommands:\n%s", usage)
	}
	if !strings.Contains(usage, "doctor           [--config <path>] [--redact] [--verbose|-v] [--json]") {
		t.Fatalf("usage missing updated doctor [--redact] line:\n%s", usage)
	}
}

func TestCLI_HookPreInvocation_NeverCompactsTurnAccounts(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "device-config.json")
	appStoragePath := filepath.Join(dir, "app_storage.json")
	txPath := filepath.Join(dir, ".gemini", "antigravity", "brain", "conv-nocompact", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(txPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(txPath, []byte(`{"step_index":0}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(appStoragePath, []byte(`{"agy.onboarding.lastLoginUsername":"alice@gmail.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Setenv("VSCODE_IPC_HOOK", "")
	t.Setenv("VSCODE_PID", "")
	t.Setenv("TERM_PROGRAM", "")
	t.Setenv("AGY_FAIRSHARE_STATE", "")

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         "https://hub.example.com",
			UserID:         "alice",
			DeviceID:       "alice-mac",
			EnrolledAt:     "2026-12-08T01:00:00Z",
			StateCachePath: filepath.Join(dir, "state.json"),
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

	// Pre-populate turn-accounts.jsonl above 2 MiB compaction threshold with old paths.
	turnPath := filepath.Join(dir, "turn-accounts.jsonl")
	var seed bytes.Buffer
	line := fmt.Sprintf(`{"path_hash":%q,"offset":0,"step":1,"account_hash":%q,"ts":"2026-12-08T00:00:00Z"}`+"\n",
		strings.Repeat("a", 64), strings.Repeat("b", 64))
	for seed.Len() < (2<<20)+4096 {
		seed.WriteString(line)
	}
	if err := os.WriteFile(turnPath, seed.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	initialSize := seed.Len()

	var out, errOut bytes.Buffer
	code := runCLIWithStdin(
		[]string{"hook", "pre-invocation", "--config", cfgPath},
		strings.NewReader(fmt.Sprintf(`{"conversationId":"conv-nocompact","transcriptPath":%q,"initialNumSteps":1,"hookEventName":"PreInvocation"}`, txPath)),
		&out, &errOut,
	)
	if code != 0 || strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("expected {} exit 0, got code=%d out=%q", code, out.String())
	}
	st, err := os.Stat(turnPath)
	if err != nil {
		t.Fatal(err)
	}
	if int(st.Size()) <= initialSize {
		t.Fatalf("hook MUST be O(1) append-only and NEVER compact turn-accounts.jsonl (initial=%d, after=%d)", initialSize, st.Size())
	}
}
