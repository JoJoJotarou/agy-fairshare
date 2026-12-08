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
