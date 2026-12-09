package parser

import (
	"database/sql"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	_ "modernc.org/sqlite"
)

func TestParseAppStorageHintBytes(t *testing.T) {
	raw := `{"lastLoginEmail": "Alice@Gmail.com", "lastLoginIsGcpTos": true}`
	hint := ParseAppStorageHintBytes([]byte(raw))
	if hint.Email != "alice@gmail.com" || !hint.IsGcpTos {
		t.Fatalf("unexpected hint: %+v", hint)
	}
}

func TestParseOAuthTokenEmailAndGcpTosBytes(t *testing.T) {
	// 1. Plain JSON with id_token_email and isGcpTos
	h1 := ParseOAuthTokenHintBytes([]byte(`{"id_token_email":"Bob@Gmail.com","isGcpTos":true}`))
	if h1.Email != "bob@gmail.com" || !h1.IsGcpTos {
		t.Fatalf("expected bob@gmail.com + isGcpTos=true, got %+v", h1)
	}
	if got := ParseOAuthTokenEmailBytes([]byte(`{"id_token_email":"Bob@Gmail.com"}`)); got != "bob@gmail.com" {
		t.Fatalf("expected bob@gmail.com, got %q", got)
	}

	// 2. go-keyring-base64:<encoded json> preserving is_gcp_tos
	inner := `{"id_token_email":"Carol@Gmail.com","access_token":"secret","is_gcp_tos":true}`
	encoded := "go-keyring-base64:" + base64.StdEncoding.EncodeToString([]byte(inner))
	h2 := ParseOAuthTokenHintBytes([]byte(encoded))
	if h2.Email != "carol@gmail.com" || !h2.IsGcpTos {
		t.Fatalf("expected carol@gmail.com + isGcpTos=true from go-keyring-base64, got %+v", h2)
	}

	// 3. JWT inside id_token field with gcp_tos claim
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256"}`))
	payload := base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"123","email":"Dave@Gmail.com","is_gcp_tos":true}`))
	jwt := hdr + "." + payload + ".sig"
	h3 := ParseOAuthTokenHintBytes([]byte(`{"id_token":"` + jwt + `"}`))
	if h3.Email != "dave@gmail.com" || !h3.IsGcpTos {
		t.Fatalf("expected dave@gmail.com + isGcpTos=true from JWT, got %+v", h3)
	}
}

// buildSQLiteItemTable constructs a real SQLite3 database with VS Code's ItemTable schema
// and returns its serialized bytes.
func buildSQLiteItemTable(t *testing.T, rows [][2]string) []byte {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "state.vscdb")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	if _, err := db.Exec(`CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)`); err != nil {
		_ = db.Close()
		t.Fatalf("create ItemTable: %v", err)
	}
	for _, kv := range rows {
		if _, err := db.Exec(`INSERT INTO ItemTable (key, value) VALUES (?, ?)`, kv[0], []byte(kv[1])); err != nil {
			_ = db.Close()
			t.Fatalf("insert row %q: %v", kv[0], err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatalf("close sqlite: %v", err)
	}
	raw, err := os.ReadFile(dbPath)
	if err != nil {
		t.Fatalf("read sqlite bytes: %v", err)
	}
	return raw
}

func TestReadIDEVSCDBHint_PureGoSQLite3AndJSON(t *testing.T) {
	dir := t.TempDir()

	// 1. Real SQLite3 binary with Antigravity IDE auth row + unrelated VS Code noise.
	sqliteBytes := buildSQLiteItemTable(t, [][2]string{
		{"workbench.activity.pinnedViewlets2", `["ignored@example.com"]`},
		{"antigravityAuthStatus", `{"email":"Personal-IDE@Gmail.com","lastLoginIsGcpTos":true}`},
	})
	dbPath := filepath.Join(dir, "state.vscdb")
	if err := os.WriteFile(dbPath, sqliteBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	hint, err := ReadIDEVSCDBHint(dbPath)
	if err != nil {
		t.Fatalf("ReadIDEVSCDBHint failed: %v", err)
	}
	if hint.Email != "personal-ide@gmail.com" || !hint.IsGcpTos {
		t.Fatalf("expected personal-ide@gmail.com + isGcpTos=true from SQLite3 vscdb, got %+v", hint)
	}

	// 2. SQLite3 DB with NO auth rows returns empty (never leaks unrelated keys).
	emptyDB := buildSQLiteItemTable(t, [][2]string{
		{"workbench.panel.location", `"bottom"`},
	})
	if h := ParseIDEVSCDBHintBytes(emptyDB); h.Email != "" || h.IsGcpTos {
		t.Fatalf("expected empty hint from DB without auth keys, got %+v", h)
	}

	// 3. Plain JSON fallback works too.
	if h := ParseIDEVSCDBHintBytes([]byte(`{"antigravityAuthStatus":"{\"email\":\"ide-json@gmail.com\",\"isGcpTos\":false}"}`)); h.Email != "ide-json@gmail.com" || h.IsGcpTos {
		t.Fatalf("expected ide-json@gmail.com from JSON vscdb, got %+v", h)
	}
}

func TestParseAppStorageHint_RealOnboardingKeysAndStringBool(t *testing.T) {
	raw := `{"agy.onboarding.lastLoginUsername": "Alice@Gmail.com", "agy.onboarding.lastLoginIsGcpTos": "false"}`
	h1 := ParseAppStorageHintBytes([]byte(raw))
	if h1.Email != "alice@gmail.com" || h1.IsGcpTos {
		t.Fatalf("unexpected hint for real app_storage.json: %+v", h1)
	}

	rawGcp := `{"agy.onboarding.lastLoginUsername": "Corp@Company.com", "agy.onboarding.lastLoginIsGcpTos": "true"}`
	h2 := ParseAppStorageHintBytes([]byte(rawGcp))
	if h2.Email != "corp@company.com" || !h2.IsGcpTos {
		t.Fatalf("expected string true for agy.onboarding.lastLoginIsGcpTos, got %+v", h2)
	}
}

func TestReadIDEVSCDBHint_IDE210GoogleAntigravityKey(t *testing.T) {
	dir := t.TempDir()

	// Real Antigravity IDE 2.10 state.vscdb stores google.google-antigravity with nested antigravity-storage.
	sqliteBytes := buildSQLiteItemTable(t, [][2]string{
		{"workbench.activity.pinnedViewlets2", `["ignored@example.com"]`},
		{"google.google-antigravity", `{"antigravity-storage":{"agy.onboarding.lastLoginUsername":"Ide210User@gmail.com","agy.onboarding.lastLoginIsGcpTos":"false"}}`},
	})
	dbPath := filepath.Join(dir, "state.vscdb")
	if err := os.WriteFile(dbPath, sqliteBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	h1, err := ReadIDEVSCDBHint(dbPath)
	if err != nil {
		t.Fatalf("ReadIDEVSCDBHint failed: %v", err)
	}
	if h1.Email != "ide210user@gmail.com" || h1.IsGcpTos {
		t.Fatalf("expected ide210user@gmail.com + isGcpTos=false, got %+v", h1)
	}

	// Verify string "true" for agy.onboarding.lastLoginIsGcpTos sets IsGcpTos=true.
	sqliteTrue := buildSQLiteItemTable(t, [][2]string{
		{"google.google-antigravity", `{"antigravity-storage":{"agy.onboarding.lastLoginUsername":"Corp@Company.com","agy.onboarding.lastLoginIsGcpTos":"true"}}`},
	})
	h2 := ParseIDEVSCDBHintBytes(sqliteTrue)
	if h2.Email != "corp@company.com" || !h2.IsGcpTos {
		t.Fatalf("expected corp@company.com + isGcpTos=true, got %+v", h2)
	}

	// Score verification: antigravityAuthStatus (100) takes priority over google.google-antigravity (95),
	// which takes priority over generic antigravityAuth (90).
	if s := scoreVSCDBAuthKey("google.google-antigravity"); s != 95 {
		t.Fatalf("expected score 95 for google.google-antigravity, got %d", s)
	}
	sqlitePri := buildSQLiteItemTable(t, [][2]string{
		{"antigravity.auth.custom", `{"email":"lower90@gmail.com"}`},
		{"google.google-antigravity", `{"antigravity-storage":{"agy.onboarding.lastLoginUsername":"ide210@gmail.com","agy.onboarding.lastLoginIsGcpTos":"false"}}`},
	})
	h3 := ParseIDEVSCDBHintBytes(sqlitePri)
	if h3.Email != "ide210@gmail.com" {
		t.Fatalf("expected google.google-antigravity (score 95) to outrank score 90 key, got %+v", h3)
	}
}

func TestReadAppStorageHint_TruncatedReturnsErrMalformedAccountFile(t *testing.T) {
	dir := t.TempDir()

	// Non-empty truncated JSON must return ErrMalformedAccountFile.
	truncPath := filepath.Join(dir, "app_storage.json")
	if err := os.WriteFile(truncPath, []byte(`{"agy.onboarding.lastLoginUsername":"alice@`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadAppStorageHint(truncPath); !errors.Is(err, ErrMalformedAccountFile) {
		t.Fatalf("expected ErrMalformedAccountFile for truncated JSON, got %v", err)
	}

	// Empty file returns empty hint and nil error.
	emptyPath := filepath.Join(dir, "empty_app_storage.json")
	if err := os.WriteFile(emptyPath, []byte{}, 0o600); err != nil {
		t.Fatal(err)
	}
	h, err := ReadAppStorageHint(emptyPath)
	if err != nil || h.Email != "" || h.IsGcpTos {
		t.Fatalf("expected empty hint + nil error for 0-byte file, got hint=%+v err=%v", h, err)
	}

	// Missing file returns os.ErrNotExist.
	if _, err := ReadAppStorageHint(filepath.Join(dir, "does-not-exist.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected os.ErrNotExist, got %v", err)
	}
}

func TestReadIDEVSCDBHint_MalformedWALAndStrictGoogleKey(t *testing.T) {
	dir := t.TempDir()

	// 1. Truncated SQLite header -> ErrMalformedAccountFile.
	truncPath := filepath.Join(dir, "trunc.vscdb")
	if err := os.WriteFile(truncPath, []byte("SQLite format 3\x00\x10\x00truncated"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadIDEVSCDBHint(truncPath); !errors.Is(err, ErrMalformedAccountFile) {
		t.Fatalf("expected ErrMalformedAccountFile for truncated sqlite, got %v", err)
	}

	// 2. Malformed JSON -> ErrMalformedAccountFile.
	badJSON := filepath.Join(dir, "bad.vscdb")
	if err := os.WriteFile(badJSON, []byte(`{"google.google-antigravity":`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadIDEVSCDBHint(badJSON); !errors.Is(err, ErrMalformedAccountFile) {
		t.Fatalf("expected ErrMalformedAccountFile for truncated JSON, got %v", err)
	}

	// 3. google.google-antigravity MUST ignore unrelated telemetry/support email fields.
	noLoginDB := buildSQLiteItemTable(t, [][2]string{
		{"google.google-antigravity", `{"telemetry":{"email":"support@antigravity.dev"},"other":{"userEmail":"noreply@google.com"}}`},
	})
	noLoginPath := filepath.Join(dir, "nologin.vscdb")
	if err := os.WriteFile(noLoginPath, noLoginDB, 0o600); err != nil {
		t.Fatal(err)
	}
	hNoLogin, err := ReadIDEVSCDBHint(noLoginPath)
	if err != nil || hNoLogin.Email != "" {
		t.Fatalf("expected empty email for non-onboarding email inside google.google-antigravity, got h=%+v err=%v", hNoLogin, err)
	}

	// 4. Real SQLite WAL mode: uncheckpointed committed WAL update MUST override stale main DB!
	walDBPath := filepath.Join(dir, "wal.vscdb")
	db, err := sql.Open("sqlite", walDBPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO ItemTable (key, value) VALUES (?, ?)`,
		"google.google-antigravity",
		`{"antigravity-storage":{"agy.onboarding.lastLoginUsername":"old@gmail.com","agy.onboarding.lastLoginIsGcpTos":"0"}}`,
	); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`PRAGMA wal_checkpoint(FULL);`); err != nil {
		t.Fatal(err)
	}
	// Update in WAL without checkpointing while connection stays open (like live Antigravity IDE).
	if _, err := db.Exec(`INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)`,
		"google.google-antigravity",
		`{"antigravity-storage":{"agy.onboarding.lastLoginUsername":"new-wal@gmail.com","agy.onboarding.lastLoginIsGcpTos":"1"}}`,
	); err != nil {
		t.Fatal(err)
	}

	hWAL, err := ReadIDEVSCDBHint(walDBPath)
	if err != nil || hWAL.Email != "new-wal@gmail.com" || !hWAL.IsGcpTos {
		t.Fatalf("expected WAL committed account new-wal@gmail.com + IsGcpTos=true (via string \"1\"), got h=%+v err=%v", hWAL, err)
	}
}

func TestReadIDEVSCDBHint_FreelistDeletedAccountDoesNotOverrideActive(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "freelist.vscdb")

	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`PRAGMA auto_vacuum=NONE; CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)`); err != nil {
		_ = db.Close()
		t.Fatal(err)
	}
	// Populate enough rows to span multiple leaf pages, including a high-priority auth key,
	// then delete the old auth row and insert padding + new active account so deleted pages move to freelist.
	padding := strings.Repeat("x", 3000)
	for i := 0; i < 10; i++ {
		if _, err := db.Exec(`INSERT INTO ItemTable (key, value) VALUES (?, ?)`, "pad."+string(rune('a'+i)), padding); err != nil {
			_ = db.Close()
			t.Fatal(err)
		}
	}
	if _, err := db.Exec(`INSERT INTO ItemTable (key, value) VALUES (?, ?)`,
		"antigravityAuthStatus",
		`{"email":"deleted-old-corp@company.com","isGcpTos":true}`,
	); err != nil {
		_ = db.Close()
		t.Fatal(err)
	}
	// Delete old high-priority row and filler rows so SQLite moves pages to freelist without zeroing bytes.
	if _, err := db.Exec(`DELETE FROM ItemTable WHERE key = 'antigravityAuthStatus' OR key LIKE 'pad.%'`); err != nil {
		_ = db.Close()
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO ItemTable (key, value) VALUES (?, ?)`,
		"google.google-antigravity",
		`{"antigravity-storage":{"agy.onboarding.lastLoginUsername":"active-family@gmail.com","agy.onboarding.lastLoginIsGcpTos":"false"}}`,
	); err != nil {
		_ = db.Close()
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	h, err := ReadIDEVSCDBHint(dbPath)
	if err != nil {
		t.Fatalf("ReadIDEVSCDBHint failed: %v", err)
	}
	if h.Email != "active-family@gmail.com" || h.IsGcpTos {
		t.Fatalf("freelist deleted row leaked or overrode active account: got %+v", h)
	}
}

func TestReadIDEVSCDBHint_WALCheckpointEmptyLogoutNotMalformed(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "logout-wal.vscdb")

	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`PRAGMA journal_mode=WAL; CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)`); err != nil {
		_ = db.Close()
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO ItemTable (key, value) VALUES (?, ?)`,
		"antigravityAuthStatus",
		`{"email":"alice@gmail.com","isGcpTos":false}`,
	); err != nil {
		_ = db.Close()
		t.Fatal(err)
	}
	// Simulate logout: delete auth key and checkpoint WAL (leaving 0-byte or truncated WAL).
	if _, err := db.Exec(`DELETE FROM ItemTable WHERE key = 'antigravityAuthStatus'`); err != nil {
		_ = db.Close()
		t.Fatal(err)
	}
	if _, err := db.Exec(`PRAGMA wal_checkpoint(TRUNCATE);`); err != nil {
		_ = db.Close()
		t.Fatal(err)
	}
	defer db.Close()

	h, err := ReadIDEVSCDBHint(dbPath)
	if err != nil {
		t.Fatalf("expected nil error for checkpointed logged-out WAL DB, got %v", err)
	}
	if h.Email != "" || h.IsGcpTos {
		t.Fatalf("expected empty hint after logout, got %+v", h)
	}
}

func TestReadIDEVSCDBHint_LowerPriorityKeyDoesNotPolluteIsGcpTos(t *testing.T) {
	// High-priority active key says non-GCP-ToS family email; lower-priority historical keys
	// still hold stale isGcpTos=true from an earlier enterprise login.
	sqliteBytes := buildSQLiteItemTable(t, [][2]string{
		{"antigravityAuthStatus", `{"email":"family@gmail.com","isGcpTos":false}`},
		{"google.google-antigravity", `{"antigravity-storage":{"agy.onboarding.lastLoginUsername":"old-corp@company.com","agy.onboarding.lastLoginIsGcpTos":"true"}}`},
		{"antigravity.auth.legacy", `{"email":"old-corp@company.com","isGcpTos":true}`},
		{"lastLoginIsGcpTos", `true`},
	})

	h := ParseIDEVSCDBHintBytes(sqliteBytes)
	if h.Email != "family@gmail.com" || h.IsGcpTos {
		t.Fatalf("lower-priority stale key polluted IsGcpTos: got %+v, want {Email:family@gmail.com IsGcpTos:false}", h)
	}

	// Same check when google.google-antigravity (95) is the highest active key and lastLoginIsGcpTos (80) is stale true.
	sqliteBytes2 := buildSQLiteItemTable(t, [][2]string{
		{"google.google-antigravity", `{"antigravity-storage":{"agy.onboarding.lastLoginUsername":"family2@gmail.com","agy.onboarding.lastLoginIsGcpTos":"false"}}`},
		{"lastLoginIsGcpTos", `true`},
	})
	h2 := ParseIDEVSCDBHintBytes(sqliteBytes2)
	if h2.Email != "family2@gmail.com" || h2.IsGcpTos {
		t.Fatalf("stale lastLoginIsGcpTos polluted google.google-antigravity hint: got %+v", h2)
	}
}
