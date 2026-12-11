package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/i18n"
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
	t.Setenv("AGY_FAIRSHARE_LANG", "en")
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
	cfgPath := filepath.Join(dir, "config.json")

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
	if !strings.Contains(out.String(), "Group: Home Ultra · Member: alice") ||
		!strings.Contains(out.String(), "Gemini Pool") ||
		!strings.Contains(out.String(), "Personal used 20.0%") {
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
	t.Setenv("AGY_FAIRSHARE_LANG", "en")
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "config.json")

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
	cfgPath := filepath.Join(dir, "config.json")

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
	if err := os.MkdirAll(filepath.Dir(loadedCfg.Groups[0].StateCachePath), 0o700); err != nil {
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
	t.Setenv("AGY_FAIRSHARE_LANG", "en")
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
	cfgPath := filepath.Join(dir, "config.json")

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
	t.Setenv("AGY_FAIRSHARE_LANG", "en")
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
	cfgPath := filepath.Join(dir, "config.json")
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
	t.Setenv("AGY_FAIRSHARE_LANG", "en")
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

	cfgPath := filepath.Join(dir, "config.json")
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
			StateCachePath: filepath.Join(dir, "state", "quota-home-ultra.json"),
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
	if !strings.Contains(out.String(), "scanned 1 events") || !strings.Contains(out.String(), "agy_app=1") || !strings.Contains(out.String(), "1 unowned") {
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
	if lastBackfillID == "" || !strings.Contains(out.String(), "Scanned 1 events: 1 uploaded, 0 already existed") || !strings.Contains(out.String(), "--rollback "+lastBackfillID) {
		t.Fatalf("expected summary & undo hint in output, got: %s", out.String())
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
	if code != 0 || rolledBackID != lastBackfillID || !strings.Contains(out.String(), "deleted 1 events") {
		t.Fatalf("unexpected --rollback output (code=%d err=%s): %s", code, errOut.String(), out.String())
	}

	out.Reset()
	errOut.Reset()
	code = runCLI([]string{"backfill", "--list", "--config", cfgPath}, &out, &errOut)
	if code != 0 || !strings.Contains(out.String(), "status=rolled back") {
		t.Fatalf("expected rolled back status in --list (code=%d err=%s): %s", code, errOut.String(), out.String())
	}
}

func TestCLI_HookPreInvocation_MarkersAdvisoriesAndFailOpen(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "config.json")
	appStoragePath := filepath.Join(dir, "app_storage.json")
	statePath := filepath.Join(dir, "state", "quota-home-ultra.json")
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
		if err := os.MkdirAll(filepath.Dir(statePath), 0o700); err != nil {
			t.Fatal(err)
		}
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
	turnPath := filepath.Join(dir, "state", "turn-accounts.jsonl")
	rawMarkers1, err := os.ReadFile(turnPath)
	if err != nil {
		t.Fatalf("expected state/turn-accounts.jsonl created: %v", err)
	}
	lines1 := strings.Split(strings.TrimSpace(string(rawMarkers1)), "\n")
	aliceHash := model.HashAccountEmail("alice@gmail.com")
	if len(lines1) != 1 || !strings.Contains(lines1[0], aliceHash) || !strings.Contains(lines1[0], `"client":"agy-app"`) {
		t.Fatalf("expected 1 hashed marker for alice (%s) with client agy-app, got: %s", aliceHash, string(rawMarkers1))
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

	// Verify state/hook-seen.json exists and drops unused seen_at field.
	seenRaw, err := os.ReadFile(filepath.Join(dir, "state", "hook-seen.json"))
	if err != nil {
		t.Fatalf("expected state/hook-seen.json created: %v", err)
	}
	if strings.Contains(string(seenRaw), "seen_at") {
		t.Fatalf("state/hook-seen.json must not contain dropped seen_at field: %s", string(seenRaw))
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
	if !strings.Contains(string(rawAfterIDE), spool.HashMarkerPath(ideTx)) || !strings.Contains(string(rawAfterIDE), `"account_hash":"none"`) || !strings.Contains(string(rawAfterIDE), `"client":"agy-ide"`) {
		t.Fatalf("IDE session without ide_vscdb_path should record \"none\" cutoff marker with client agy-ide, got:\n%s", string(rawAfterIDE))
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
	t.Setenv("AGY_FAIRSHARE_LANG", "en")
	homeDir := t.TempDir()
	t.Setenv("HOME", homeDir)
	t.Setenv("USERPROFILE", homeDir)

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
	cfgPath := filepath.Join(dataDir, "config.json")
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
			StateCachePath: filepath.Join(dataDir, "state", "quota-home-ultra.json"),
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

	serviceInstalled := false
	serviceRunning := false
	withMockServiceDeps(t, homeDir, func(_ context.Context, name string, args ...string) (string, error) {
		joined := name + " " + strings.Join(args, " ")
		switch {
		case strings.Contains(joined, "/Create"):
			serviceInstalled = true
			return "", nil
		case strings.Contains(joined, "bootstrap"), strings.Contains(joined, "enable --now"), strings.Contains(joined, "/Run"), strings.Contains(joined, " start "):
			serviceInstalled = true
			serviceRunning = true
			if strings.Contains(joined, "/Run") {
				_ = os.MkdirAll(filepath.Join(dataDir, "state"), 0o700)
				_ = os.WriteFile(filepath.Join(dataDir, "state", "collector.pid"), []byte("7777\n"), 0o600)
			}
			return "", nil
		case strings.Contains(joined, "bootout"), strings.Contains(joined, " stop "), strings.Contains(joined, "/End"), strings.Contains(joined, "disable --now"), strings.Contains(joined, "/Delete"), name == "taskkill":
			if !serviceRunning && strings.Contains(joined, "bootout") {
				return "not loaded", errors.New("exit 3")
			}
			serviceRunning = false
			if strings.Contains(joined, "disable --now") || strings.Contains(joined, "/Delete") {
				serviceInstalled = false
			}
			_ = os.Remove(filepath.Join(dataDir, "state", "collector.pid"))
			return "", nil
		case strings.Contains(joined, "print"):
			if serviceRunning {
				return "state = running\npid = 7777\n", nil
			}
			return "not loaded", errors.New("exit 113")
		case strings.Contains(joined, "MainPID"):
			if serviceRunning {
				return "7777\n", nil
			}
			return "0\n", nil
		case strings.Contains(joined, "is-enabled"):
			if serviceInstalled {
				return "enabled\n", nil
			}
			return "disabled\n", errors.New("exit 1")
		case strings.Contains(joined, "is-active"):
			if serviceRunning {
				return "active\n", nil
			}
			return "inactive\n", errors.New("exit 3")
		case name == "tasklist":
			if serviceRunning {
				return "\"agy-fairshare.exe\",\"7777\",\"Console\",\"1\",\"10,000 K\"\n", nil
			}
			return "", nil
		case strings.Contains(joined, "/Query"):
			if serviceRunning {
				return "Status: Running\n", nil
			}
			if serviceInstalled {
				return "Status: Ready\n", nil
			}
			return "ERROR: The system cannot find the file specified.", errors.New("exit 1")
		default:
			return "", nil
		}
	})

	var out, errOut bytes.Buffer

	// 1. install-plugin --config passes custom --config into generated hook script (and never writes config.json).
	if code := runCLI([]string{"install-plugin", "--plugin-dir", pluginDir, "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("install-plugin failed (%d): %s", code, errOut.String())
	}
	stPlugin := lifecycle.InspectPlugin(pluginDir, runtime.GOOS)
	if !stPlugin.Installed {
		t.Fatalf("expected plugin installed, got %+v", stPlugin)
	}
	hookScriptBytes, err := os.ReadFile(stPlugin.HookScriptPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(hookScriptBytes), "hook pre-invocation --config ") || !strings.Contains(string(hookScriptBytes), cfgPath) {
		t.Fatalf("expected custom --config %q in generated hook script:\n%s", cfgPath, string(hookScriptBytes))
	}

	// 2. trust --t3 & --cli (auto-selects single group), then --untrust
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"trust", "--t3", "china0001-20x", "--cli", "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("trust failed (%d): %s", code, errOut.String())
	}
	cfgLoaded, _ := config.LoadConfig(cfgPath)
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
		StateCachePath: filepath.Join(dataDir, "state", "quota-friends-pro.json"),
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
	if code := runCLI([]string{"service", "status", "--config", cfgPath}, &out, &errOut); code != 0 ||
		!strings.Contains(out.String(), "Background sync: Running (PID 7777)") ||
		!strings.Contains(out.String(), "Auto-start: Enabled") ||
		!strings.Contains(out.String(), "Log file:") {
		t.Fatalf("unexpected service status (%d): out=%s err=%s", code, out.String(), errOut.String())
	}
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"service", "status", "--json", "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("service status --json failed (%d): %s", code, errOut.String())
	}
	var svcStatus lifecycle.ServiceStatus
	if err := json.Unmarshal(out.Bytes(), &svcStatus); err != nil || !svcStatus.Running || svcStatus.PID != 7777 {
		t.Fatalf("unexpected service status --json (%v): %s", err, out.String())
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

	// 5. uninstall-plugin removes plugin cleanly
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"uninstall-plugin", "--plugin-dir", pluginDir, "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("uninstall-plugin failed (%d): %s", code, errOut.String())
	}
	if lifecycle.InspectPlugin(pluginDir, runtime.GOOS).Installed {
		t.Fatalf("expected plugin uninstalled")
	}

	// 6. uninstall --purge without --yes on non-TTY refuses cleanly
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"uninstall", "--purge", "--config", cfgPath}, &out, &errOut); code == 0 {
		t.Fatalf("expected uninstall --purge without --yes on non-TTY to fail")
	}

	// 6b. P0 safety guard: uninstall --purge --yes MUST refuse /config.json and $HOME/config.json without touching disk.
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"uninstall", "--purge", "--yes", "--config", "/config.json"}, &out, &errOut); code == 0 {
		t.Fatalf("expected uninstall --purge --yes --config /config.json to be refused")
	}
	homeCfg := filepath.Join(homeDir, "config.json")
	if err := os.WriteFile(homeCfg, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"uninstall", "--purge", "--yes", "--config", homeCfg}, &out, &errOut); code == 0 {
		t.Fatalf("expected uninstall --purge --yes --config $HOME/config.json to be refused")
	}
	if _, err := os.Stat(homeCfg); err != nil {
		t.Fatalf("$HOME/config.json MUST NOT be deleted when purge is refused: %v", err)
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
	t.Setenv("AGY_FAIRSHARE_LANG", "en")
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
		t.Setenv("USERPROFILE", homeDir)
		cfgPath := filepath.Join(homeDir, ".agy-fairshare", "config.json")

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
		t.Setenv("USERPROFILE", homeDir)
		cfgPath := filepath.Join(homeDir, ".agy-fairshare", "config.json")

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
	warnUnmatchedBindings(cfg, i18n.LangEN, &errOut)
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
	cfgPath := filepath.Join(dir, "config.json")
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

	// Verify clean 5-item ~/.agy-fairshare/ top-level directory layout!
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	allowedTop := map[string]bool{
		"config.json": true,
		"tokens.json": true,
		"state":       true,
		"spool":       true,
		"logs":        true,
	}
	for _, e := range entries {
		if !allowedTop[e.Name()] {
			t.Fatalf("unexpected top-level item %q in dataDir (expected only 5-item layout)", e.Name())
		}
	}
}

func TestCLI_HelpUsageOmitsRemovedEnrollFlags(t *testing.T) {
	t.Setenv("AGY_FAIRSHARE_LANG", "en")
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
	if !strings.Contains(usage, "--redact") || !strings.Contains(usage, "--verbose|-v") || !strings.Contains(usage, "--lang zh|en") {
		t.Fatalf("usage missing expected flags:\n%s", usage)
	}

	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"--lang", "zh", "--help"}, &out, &errOut); code != 0 {
		t.Fatalf("--lang zh --help exited %d: %s", code, errOut.String())
	}
	zhUsage := out.String()
	if !strings.Contains(zhUsage, "可用子命令：") || !strings.Contains(zhUsage, "install-plugin") || !strings.Contains(zhUsage, "service") {
		t.Fatalf("zh usage missing expected headings or commands:\n%s", zhUsage)
	}
}

func TestCLI_HookPreInvocation_NeverCompactsTurnAccounts(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "config.json")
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
			StateCachePath: filepath.Join(dir, "state", "quota-home-ultra.json"),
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

	// Pre-populate state/turn-accounts.jsonl above 2 MiB compaction threshold with old paths.
	turnPath := filepath.Join(dir, "state", "turn-accounts.jsonl")
	if err := os.MkdirAll(filepath.Dir(turnPath), 0o700); err != nil {
		t.Fatal(err)
	}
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

func TestCLI_BilingualOutputAndLangFlagPrecedence(t *testing.T) {
	t.Setenv("AGY_FAIRSHARE_LANG", "")
	t.Setenv("LC_ALL", "en_US.UTF-8")
	t.Setenv("LC_MESSAGES", "")
	t.Setenv("LANG", "en_US.UTF-8")

	fixedNow := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	prevNow := nowFunc
	nowFunc = func() time.Time { return fixedNow }
	t.Cleanup(func() { nowFunc = prevNow })

	homeDir := t.TempDir()
	t.Setenv("HOME", homeDir)
	t.Setenv("USERPROFILE", homeDir)
	dataDir := filepath.Join(homeDir, ".agy-fairshare")
	cfgPath := filepath.Join(dataDir, "config.json")
	statePath := filepath.Join(dataDir, "state", "quota-home-ultra.json")

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/health":
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "version": "2.1.0"})
		case r.URL.Path == "/v1/ingest" && r.Method == http.MethodPost:
			var batch model.IngestBatch
			_ = json.NewDecoder(r.Body).Decode(&batch)
			_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
				AcceptedCount:  len(batch.Events) - 1,
				DuplicateCount: 1,
				Rejected:       []model.IngestRejectedItem{},
				ServerTimeUTC:  "2026-12-09T12:00:00Z",
				BackfillID:     batch.BackfillID,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	withTestTLSClient(t, srv)

	appStoragePath := filepath.Join(homeDir, "app_storage.json")
	if err := os.WriteFile(appStoragePath, []byte(`{"agy.onboarding.lastLoginUsername":"alice@gmail.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	brainApp := filepath.Join(homeDir, "brain-app")
	logFile := filepath.Join(brainApp, "conv-bilingual", ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(logFile), 0o755); err != nil {
		t.Fatal(err)
	}
	eventTS := fixedNow.Add(-2 * time.Hour).Format("2006-01-02T15:04:05Z")
	eventTS2 := fixedNow.Add(-1 * time.Hour).Format("2006-01-02T15:04:05Z")
	if err := os.WriteFile(logFile, []byte(
		fmt.Sprintf(`{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":100,"output_tokens":50,"event_ts":%q}`+"\n"+
			`{"step_index":2,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":120,"output_tokens":60,"event_ts":%q}`+"\n", eventTS, eventTS2),
	), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            config.NormalizeOS(runtime.GOOS),
		Lang:          "zh", // Verify config.json "lang" field is respected by default.
		WatchRoots: []config.WatchRoot{
			{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brainApp, Enabled: true},
		},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         srv.URL,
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
	tokens := &config.TokenStore{Tokens: map[string]string{
		config.BindingKey(srv.URL, "home-ultra"): "agy_dev_supersecret_token",
	}}
	if err := config.SaveTokens(config.TokensPathForConfig(cfgPath), tokens); err != nil {
		t.Fatal(err)
	}

	// Seed rich state cache (2m ago sync, 3h 18m reset on 5h Gemini, WARN_80 on Gemini 5h, OVER_100 on 3P 5h, null fallback on 3P 7d).
	syncedAt := fixedNow.Add(-2 * time.Minute).Format("2006-01-02T15:04:05Z")
	validUntil := fixedNow.Add(3 * time.Minute).Format("2006-01-02T15:04:05Z")
	reset5h := fixedNow.Add(3*time.Hour + 18*time.Minute).Format("2006-01-02T15:04:05Z")
	stateJSON := fmt.Sprintf(`{
		"schema_version":"2.1.0",
		"group_id":"home-ultra",
		"group_name":"家庭尊享组",
		"state_version":12,
		"synced_at":%q,
		"valid_until":%q,
		"user_id":"alice",
		"status":"WARN_80",
		"advisory_markdown":"",
		"members_online":[],
		"pools":{
			"gemini":{
				"member_7d_exhausted":false,
				"w5h":{"idle":false,"cap_usd":600,"cap_source":"calibrated","official_remaining_pct":76.4,"logged_group_used_pct":23.6,"unexplained_pct":0,"tail_borrow_open":false,"shared_borrow_usd":0,"reset_at":%q,"observed_at":null,"user_api_usd":72,"user_quota_usd":144,"user_pool_pct":24,"user_fair_share_pct":50,"user_share_progress_pct":48.0,"user_remaining_quota_usd":156.0,"remaining_reason":"normal","status":"WARN_80"},
				"w7d":{"idle":true,"cap_usd":1200,"cap_source":"preset","official_remaining_pct":100,"logged_group_used_pct":0,"unexplained_pct":0,"tail_borrow_open":false,"shared_borrow_usd":0,"reset_at":null,"observed_at":null,"user_api_usd":0,"user_quota_usd":0,"user_pool_pct":0,"user_fair_share_pct":50,"user_share_progress_pct":0,"user_remaining_quota_usd":600,"remaining_reason":"normal","status":"OK"}
			},
			"3p":{
				"member_7d_exhausted":false,
				"w5h":{"idle":false,"cap_usd":20,"cap_source":"preset","official_remaining_pct":10,"logged_group_used_pct":90,"unexplained_pct":0,"tail_borrow_open":false,"shared_borrow_usd":0,"reset_at":%q,"observed_at":null,"user_api_usd":11,"user_quota_usd":11,"user_pool_pct":55,"user_fair_share_pct":50,"user_share_progress_pct":110,"user_remaining_quota_usd":0,"remaining_reason":"over","status":"OVER_100"},
				"w7d":{"idle":false,"cap_usd":40,"cap_source":"preset","official_remaining_pct":null,"logged_group_used_pct":0,"unexplained_pct":null,"tail_borrow_open":false,"shared_borrow_usd":0,"reset_at":null,"observed_at":null,"user_api_usd":0,"user_quota_usd":0,"user_pool_pct":0,"user_fair_share_pct":50,"user_share_progress_pct":null,"user_remaining_quota_usd":0,"remaining_reason":"unavailable","status":"OK"}
			}
		}
	}`, syncedAt, validUntil, reset5h, reset5h)
	if err := os.MkdirAll(filepath.Dir(statePath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(statePath, []byte(stateJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	var out, errOut bytes.Buffer

	// 1. Invalid --lang flag rejected both before and after subcommand.
	for _, badArgs := range [][]string{{"--lang", "fr", "status"}, {"status", "--lang", "invalid"}, {"--lang=jp", "doctor"}} {
		out.Reset()
		errOut.Reset()
		if code := runCLI(badArgs, &out, &errOut); code != 2 || !strings.Contains(errOut.String(), "--lang") {
			t.Fatalf("expected exit 2 with --lang usage error for %v, got code=%d stderr=%q", badArgs, code, errOut.String())
		}
	}

	// 2. status with config.json "lang":"zh" AND `--lang zh` before/after subcommand.
	for _, zhArgs := range [][]string{
		{"status", "--config", cfgPath},
		{"--lang", "zh", "status", "--config", cfgPath},
		{"status", "--lang", "zh", "--config", cfgPath},
	} {
		out.Reset()
		errOut.Reset()
		if code := runCLI(zhArgs, &out, &errOut); code != 0 {
			t.Fatalf("status zh (%v) failed: code=%d stderr=%s", zhArgs, code, errOut.String())
		}
		got := out.String()
		for _, want := range []string{
			"家庭组：家庭尊享组 · 成员：alice",
			"Gemini 模型池",
			"第三方模型池（Claude / GPT）",
			"  5 小时周期   个人已用 48.0%（约剩 ~$156） · 全池剩余 76.4% · 3小时 18分钟后重置 [接近上限]",
			"[已达上限]",
			"个人配额暂未就绪",
			"全池剩余未知（等待校准）",
			"上次同步：2 分钟前 · 美元为估算分摊参考，非 Google 官方账单",
		} {
			if !strings.Contains(got, want) {
				t.Fatalf("status zh (%v) missing %q in:\n%s", zhArgs, want, got)
			}
		}
	}

	// 3. status --lang en (overrides config.json "lang":"zh") + --verbose + --json.
	for _, enArgs := range [][]string{
		{"--lang", "en", "status", "--config", cfgPath, "--verbose"},
		{"status", "--lang", "en", "--config", cfgPath, "--verbose"},
	} {
		out.Reset()
		errOut.Reset()
		if code := runCLI(enArgs, &out, &errOut); code != 0 {
			t.Fatalf("status en (%v) failed: code=%d stderr=%s", enArgs, code, errOut.String())
		}
		got := out.String()
		for _, want := range []string{
			"Group: 家庭尊享组 · Member: alice",
			"Gemini Pool",
			"3P Pool (Claude / GPT)",
			"  5h Window    Personal used 48.0% (~$156 left) · Pool left 76.4% · Resets in 3h 18m [Near limit]",
			"[Limit reached]",
			"Personal quota unavailable",
			"Pool left unknown (awaiting anchor)",
			"Last synced: 2m ago · USD figures are fair-share estimates, not official Google billing",
			"[Technical Details]",
			"Group ID: home-ultra",
			"calibration=calibrated",
		} {
			if !strings.Contains(got, want) {
				t.Fatalf("status en (%v) missing %q in:\n%s", enArgs, want, got)
			}
		}
	}

	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"status", "--lang", "zh", "--json", "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("status --json failed: %s", errOut.String())
	}
	var parsedState model.LocalStateCache
	if err := json.Unmarshal(out.Bytes(), &parsedState); err != nil || parsedState.GroupID != "home-ultra" {
		t.Fatalf("status --json contract broken (%v): %s", err, out.String())
	}

	// 4. service status (stopped & running) in ZH and EN.
	running := false
	withMockServiceDeps(t, homeDir, func(_ context.Context, name string, args ...string) (string, error) {
		joined := name + " " + strings.Join(args, " ")
		switch {
		case strings.Contains(joined, "MainPID"):
			if running {
				return "48210\n", nil
			}
			return "0\n", nil
		case strings.Contains(joined, "is-enabled"):
			if running {
				return "enabled\n", nil
			}
			return "disabled\n", errors.New("exit 1")
		case name == "tasklist":
			if running {
				return "\"agy-fairshare.exe\",\"48210\",\"Console\",\"1\",\"12,000 K\"\n", nil
			}
			return "", nil
		case strings.Contains(joined, "print"), strings.Contains(joined, "is-active"), strings.Contains(joined, "/Query"):
			if running {
				if strings.Contains(joined, "print") {
					return "state = running\npid = 48210\n", nil
				}
				if strings.Contains(joined, "is-active") {
					return "active\n", nil
				}
				return "Status: Running\n", nil
			}
			return "not loaded", errors.New("exit 1")
		default:
			return "", nil
		}
	})

	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"service", "status", "--lang", "zh", "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("service status zh failed: %s", errOut.String())
	}
	if !strings.Contains(out.String(), "后台同步：未运行") || !strings.Contains(out.String(), "开机自启：未开启") || !strings.Contains(out.String(), "日志文件：") {
		t.Fatalf("unexpected stopped service status zh:\n%s", out.String())
	}

	running = true
	if err := os.WriteFile(filepath.Join(dataDir, "state", "collector.pid"), []byte("48210\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS == "darwin" {
		_ = os.MkdirAll(filepath.Join(homeDir, "Library", "LaunchAgents"), 0o755)
		_ = os.WriteFile(filepath.Join(homeDir, "Library", "LaunchAgents", "com.agy-fairshare.collector.plist"), []byte("<plist/>"), 0o600)
	} else if runtime.GOOS == "linux" {
		_ = os.MkdirAll(filepath.Join(homeDir, ".config", "systemd", "user"), 0o755)
		_ = os.WriteFile(filepath.Join(homeDir, ".config", "systemd", "user", "agy-fairshare.service"), []byte("[Unit]\n"), 0o600)
	}

	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"service", "status", "--lang", "en", "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("service status en failed: %s", errOut.String())
	}
	if !strings.Contains(out.String(), "Background sync: Running (PID 48210)") || !strings.Contains(out.String(), "Log file:") {
		t.Fatalf("unexpected running service status en:\n%s", out.String())
	}

	// 5. doctor in ZH and EN with --redact.
	for _, tc := range []struct {
		args []string
		want []string
	}{
		{
			args: []string{"doctor", "--lang", "zh", "--redact", "--verbose", "--config", cfgPath},
			want: []string{"配置与账号认证", "同步与本地队列", "后台服务", "插件与日志", "a***@gmail.com", "✓", "!"},
		},
		{
			args: []string{"doctor", "--lang", "en", "--redact", "--verbose", "--config", cfgPath},
			want: []string{"Config & Auth", "Sync & Spool", "Background Service", "Plugin & Logs", "a***@gmail.com", "✓", "!"},
		},
	} {
		out.Reset()
		errOut.Reset()
		if code := runCLI(tc.args, &out, &errOut); code != 0 {
			t.Fatalf("doctor (%v) failed (%d): out=%s err=%s", tc.args, code, out.String(), errOut.String())
		}
		got := out.String()
		if strings.Contains(got, "alice@gmail.com") || strings.Contains(got, "agy_dev_supersecret_token") || strings.Contains(got, homeDir) {
			t.Fatalf("doctor --redact leaked email, token, or homeDir (%s) in:\n%s", homeDir, got)
		}
		for _, w := range tc.want {
			if !strings.Contains(got, w) {
				t.Fatalf("doctor (%v) missing %q in:\n%s", tc.args, w, got)
			}
		}
	}

	// 6. backfill in ZH and EN (using --days 1).
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"backfill", "--lang", "zh", "--days", "1", "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("backfill zh failed (%d): %s", code, errOut.String())
	}
	if !strings.Contains(out.String(), "共扫描到 2 条记录：新补传 1 条，已存在跳过 1 条") ||
		!strings.Contains(out.String(), "撤销本次补传：agy-fairshare backfill --rollback ") {
		t.Fatalf("unexpected backfill zh output:\n%s", out.String())
	}

	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"backfill", "--lang", "en", "--days", "1", "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("backfill en failed (%d): %s", code, errOut.String())
	}
	if !strings.Contains(out.String(), "Scanned 2 events: 1 uploaded, 1 already existed (skipped)") ||
		!strings.Contains(out.String(), "Undo this backfill: agy-fairshare backfill --rollback ") {
		t.Fatalf("unexpected backfill en output:\n%s", out.String())
	}

	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"backfill", "--days", "1", "--dry-run", "--json", "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("backfill --json failed (%d): %s", code, errOut.String())
	}
	var bfRes syncer.BackfillResult
	if err := json.Unmarshal(out.Bytes(), &bfRes); err != nil || !bfRes.DryRun {
		t.Fatalf("unexpected backfill --json (%v): %s", err, out.String())
	}
}

func TestCLI_UninstallPurge_RejectsUnrelatedConfigAndHeldLock(t *testing.T) {
	t.Setenv("AGY_FAIRSHARE_LANG", "en")
	homeDir := t.TempDir()
	t.Setenv("HOME", homeDir)
	t.Setenv("USERPROFILE", homeDir)
	withMockServiceDeps(t, homeDir, func(_ context.Context, _ string, _ ...string) (string, error) {
		return "", nil
	})

	// 1. Unrelated temp directory containing config.json with {"unrelated": true} MUST be rejected and NOT deleted.
	unrelatedDir := filepath.Join(t.TempDir(), "my-app")
	if err := os.MkdirAll(unrelatedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	unrelatedCfg := filepath.Join(unrelatedDir, "config.json")
	importantFile := filepath.Join(unrelatedDir, "keep-me.txt")
	if err := os.WriteFile(unrelatedCfg, []byte(`{"unrelated": true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(importantFile, []byte("precious data"), 0o600); err != nil {
		t.Fatal(err)
	}

	var out, errOut bytes.Buffer
	if code := runCLI([]string{"uninstall", "--purge", "--yes", "--config", unrelatedCfg}, &out, &errOut); code == 0 {
		t.Fatalf("expected uninstall --purge on unrelated config.json to be rejected")
	}
	if _, err := os.Stat(importantFile); err != nil {
		t.Fatalf("unrelated directory contents MUST NOT be deleted: %v", err)
	}

	// 2. Valid collector dir with actively held daemon.lock MUST NOT be deleted.
	dataDir := filepath.Join(homeDir, ".agy-fairshare")
	cfgPath := filepath.Join(dataDir, "config.json")
	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            config.NormalizeOS(runtime.GOOS),
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         "https://hub.example.com",
			UserID:         "alice",
			DeviceID:       "alice-mac",
			EnrolledAt:     "2026-12-08T01:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state", "quota-home-ultra.json"),
		}},
	}
	if err := config.SaveConfig(cfgPath, cfg); err != nil {
		t.Fatal(err)
	}
	lock, err := fsutil.TryAcquireLock(fsutil.DataDirLockPath(dataDir))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = lock.Release() }()

	prevTimeout := uninstallLockWaitTimeout
	uninstallLockWaitTimeout = 100 * time.Millisecond
	t.Cleanup(func() { uninstallLockWaitTimeout = prevTimeout })

	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"uninstall", "--purge", "--yes", "--config", cfgPath}, &out, &errOut); code == 0 {
		t.Fatalf("expected uninstall --purge to fail when daemon.lock is held")
	}
	if _, err := os.Stat(cfgPath); err != nil {
		t.Fatalf("collector directory MUST NOT be deleted while daemon.lock is held: %v", err)
	}
}

func TestCLI_Hook_OAuthToTrustedCLITransition(t *testing.T) {
	homeDir := t.TempDir()
	t.Setenv("HOME", homeDir)
	t.Setenv("USERPROFILE", homeDir)
	dataDir := filepath.Join(homeDir, ".agy-fairshare")
	cfgPath := filepath.Join(dataDir, "config.json")
	cliTokenPath := filepath.Join(homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token")
	brainCLI := filepath.Join(homeDir, ".gemini", "antigravity-cli", "brain")
	txPath := filepath.Join(brainCLI, "conv-cli-switch", ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(txPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(cliTokenPath), 0o755); err != nil {
		t.Fatal(err)
	}

	groupA := config.GroupBinding{
		GroupID:        "group-a",
		HubURL:         "https://hub-a.example.com",
		UserID:         "alice",
		DeviceID:       "mac",
		EnrolledAt:     "2026-12-08T01:00:00Z",
		StateCachePath: filepath.Join(dataDir, "state", "quota-a.json"),
		AccountFilter: config.AccountFilter{
			Enabled:            true,
			FamilyEmails:       []string{"alice@gmail.com"},
			CLIOAuthTokenPaths: []string{cliTokenPath},
		},
	}
	groupB := config.GroupBinding{
		GroupID:        "group-b",
		HubURL:         "https://hub-b.example.com",
		UserID:         "bob",
		DeviceID:       "mac",
		EnrolledAt:     "2026-12-08T01:00:00Z",
		StateCachePath: filepath.Join(dataDir, "state", "quota-b.json"),
		AccountFilter: config.AccountFilter{
			Enabled:            true,
			TrustedClients:     []string{"antigravity-cli"},
			CLIOAuthTokenPaths: []string{cliTokenPath},
		},
	}
	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            config.NormalizeOS(runtime.GOOS),
		WatchRoots:    []config.WatchRoot{{SourceRootID: "agy_cli", ClientApp: "antigravity-cli", Path: brainCLI, Enabled: true}},
		Groups:        []config.GroupBinding{groupA, groupB},
	}
	if err := config.SaveConfig(cfgPath, cfg); err != nil {
		t.Fatal(err)
	}

	// Turn 1: readable OAuth account (Group A).
	if err := os.WriteFile(cliTokenPath, []byte(`{"id_token_email":"alice@gmail.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	line1 := `{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon","input_tokens":111,"output_tokens":11,"event_ts":"2026-12-08T08:00:00Z"}` + "\n"
	if err := os.WriteFile(txPath, []byte(""), 0o600); err != nil {
		t.Fatal(err)
	}

	hookPayload := fmt.Sprintf(`{"conversationId":"conv-cli-switch","transcriptPath":%q,"initialNumSteps":1,"hookEventName":"PreInvocation"}`, txPath)
	var out, errOut bytes.Buffer
	if code := RunWithStdin([]string{"hook", "pre-invocation", "--config", cfgPath}, strings.NewReader(hookPayload), &out, &errOut); code != 0 || strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("hook turn 1 failed: code=%d out=%q err=%q", code, out.String(), errOut.String())
	}
	if err := os.WriteFile(txPath, []byte(line1), 0o600); err != nil {
		t.Fatal(err)
	}

	// Turn 2: switch to tokenless trusted-CLI mode (Group B) by removing OAuth token file.
	if err := os.Remove(cliTokenPath); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	errOut.Reset()
	hookPayload2 := fmt.Sprintf(`{"conversationId":"conv-cli-switch","transcriptPath":%q,"initialNumSteps":2,"hookEventName":"PreInvocation"}`, txPath)
	if code := RunWithStdin([]string{"hook", "pre-invocation", "--config", cfgPath}, strings.NewReader(hookPayload2), &out, &errOut); code != 0 || strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("hook turn 2 failed: code=%d out=%q err=%q", code, out.String(), errOut.String())
	}
	line2 := `{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon","input_tokens":222,"output_tokens":22,"event_ts":"2026-12-08T08:05:00Z"}` + "\n"
	if err := os.WriteFile(txPath, []byte(line1+line2), 0o600); err != nil {
		t.Fatal(err)
	}

	// Run daemon ScanLogs -> Turn 1 MUST route to Group A and Turn 2 MUST route to Group B!
	tokens := &config.TokenStore{Tokens: map[string]string{
		config.BindingKey(groupA.HubURL, groupA.GroupID): "tok-a",
		config.BindingKey(groupB.HubURL, groupB.GroupID): "tok-b",
	}}
	scanStore, err := spool.NewScanStore(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	scanStore.MarkRootInitialized("agy_cli|"+filepath.Clean(brainCLI), time.Now().UTC())
	if err := scanStore.Save(); err != nil {
		t.Fatal(err)
	}
	d, err := syncer.NewDaemon(cfg, tokens, dataDir, syncer.WithLogger(log.New(io.Discard, "", 0)))
	if err != nil {
		t.Fatal(err)
	}
	if enq := d.ScanLogs(); enq != 2 {
		t.Fatalf("expected 2 events routed across OAuth -> trusted-CLI transition, got %d", enq)
	}
	sp := d.Spool()
	evsA, err := sp.Peek(config.BindingKey(groupA.HubURL, groupA.GroupID), 10, 0)
	if err != nil || len(evsA) != 1 || evsA[0].InputTokens != 111 {
		t.Fatalf("expected Turn 1 (111 tokens) in Group A spool, got %+v err=%v", evsA, err)
	}
	evsB, err := sp.Peek(config.BindingKey(groupB.HubURL, groupB.GroupID), 10, 0)
	if err != nil || len(evsB) != 1 || evsB[0].InputTokens != 222 {
		t.Fatalf("expected Turn 2 (222 tokens) in Group B spool (not Group A), got %+v err=%v", evsB, err)
	}
}

func TestCLI_LangParsing_FlagAwareHookFailOpenAndInvalidEnv(t *testing.T) {
	// 1. --config --lang=zh MUST NOT steal --lang=zh as a language flag!
	flagLang, rest, errMsg := extractLangFlag([]string{"status", "--config", "--lang=zh", "--json"})
	if errMsg != "" || flagLang != "" {
		t.Fatalf("expected --lang=zh after --config not to be stolen, got flagLang=%q errMsg=%q", flagLang, errMsg)
	}
	if strings.Join(rest, " ") != "status --config --lang=zh --json" {
		t.Fatalf("unexpected rest args: %v", rest)
	}

	// Arguments after "--" MUST NOT be parsed for --lang.
	flagLang, rest, errMsg = extractLangFlag([]string{"status", "--", "--lang=invalid"})
	if errMsg != "" || flagLang != "" || strings.Join(rest, " ") != "status -- --lang=invalid" {
		t.Fatalf("expected args after -- untouched, got flagLang=%q rest=%v err=%q", flagLang, rest, errMsg)
	}

	// 2. hook with invalid --lang MUST stay fail-open (exit 0, stdout "{}").
	var out, errOut bytes.Buffer
	code := RunWithStdin([]string{"hook", "pre-invocation", "--lang=bogus"}, strings.NewReader("{}"), &out, &errOut)
	if code != 0 || strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("expected hook with invalid --lang to exit 0 with {}, got code=%d out=%q err=%q", code, out.String(), errOut.String())
	}
	out.Reset()
	errOut.Reset()
	code = RunWithStdin([]string{"--lang=bogus", "hook", "pre-invocation"}, strings.NewReader("{}"), &out, &errOut)
	if code != 0 || strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("expected hook with leading invalid --lang to exit 0 with {}, got code=%d out=%q err=%q", code, out.String(), errOut.String())
	}

	// 3. Invalid AGY_FAIRSHARE_LANG MUST NOT mask config.json "lang": "zh".
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "config.json")
	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		Lang:          "zh",
	}
	if err := config.SaveConfig(cfgPath, cfg); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AGY_FAIRSHARE_LANG", "fr-FR")
	if got := resolveLang("", cfgPath); got != i18n.LangZH {
		t.Fatalf("expected invalid AGY_FAIRSHARE_LANG not to mask config.json lang=zh, got %q", got)
	}
}

func TestCLI_BackfillDaysBoundsLocalizedAndEnrollConfigHint(t *testing.T) {
	// 1. --days 106752 (duration overflow) MUST fail cleanly with exit 2.
	var out, errOut bytes.Buffer
	if code := runCLI([]string{"backfill", "--days", "106752", "--lang", "en"}, &out, &errOut); code != 2 {
		t.Fatalf("expected exit 2 for --days 106752 overflow, got %d (err=%s)", code, errOut.String())
	}
	if !strings.Contains(errOut.String(), "3650") {
		t.Fatalf("expected --days bound error mentioning 3650, got %q", errOut.String())
	}

	// 2. Localized skipped source reasons and since/all labels in ZH.
	homeDir := t.TempDir()
	t.Setenv("HOME", homeDir)
	t.Setenv("USERPROFILE", homeDir)
	dataDir := filepath.Join(homeDir, ".agy-fairshare")
	cfgPath := filepath.Join(dataDir, "config.json")
	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            config.NormalizeOS(runtime.GOOS),
		WatchRoots: []config.WatchRoot{{
			SourceRootID: "agy_cli",
			ClientApp:    "antigravity-cli",
			Path:         filepath.Join(homeDir, "missing-cli"),
			Enabled:      true,
		}},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         "https://hub.example.com",
			UserID:         "alice",
			DeviceID:       "mac",
			EnrolledAt:     "2026-12-08T01:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state", "quota.json"),
			AccountFilter:  config.AccountFilter{Enabled: true, FamilyEmails: []string{"alice@gmail.com"}},
		}},
	}
	if err := config.SaveConfig(cfgPath, cfg); err != nil {
		t.Fatal(err)
	}
	if err := config.SaveTokens(config.TokensPathForConfig(cfgPath), &config.TokenStore{Tokens: map[string]string{
		config.BindingKey("https://hub.example.com", "home-ultra"): "tok",
	}}); err != nil {
		t.Fatal(err)
	}
	bfStore, err := spool.NewBackfillStore(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	if err := bfStore.Record(spool.BackfillRecord{
		BackfillID:    "bf_20261208_abc12345",
		GroupID:       "home-ultra",
		HubURL:        "https://hub.example.com",
		Since:         "2026-12-01T00:00:00Z",
		AcceptedCount: 5,
		CreatedAt:     "2026-12-08T01:00:00Z",
	}); err != nil {
		t.Fatal(err)
	}

	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"backfill", "--list", "--lang", "zh", "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("backfill --list zh failed: %s", errOut.String())
	}
	if !strings.Contains(out.String(), "自 2026-12-01T00:00:00Z 起") || !strings.Contains(out.String(), "来源=全部") {
		t.Fatalf("expected localized since/all in backfill --list zh:\n%s", out.String())
	}

	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"backfill", "--days", "1", "--dry-run", "--lang", "zh", "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("backfill --dry-run zh failed: %s", errOut.String())
	}
	if !strings.Contains(out.String(), "自 ") || !strings.Contains(out.String(), "缺少 CLI 凭证") {
		t.Fatalf("expected localized since and skipped reason in backfill zh:\n%s", out.String())
	}

	// 3. enroll with non-default --config preserves --config in follow-up hints.
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/enroll" {
			_ = json.NewEncoder(w).Encode(model.EnrollResponse{
				GroupID:     "home-ultra",
				UserID:      "alice",
				DeviceID:    "mac",
				DeviceToken: "agy_dev_tok",
				EnrolledAt:  "2026-12-08T01:00:00Z",
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()
	withTestTLSClient(t, srv)

	customCfg := filepath.Join(t.TempDir(), "custom-cfg", "config.json")
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"enroll", "--hub", srv.URL, "--code", "CODE1234", "--non-interactive", "--lang", "en", "--config", customCfg}, &out, &errOut); code != 0 {
		t.Fatalf("enroll failed (%d): %s", code, errOut.String())
	}
	if !strings.Contains(out.String(), "install-plugin --config "+customCfg) ||
		!strings.Contains(out.String(), "service install --config "+customCfg) ||
		!strings.Contains(out.String(), "doctor --config "+customCfg) {
		t.Fatalf("expected non-default --config preserved in enroll next steps:\n%s", out.String())
	}
}

func TestCLI_BackfillProgress_JSONQuiet_NonTTYMilestones_AndTTYLifecycle(t *testing.T) {
	t.Setenv("AGY_FAIRSHARE_LANG", "en")
	var failIngest atomic.Bool

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/ingest" && r.Method == http.MethodPost {
			if failIngest.Load() {
				http.Error(w, "upstream error", http.StatusInternalServerError)
				return
			}
			var batch model.IngestBatch
			if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
				AcceptedCount: len(batch.Events),
				Rejected:      []model.IngestRejectedItem{},
				ServerTimeUTC: "2026-12-08T07:00:00Z",
				BackfillID:    batch.BackfillID,
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()
	withTestTLSClient(t, srv)

	dir := t.TempDir()
	brainApp := filepath.Join(dir, "brain-app")
	appStoragePath := filepath.Join(dir, "app_storage.json")
	if err := os.WriteFile(appStoragePath, []byte(`{"agy.onboarding.lastLoginUsername":"alice@gmail.com","agy.onboarding.lastLoginIsGcpTos":"false"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	recentLog := filepath.Join(brainApp, "conv-recent", ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(recentLog), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(recentLog, []byte(
		`{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":100,"output_tokens":50,"event_ts":"2026-12-08T03:00:00Z"}`+"\n"+
			`{"step_index":2,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":200,"output_tokens":50,"event_ts":"2026-12-08T04:00:00Z"}`+"\n",
	), 0o600); err != nil {
		t.Fatal(err)
	}

	oldLog := filepath.Join(brainApp, "conv-old", ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(oldLog), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(oldLog, []byte(`{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":50,"output_tokens":10,"event_ts":"2026-12-08T03:30:00Z"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	staleTime := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)
	if err := os.Chtimes(oldLog, staleTime, staleTime); err != nil {
		t.Fatal(err)
	}

	cfgPath := filepath.Join(dir, "config.json")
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
			StateCachePath: filepath.Join(dir, "state", "quota-home-ultra.json"),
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

	var out, errOut bytes.Buffer

	// 1. --json mode MUST keep stdout pure JSON and stderr completely quiet.
	code := runCLI([]string{
		"backfill",
		"--since", "2026-12-08T02:00:00Z",
		"--json",
		"--config", cfgPath,
	}, &out, &errOut)
	if code != 0 {
		t.Fatalf("backfill --json failed: code=%d stderr=%s", code, errOut.String())
	}
	if errOut.Len() != 0 {
		t.Fatalf("expected zero progress noise on stderr in --json mode, got:\n%s", errOut.String())
	}
	var jsonRes syncer.BackfillResult
	if err := json.Unmarshal(out.Bytes(), &jsonRes); err != nil {
		t.Fatalf("expected pure JSON on stdout, got decode error (%v):\n%s", err, out.String())
	}
	if g := jsonRes.Groups[config.BindingKey(srv.URL, "home-ultra")]; g == nil || g.AcceptedCount != 3 {
		t.Fatalf("unexpected --json backfill result: %+v (groups=%+v)", g, jsonRes.Groups)
	}

	// 2. Non-TTY non-JSON mode MUST emit concise stage milestones to stderr (no \r) and summary to stdout.
	out.Reset()
	errOut.Reset()
	code = runCLI([]string{
		"backfill",
		"--since", "2026-12-08T02:00:00Z",
		"--lang", "zh",
		"--config", cfgPath,
	}, &out, &errOut)
	if code != 0 {
		t.Fatalf("backfill non-tty zh failed: code=%d stderr=%s", code, errOut.String())
	}
	errStr := errOut.String()
	if strings.Contains(errStr, "\r") || strings.Contains(errStr, "\x1b[2K") {
		t.Fatalf("non-TTY stderr must not contain CR/ANSI escape spam, got:\n%q", errStr)
	}
	for _, want := range []string{
		"[1/3] 扫描日志源",
		"[2/3] 解析日志",
		"[3/3] 上传数据",
	} {
		if !strings.Contains(errStr, want) {
			t.Fatalf("expected milestone %q in non-TTY stderr, got:\n%s", want, errStr)
		}
	}
	if !strings.Contains(out.String(), "共扫描到 3 条记录：新补传 3 条") {
		t.Fatalf("expected summary on stdout, got:\n%s", out.String())
	}
	if strings.Contains(out.String(), "[1/3]") || strings.Contains(out.String(), "[2/3]") || strings.Contains(out.String(), "[3/3]") {
		t.Fatalf("progress lines must NEVER go to stdout, got:\n%s", out.String())
	}

	// 3. Simulated TTY stderr MUST render \r\x1b[2K updates and clear line cleanly on completion and on error.
	origIsTTY := isTerminalWriterFunc
	isTerminalWriterFunc = func(io.Writer) bool { return true }
	t.Cleanup(func() { isTerminalWriterFunc = origIsTTY })

	out.Reset()
	errOut.Reset()
	code = runCLI([]string{
		"backfill",
		"--since", "2026-12-08T02:00:00Z",
		"--lang", "en",
		"--config", cfgPath,
	}, &out, &errOut)
	if code != 0 {
		t.Fatalf("backfill tty en failed: code=%d stderr=%s", code, errOut.String())
	}
	ttyStr := errOut.String()
	if !strings.Contains(ttyStr, "\r\x1b[2K[1/3] Discovering log sources") ||
		!strings.Contains(ttyStr, "\r\x1b[2K[2/3] Parsing transcripts") ||
		!strings.Contains(ttyStr, "\r\x1b[2K[3/3] Uploading events") {
		t.Fatalf("expected TTY single-line ANSI progress updates on stderr, got:\n%q", ttyStr)
	}
	if !strings.HasSuffix(ttyStr, "\r\x1b[2K") {
		t.Fatalf("expected TTY stderr to clear active progress line on completion, got:\n%q", ttyStr)
	}

	// Error case in TTY mode MUST also clear the progress line before printing the error!
	failIngest.Store(true)
	out.Reset()
	errOut.Reset()
	code = runCLI([]string{
		"backfill",
		"--since", "2026-12-08T02:00:00Z",
		"--lang", "en",
		"--config", cfgPath,
	}, &out, &errOut)
	if code == 0 {
		t.Fatalf("expected non-zero exit code when Hub returns HTTP 500")
	}
	errTTY := errOut.String()
	if !strings.Contains(errTTY, "\r\x1b[2Kbackfill failed:") {
		t.Fatalf("expected TTY progress line cleared right before error message, got:\n%q", errTTY)
	}
}

func TestBackfillProgressRenderer_TTYThrottling(t *testing.T) {
	var buf bytes.Buffer
	now := time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC)
	r := newBackfillProgressRenderer(&buf, i18n.LangEN, false, true)
	r.now = func() time.Time { return now }

	// First parse event -> emitted immediately (stage change).
	r.OnProgress(syncer.BackfillProgress{Stage: syncer.BackfillStageParse, FilesDone: 0, FilesTotal: 10})
	// Within 80ms -> throttled (not emitted).
	now = now.Add(30 * time.Millisecond)
	r.OnProgress(syncer.BackfillProgress{Stage: syncer.BackfillStageParse, FilesDone: 1, FilesTotal: 10})
	// Still within 80ms -> throttled.
	now = now.Add(30 * time.Millisecond)
	r.OnProgress(syncer.BackfillProgress{Stage: syncer.BackfillStageParse, FilesDone: 2, FilesTotal: 10})
	// Past 80ms -> emitted.
	now = now.Add(30 * time.Millisecond)
	r.OnProgress(syncer.BackfillProgress{Stage: syncer.BackfillStageParse, FilesDone: 3, FilesTotal: 10})
	// Within 80ms, but final file -> emitted immediately!
	now = now.Add(10 * time.Millisecond)
	r.OnProgress(syncer.BackfillProgress{Stage: syncer.BackfillStageParse, FilesDone: 10, FilesTotal: 10})
	r.Finish()

	got := buf.String()
	if strings.Contains(got, "(1/10 files)") || strings.Contains(got, "(2/10 files)") {
		t.Fatalf("expected intermediate updates within 80ms to be throttled, got:\n%q", got)
	}
	for _, want := range []string{"(0/10 files)", "(3/10 files)", "(10/10 files)"} {
		if !strings.Contains(got, want) {
			t.Fatalf("expected %q in throttled TTY output, got:\n%q", want, got)
		}
	}
	if !strings.HasSuffix(got, "\r\x1b[2K") {
		t.Fatalf("expected Finish() to clear active TTY line, got:\n%q", got)
	}
}

func TestCLI_ProxySubcommandAndEnrollProxy(t *testing.T) {
	t.Setenv("AGY_FAIRSHARE_LANG", "en")
	for _, k := range []string{"HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"} {
		t.Setenv(k, "")
	}

	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "config.json")

	// 1. `proxy` before config exists -> auto mode, 0 hubs
	var out, errOut bytes.Buffer
	if code := runCLI([]string{"proxy", "--config", cfgPath, "--json"}, &out, &errOut); code != 0 {
		t.Fatalf("proxy --json exited %d: %s", code, errOut.String())
	}
	var st struct {
		Mode     string `json:"mode"`
		ProxyURL string `json:"proxy_url"`
		Hubs     []struct {
			HubURL   string `json:"hub_url"`
			Source   string `json:"source"`
			ProxyURL string `json:"proxy_url"`
		} `json:"hubs"`
	}
	if err := json.Unmarshal(out.Bytes(), &st); err != nil {
		t.Fatalf("unmarshal proxy --json: %v\n%s", err, out.String())
	}
	if st.Mode != "auto" || st.ProxyURL != "" || len(st.Hubs) != 0 {
		t.Fatalf("unexpected initial proxy status: %+v", st)
	}

	// 2. Invalid `proxy set` rejections (bad scheme, missing host, missing value)
	for _, badArgs := range [][]string{
		{"proxy", "set", "ftp://127.0.0.1:21", "--config", cfgPath},
		{"proxy", "set", ":7890", "--config", cfgPath},
		{"proxy", "set", "--config", cfgPath},
	} {
		out.Reset()
		errOut.Reset()
		if code := runCLI(badArgs, &out, &errOut); code != 2 {
			t.Fatalf("expected exit 2 for %v, got %d (stdout=%q stderr=%q)", badArgs, code, out.String(), errOut.String())
		}
	}

	// 3. `proxy set` with credentials strips userinfo in display and persists normalized URL with 0600 perms.
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"proxy", "set", "http://alice:supersecret@127.0.0.1:7890", "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("proxy set exited %d: %s", code, errOut.String())
	}
	if strings.Contains(out.String(), "alice") || strings.Contains(out.String(), "supersecret") {
		t.Fatalf("proxy set leaked userinfo in stdout: %q", out.String())
	}
	if !strings.Contains(out.String(), "http://127.0.0.1:7890") || !strings.Contains(out.String(), "service restart") {
		t.Fatalf("expected redacted proxy URL and restart hint in stdout, got: %q", out.String())
	}
	cfg, err := config.LoadConfig(cfgPath)
	if err != nil {
		t.Fatalf("LoadConfig failed: %v", err)
	}
	if cfg.ProxyURL != "http://alice:supersecret@127.0.0.1:7890" {
		t.Fatalf("unexpected persisted ProxyURL: %q", cfg.ProxyURL)
	}
	if runtime.GOOS != "windows" {
		info, statErr := os.Stat(cfgPath)
		if statErr != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("expected 0600 permissions on config.json, got %v (err=%v)", info.Mode().Perm(), statErr)
		}
	}

	// 4. `proxy status --json` redacts userinfo and reports explicit mode.
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"proxy", "status", "--config", cfgPath, "--json"}, &out, &errOut); code != 0 {
		t.Fatalf("proxy status --json exited %d: %s", code, errOut.String())
	}
	if strings.Contains(out.String(), "alice") || strings.Contains(out.String(), "supersecret") {
		t.Fatalf("proxy status --json leaked userinfo: %s", out.String())
	}
	st = struct {
		Mode     string `json:"mode"`
		ProxyURL string `json:"proxy_url"`
		Hubs     []struct {
			HubURL   string `json:"hub_url"`
			Source   string `json:"source"`
			ProxyURL string `json:"proxy_url"`
		} `json:"hubs"`
	}{}
	if err := json.Unmarshal(out.Bytes(), &st); err != nil {
		t.Fatalf("unmarshal proxy status --json: %v", err)
	}
	if st.Mode != "explicit" || st.ProxyURL != "http://127.0.0.1:7890" {
		t.Fatalf("unexpected explicit proxy status: %+v", st)
	}

	// 5. `proxy set direct` and `proxy clear`
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"proxy", "set", "DIRECT", "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("proxy set direct exited %d: %s", code, errOut.String())
	}
	cfg, _ = config.LoadConfig(cfgPath)
	if cfg.ProxyURL != "direct" {
		t.Fatalf("expected normalized 'direct', got %q", cfg.ProxyURL)
	}

	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"proxy", "clear", "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("proxy clear exited %d: %s", code, errOut.String())
	}
	if !strings.Contains(out.String(), "auto mode") {
		t.Fatalf("expected auto mode confirmation, got %q", out.String())
	}
	cfg, _ = config.LoadConfig(cfgPath)
	if cfg.ProxyURL != "" {
		t.Fatalf("expected cleared ProxyURL, got %q", cfg.ProxyURL)
	}

	// 6. `enroll --proxy` invalid value fails fast with exit 2.
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{
		"enroll",
		"--hub", "https://hub.example.com",
		"--code", "enroll-code-123",
		"--proxy", "ftp://bad:21",
		"--config", cfgPath,
	}, &out, &errOut); code != 2 {
		t.Fatalf("expected exit 2 for invalid enroll --proxy, got %d (stderr=%q)", code, errOut.String())
	}

	// 7. `enroll --proxy` applies proxy to client immediately and persists proxy_url;
	// subsequent re-enroll without --proxy preserves existing proxy_url and still uses it on client.
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/enroll" {
			http.NotFound(w, r)
			return
		}
		_ = json.NewEncoder(w).Encode(model.EnrollResponse{
			GroupID:     "home-ultra",
			UserID:      "alice",
			DeviceID:    "alice-mac",
			DeviceToken: "tok-secret-proxy",
			EnrolledAt:  "2026-12-08T04:00:00Z",
		})
	}))
	defer srv.Close()

	baseTransport := srv.Client().Transport
	var observedProxies []string
	prevFactory := newClientFunc
	t.Cleanup(func() { newClientFunc = prevFactory })
	newClientFunc = func() *syncer.Client {
		c := syncer.NewClient(Version)
		c.HTTPClient = &http.Client{
			Transport: roundTripperFunc(func(req *http.Request) (*http.Response, error) {
				observedProxies = append(observedProxies, c.ConfigProxy())
				return baseTransport.RoundTrip(req)
			}),
		}
		return c
	}

	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{
		"enroll",
		"--hub", srv.URL,
		"--code", "code-1",
		"--proxy", "socks5://127.0.0.1:7891",
		"--non-interactive",
		"--config", cfgPath,
	}, &out, &errOut); code != 0 {
		t.Fatalf("enroll --proxy exited %d: %s", code, errOut.String())
	}
	cfg, _ = config.LoadConfig(cfgPath)
	if cfg.ProxyURL != "socks5://127.0.0.1:7891" {
		t.Fatalf("expected enroll --proxy to persist socks5://127.0.0.1:7891, got %q", cfg.ProxyURL)
	}
	if len(observedProxies) != 1 || observedProxies[0] != "socks5://127.0.0.1:7891" {
		t.Fatalf("expected enroll request client to use socks5://127.0.0.1:7891, got %v", observedProxies)
	}

	// Re-enroll WITHOUT --proxy must preserve cfg.ProxyURL and still configure client with it.
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{
		"enroll",
		"--hub", srv.URL,
		"--code", "code-2",
		"--non-interactive",
		"--config", cfgPath,
	}, &out, &errOut); code != 0 {
		t.Fatalf("re-enroll without --proxy exited %d: %s", code, errOut.String())
	}
	cfg, _ = config.LoadConfig(cfgPath)
	if cfg.ProxyURL != "socks5://127.0.0.1:7891" {
		t.Fatalf("expected re-enroll without --proxy to preserve ProxyURL, got %q", cfg.ProxyURL)
	}
	if len(observedProxies) != 2 || observedProxies[1] != "socks5://127.0.0.1:7891" {
		t.Fatalf("expected re-enroll request client to inherit socks5://127.0.0.1:7891, got %v", observedProxies)
	}

	// 8. `proxy` status with enrolled Hub reports per-Hub source=config and supports --lang zh.
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"proxy", "--config", cfgPath, "--json"}, &out, &errOut); code != 0 {
		t.Fatalf("proxy --json with group exited %d: %s", code, errOut.String())
	}
	st = struct {
		Mode     string `json:"mode"`
		ProxyURL string `json:"proxy_url"`
		Hubs     []struct {
			HubURL   string `json:"hub_url"`
			Source   string `json:"source"`
			ProxyURL string `json:"proxy_url"`
		} `json:"hubs"`
	}{}
	if err := json.Unmarshal(out.Bytes(), &st); err != nil {
		t.Fatalf("unmarshal proxy --json with group: %v", err)
	}
	if len(st.Hubs) != 1 || st.Hubs[0].Source != "direct" {
		// srv.URL is loopback 127.0.0.1, so ResolveProxyForURLWithConfig must always report source="direct"!
		t.Fatalf("expected loopback Hub to stay direct, got %+v", st.Hubs)
	}

	// Verify non-loopback Hub in config reports source=config and works in zh.
	cfg.Groups[0].HubURL = "https://hub.example.com"
	if err := config.SaveConfig(cfgPath, cfg); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	errOut.Reset()
	if code := runCLI([]string{"--lang", "zh", "proxy", "--config", cfgPath}, &out, &errOut); code != 0 {
		t.Fatalf("zh proxy exited %d: %s", code, errOut.String())
	}
	if !strings.Contains(out.String(), "当前代理模式：socks5://127.0.0.1:7891") ||
		!strings.Contains(out.String(), "https://hub.example.com -> socks5://127.0.0.1:7891（来源：config）") {
		t.Fatalf("unexpected zh proxy output:\n%s", out.String())
	}
}

type roundTripperFunc func(*http.Request) (*http.Response, error)

func (f roundTripperFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}
