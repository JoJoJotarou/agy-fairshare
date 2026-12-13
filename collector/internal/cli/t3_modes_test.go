package cli

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/i18n"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/identity"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/lifecycle"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/parser"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/syncer"
)

func makeTestIDToken(email string) string {
	header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"none"}`))
	payloadJSON, _ := json.Marshal(map[string]any{"email": email})
	payload := base64.RawURLEncoding.EncodeToString(payloadJSON)
	return header + "." + payload + ".sig"
}

func seedT3InstanceDir(t *testing.T, baseDir, instID, email string) (brainDir string) {
	t.Helper()
	ud := filepath.Join(baseDir, "userdata")
	cd := filepath.Join(baseDir, "caches")
	if err := os.MkdirAll(ud, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(cd, 0o700); err != nil {
		t.Fatal(err)
	}
	settings := map[string]any{
		"providerInstances": map[string]any{
			instID: map[string]any{
				"driver":      "antigravity",
				"displayName": "Custom " + instID,
				"enabled":     true,
			},
		},
	}
	rawSettings, _ := json.Marshal(settings)
	if err := os.WriteFile(filepath.Join(ud, "settings.json"), rawSettings, 0o600); err != nil {
		t.Fatal(err)
	}

	sum := sha256.Sum256([]byte(instID))
	acpDir := filepath.Join(ud, "providers", "antigravity", hex.EncodeToString(sum[:]), "antigravity-acp")
	brainDir = filepath.Join(acpDir, "brain")
	if err := os.MkdirAll(brainDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if email != "" {
		tokObj := map[string]any{"id_token": makeTestIDToken(email)}
		rawTok, _ := json.Marshal(tokObj)
		if err := os.WriteFile(filepath.Join(acpDir, "antigravity-oauth-token"), rawTok, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return brainDir
}

func TestT3MultiHomeResolveAndHookNoMisclassification(t *testing.T) {
	tmp := t.TempDir()
	primaryBase := filepath.Join(tmp, ".t3")
	customBase := filepath.Join(tmp, "custom-t3-work")
	unconfiguredBase := filepath.Join(tmp, "unconfigured-t3")

	_ = seedT3InstanceDir(t, primaryBase, "antigravity", "alice@gmail.com")
	customBrain := seedT3InstanceDir(t, customBase, "antigravity", "work-family@gmail.com")
	unconfBrain := seedT3InstanceDir(t, unconfiguredBase, "work-inst", "other@gmail.com")

	cfg := config.DefaultConfig(tmp, "darwin")
	cfg.T3AutoDiscovery.UserdataDir = filepath.Join(primaryBase, "userdata")
	cfg.T3AutoDiscovery.CachesDir = filepath.Join(primaryBase, "caches")
	if !cfg.T3AutoDiscovery.AddExtraHome(customBase) {
		t.Fatal("expected AddExtraHome to add customBase")
	}
	if cfg.T3AutoDiscovery.AddExtraHome(customBase) {
		t.Fatal("expected duplicate AddExtraHome to return false")
	}

	homes := cfg.T3AutoDiscovery.ResolveHomes("")
	if len(homes) != 2 {
		t.Fatalf("expected 2 T3 homes, got %d", len(homes))
	}
	if homes[0].RootPrefix != "t3:" {
		t.Fatalf("primary home must keep legacy prefix 't3:', got %q", homes[0].RootPrefix)
	}
	if homes[1].RootPrefix == "t3:" || !strings.HasPrefix(homes[1].RootPrefix, "t3:") {
		t.Fatalf("extra home must have collision-free 't3:<hash>:' prefix, got %q", homes[1].RootPrefix)
	}

	resolver := identity.NewResolver()

	// Configured custom T3CODE_HOME transcript must resolve as t3-code with its own OAuth email,
	// NEVER falling through to "/antigravity/" -> antigravity-app!
	customTx := filepath.Join(customBrain, "conv-1", ".system_generated", "logs", "transcript.jsonl")
	app, hint, isT3, _ := resolveHookIdentity(resolver, &cfg, customTx)
	if app != "t3-code" || !isT3 {
		t.Fatalf("custom T3 home misclassified: app=%q isT3=%v", app, isT3)
	}
	if hint.AccountEmail != "work-family@gmail.com" {
		t.Fatalf("expected custom T3 email work-family@gmail.com, got %q", hint.AccountEmail)
	}

	// Even an UNCONFIGURED custom T3CODE_HOME path must hit the structural fallback and stay isT3=true
	unconfTx := filepath.Join(unconfBrain, "conv-2", ".system_generated", "logs", "transcript.jsonl")
	app2, _, isT3_2, _ := resolveHookIdentity(resolver, &cfg, unconfTx)
	if app2 != "t3-code" || !isT3_2 {
		t.Fatalf("unconfigured custom T3 path misclassified: app=%q isT3=%v", app2, isT3_2)
	}

	// Running full cmdHookPreInvocation with unconfigured custom T3 path must NOT create turn-accounts.jsonl
	dataDir := filepath.Join(tmp, "data")
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(dataDir, "config.json")
	if err := config.SaveConfig(cfgPath, &cfg); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	stdin := bytes.NewBufferString(`{"conversationId":"c1","transcriptPath":` + mustJSON(unconfTx) + `,"initialNumSteps":1}`)
	if code := cmdHookPreInvocation([]string{"--config", cfgPath}, stdin, &out); code != 0 {
		t.Fatalf("hook returned %d", code)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "state", "turn-accounts.jsonl")); !os.IsNotExist(err) {
		t.Fatalf("custom T3 path must not write bogus turn-accounts.jsonl marker")
	}
}

func TestInspectT3DeploymentModeAndDoctorDiagnostics(t *testing.T) {
	tmp := t.TempDir()
	t3Base := filepath.Join(tmp, ".t3")
	ud := filepath.Join(t3Base, "userdata")
	if err := os.MkdirAll(ud, 0o700); err != nil {
		t.Fatal(err)
	}
	// Seed WSL backend + remote-only client + linked environments
	if err := os.WriteFile(
		filepath.Join(ud, "desktop-settings.json"),
		[]byte(`{"wslBackendEnabled":true,"wslOnly":true,"wslDistro":"Ubuntu","localEnvironmentEnabled":false}`),
		0o600,
	); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(
		filepath.Join(ud, "settings.json"),
		[]byte(`{"linkedEnvironmentsEnabled":true,"providerInstances":{}}`),
		0o600,
	); err != nil {
		t.Fatal(err)
	}

	mode := parser.InspectT3DeploymentMode(ud)
	if !mode.WSLBackendEnabled || !mode.WSLOnly || mode.WSLDistro != "Ubuntu" {
		t.Fatalf("unexpected WSL mode parse: %+v", mode)
	}
	if !mode.LocalEnvironmentFalse || !mode.LinkedEnvironmentsOn {
		t.Fatalf("unexpected remote/linked mode parse: %+v", mode)
	}

	// Verify legacy wslMode: "wsl" fallback also works
	legacyUD := filepath.Join(tmp, "legacy-t3", "userdata")
	if err := os.MkdirAll(legacyUD, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacyUD, "desktop-settings.json"), []byte(`{"wslMode":"wsl"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if !parser.InspectT3DeploymentMode(legacyUD).WSLBackendEnabled {
		t.Fatalf("expected legacy wslMode='wsl' to set WSLBackendEnabled=true")
	}

	// Run Doctor and confirm client_t3 emits warn + actionable WSL & remote-client hints
	cfg := config.DefaultConfig(tmp, "windows")
	cfg.T3AutoDiscovery.UserdataDir = ud
	cfg.T3AutoDiscovery.CachesDir = filepath.Join(t3Base, "caches")
	dataDir := filepath.Join(tmp, ".agy-fairshare")
	cfgPath := filepath.Join(dataDir, "config.json")
	if err := config.SaveConfig(cfgPath, &cfg); err != nil {
		t.Fatal(err)
	}

	report := lifecycle.RunDoctor(context.Background(), lifecycle.DoctorOptions{
		ConfigPath: cfgPath,
		DataDir:    dataDir,
		HomeDir:    tmp,
		GOOS:       "windows",
		PluginDir:  filepath.Join(tmp, "plugin"),
		Lang:       i18n.LangEN,
	})
	var t3Check *lifecycle.DoctorCheck
	for i := range report.Checks {
		if report.Checks[i].Name == "client_t3" {
			t3Check = &report.Checks[i]
			break
		}
	}
	if t3Check == nil {
		t.Fatal("missing client_t3 check in doctor report")
	}
	if t3Check.Status != "warn" {
		t.Fatalf("expected client_t3 status=warn for WSL+remote client, got %q", t3Check.Status)
	}
	if !strings.Contains(t3Check.Detail, "Ubuntu") || !strings.Contains(t3Check.FixHint, "WSL") {
		t.Fatalf("expected WSL distro hint in client_t3 check, got detail=%q fix=%q", t3Check.Detail, t3Check.FixHint)
	}
	if !strings.Contains(t3Check.FixHint, "remote T3 Server") {
		t.Fatalf("expected remote server hint in client_t3 check, got fix=%q", t3Check.FixHint)
	}
}

func TestT3MultiHomeDaemonScanAndEnvDiscovery(t *testing.T) {
	tmp := t.TempDir()
	primaryBase := filepath.Join(tmp, ".t3")
	extraBase := filepath.Join(tmp, "work-t3")
	envBase := filepath.Join(tmp, "env-t3")

	_ = seedT3InstanceDir(t, primaryBase, "antigravity", "alice@gmail.com")
	extraBrain := seedT3InstanceDir(t, extraBase, "antigravity", "alice@gmail.com")
	_ = seedT3InstanceDir(t, envBase, "work-env", "alice@gmail.com")

	t.Setenv("T3CODE_HOME", envBase)

	cfg := config.DefaultConfig(tmp, "darwin")
	cfg.WatchRoots = nil
	cfg.T3AutoDiscovery.UserdataDir = filepath.Join(primaryBase, "userdata")
	cfg.T3AutoDiscovery.CachesDir = filepath.Join(primaryBase, "caches")
	cfg.T3AutoDiscovery.AddExtraHome(extraBase)
	cfg.Groups = []config.GroupBinding{
		{
			GroupID:  "grp-t3",
			HubURL:   "https://hub.example.com",
			UserID:   "alice",
			DeviceID: "mac-1",
			AccountFilter: config.AccountFilter{
				Enabled:      true,
				FamilyEmails: []string{"alice@gmail.com"},
			},
		},
	}
	if got := len(cfg.T3AutoDiscovery.ResolveHomes(os.Getenv("T3CODE_HOME"))); got != 3 {
		t.Fatalf("expected 3 T3 homes (primary + env + extra), got %d", got)
	}

	tokens := &config.TokenStore{Tokens: map[string]string{config.BindingKey("https://hub.example.com", "grp-t3"): "tok_1234567890"}}
	dataDir := filepath.Join(tmp, "data")
	d, err := syncer.NewDaemon(&cfg, tokens, dataDir)
	if err != nil {
		t.Fatalf("NewDaemon failed: %v", err)
	}
	// First scan baselines roots at EOF
	_ = d.ScanLogs()

	// Append a finalized MODEL usage line inside the extra T3 home
	txDir := filepath.Join(extraBrain, "conv-extra", ".system_generated", "logs")
	if err := os.MkdirAll(txDir, 0o700); err != nil {
		t.Fatal(err)
	}
	txLine := `{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","created_at":"2026-12-12T10:00:00Z","model":"gemini-4-neon-high","input_tokens":1000,"cache_read_tokens":500,"output_tokens":200}` + "\n"
	if err := os.WriteFile(filepath.Join(txDir, "transcript.jsonl"), []byte(txLine), 0o600); err != nil {
		t.Fatal(err)
	}

	if enqueued := d.ScanLogs(); enqueued != 1 {
		t.Fatalf("expected 1 enqueued event from extra T3 home, got %d", enqueued)
	}
}

func mustJSON(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}
