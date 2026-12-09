package identity

import (
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/parser"
)

func TestResolver_MtimeSizeCachingAcrossAllFourFiles(t *testing.T) {
	dir := t.TempDir()
	r := NewResolver()

	var appReads, vscdbReads, oauthReads, t3Reads atomic.Int32
	r.readAppStorageFn = func(p string) (parser.LocalAccountHint, error) {
		appReads.Add(1)
		return parser.ReadAppStorageHint(p)
	}
	r.readIDEVSCDBFn = func(p string) (parser.LocalAccountHint, error) {
		vscdbReads.Add(1)
		return parser.ReadIDEVSCDBHint(p)
	}
	r.readOAuthTokenFn = func(p string) (parser.LocalAccountHint, error) {
		oauthReads.Add(1)
		return parser.ReadOAuthTokenHint(p)
	}
	r.discoverT3Fn = func(ud, cd string, skip bool) ([]parser.T3Instance, error) {
		t3Reads.Add(1)
		return parser.DiscoverT3Instances(ud, cd, skip)
	}

	// 1. app_storage.json: cached on unchanged (mtime, size), invalidated on change.
	appPath := filepath.Join(dir, "app_storage.json")
	if err := os.WriteFile(appPath, []byte(`{"lastLoginEmail":"alice@gmail.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 5; i++ {
		h, err := r.ReadAppStorageHint(appPath)
		if err != nil || h.Email != "alice@gmail.com" {
			t.Fatalf("app read %d failed: h=%+v err=%v", i, h, err)
		}
	}
	if appReads.Load() != 1 {
		t.Fatalf("expected 1 disk read for unchanged app_storage.json, got %d", appReads.Load())
	}
	if err := os.WriteFile(appPath, []byte(`{"lastLoginEmail":"bob-new@gmail.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	h, err := r.ReadAppStorageHint(appPath)
	if err != nil || h.Email != "bob-new@gmail.com" || appReads.Load() != 2 {
		t.Fatalf("expected cache invalidation on app_storage change: h=%+v err=%v reads=%d", h, err, appReads.Load())
	}

	// 2. state.vscdb + sibling -wal: cached when both unchanged, invalidated when -wal appears/changes!
	vscdbPath := filepath.Join(dir, "state.vscdb")
	if err := os.WriteFile(vscdbPath, []byte(`{"antigravityAuthStatus":"{\"email\":\"ide1@gmail.com\"}"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 5; i++ {
		h, err := r.ReadIDEVSCDBHint(vscdbPath)
		if err != nil || h.Email != "ide1@gmail.com" {
			t.Fatalf("vscdb read %d failed: h=%+v err=%v", i, h, err)
		}
	}
	if vscdbReads.Load() != 1 {
		t.Fatalf("expected 1 read for unchanged state.vscdb, got %d", vscdbReads.Load())
	}
	// Creating/updating state.vscdb-wal MUST invalidate the vscdb cache even if main state.vscdb didn't change!
	if err := os.WriteFile(vscdbPath+"-wal", []byte("wal-bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := r.ReadIDEVSCDBHint(vscdbPath); err != nil {
		t.Fatal(err)
	}
	if vscdbReads.Load() != 2 {
		t.Fatalf("expected -wal creation to invalidate vscdb cache, got reads=%d", vscdbReads.Load())
	}
	// Repeating without changes hits cache again.
	if _, err := r.ReadIDEVSCDBHint(vscdbPath); err != nil {
		t.Fatal(err)
	}
	if vscdbReads.Load() != 2 {
		t.Fatalf("expected cache hit after -wal stabilized, got reads=%d", vscdbReads.Load())
	}

	// 3. OAuth token file caching.
	oauthPath := filepath.Join(dir, "antigravity-oauth-token")
	if err := os.WriteFile(oauthPath, []byte(`{"id_token_email":"cli@gmail.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 4; i++ {
		h, err := r.ReadOAuthTokenHint(oauthPath)
		if err != nil || h.Email != "cli@gmail.com" {
			t.Fatalf("oauth read %d failed: h=%+v err=%v", i, h, err)
		}
	}
	if oauthReads.Load() != 1 {
		t.Fatalf("expected 1 read for unchanged oauth token, got %d", oauthReads.Load())
	}

	// 4. T3 settings.json discovery caching.
	ud := filepath.Join(dir, "userdata")
	cd := filepath.Join(dir, "caches")
	if err := os.MkdirAll(ud, 0o755); err != nil {
		t.Fatal(err)
	}
	settingsPath := filepath.Join(ud, "settings.json")
	if err := os.WriteFile(settingsPath, []byte(`{"providerInstances":{"inst1":{"driver":"antigravity","enabled":true}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 4; i++ {
		insts, err := r.DiscoverT3Instances(ud, cd, true)
		if err != nil || len(insts) != 1 || insts[0].InstanceID != "inst1" {
			t.Fatalf("discover %d failed: insts=%+v err=%v", i, insts, err)
		}
	}
	if t3Reads.Load() != 1 {
		t.Fatalf("expected 1 settings.json parse across 4 unchanged calls, got %d", t3Reads.Load())
	}
	// Touch mtime + change settings -> invalidates cache.
	if err := os.WriteFile(settingsPath, []byte(`{"providerInstances":{"inst1":{"driver":"antigravity","enabled":true},"inst2":{"driver":"antigravity","enabled":true}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(2 * time.Second)
	_ = os.Chtimes(settingsPath, future, future)
	insts, err := r.DiscoverT3Instances(ud, cd, true)
	if err != nil || len(insts) != 2 || t3Reads.Load() != 2 {
		t.Fatalf("expected cache invalidation on settings.json update, insts=%+v err=%v reads=%d", insts, err, t3Reads.Load())
	}
}

func TestResolver_TransientErrorsAreNotCachedAndIDEIsolation(t *testing.T) {
	dir := t.TempDir()
	appPath := filepath.Join(dir, "app_storage.json")
	vscdbPath := filepath.Join(dir, "state.vscdb")

	// Start with truncated app_storage.json -> transientErr=true, not cached!
	if err := os.WriteFile(appPath, []byte(`{"lastLoginEmail":`), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := &config.DeviceConfig{
		Groups: []config.GroupBinding{{
			GroupID: "g1",
			AccountFilter: config.AccountFilter{
				Enabled:        true,
				AppStoragePath: &appPath,
				IDEVSCDBPath:   &vscdbPath,
			},
		}},
	}

	r := NewResolver()
	if _, transient := r.Resolve(cfg, Source{ClientApp: "antigravity-app"}); !transient {
		t.Fatalf("expected transientErr=true for truncated app_storage.json")
	}
	// Rewrite valid JSON (even with same size/mtime window) -> recovers immediately!
	if err := os.WriteFile(appPath, []byte(`{"lastLoginEmail":"alice@gmail.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	h, transient := r.Resolve(cfg, Source{ClientApp: "antigravity-app"})
	if transient || h.AccountEmail != "alice@gmail.com" {
		t.Fatalf("expected immediate recovery after transient error, got h=%+v transient=%v", h, transient)
	}

	// IDE with missing state.vscdb MUST NEVER fall back to App's alice@gmail.com!
	hIDE, transientIDE := r.Resolve(cfg, Source{ClientApp: "antigravity-ide"})
	if transientIDE || hIDE.AccountEmail != "" {
		t.Fatalf("IDE must not borrow App credentials when state.vscdb is missing, got h=%+v transient=%v", hIDE, transientIDE)
	}
}
