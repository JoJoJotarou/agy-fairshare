package parser

import (
	"encoding/base64"
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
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

// buildMinimalSQLiteItemTable constructs a valid zero-CGO SQLite3 database binary
// containing a single table B-tree leaf page (page 1) with ItemTable (key, value) rows.
func buildMinimalSQLiteItemTable(t *testing.T, rows [][2]string) []byte {
	t.Helper()
	const pageSize = 4096
	page := make([]byte, pageSize)

	// 100-byte SQLite3 database header.
	copy(page[0:16], []byte("SQLite format 3\x00"))
	binary.BigEndian.PutUint16(page[16:18], pageSize)
	page[18] = 1 // write version
	page[19] = 1 // read version
	page[20] = 0 // reserved space per page
	page[21] = 64
	page[22] = 32
	page[23] = 32
	binary.BigEndian.PutUint32(page[28:32], 1) // 1 page

	// Page 1 B-tree leaf header starts at offset 100.
	const hdrOff = 100
	page[hdrOff] = 0x0d // table leaf page
	binary.BigEndian.PutUint16(page[hdrOff+3:hdrOff+5], uint16(len(rows)))

	cellPtrOff := hdrOff + 8
	contentTop := pageSize

	for i, kv := range rows {
		rec := encodeSQLiteKVRecord(kv[0], kv[1])
		cell := append(encodeSQLiteVarint(uint64(len(rec))), encodeSQLiteVarint(uint64(i+1))...)
		cell = append(cell, rec...)

		contentTop -= len(cell)
		if contentTop < cellPtrOff+len(rows)*2 {
			t.Fatalf("rows overflow single SQLite page in test helper")
		}
		copy(page[contentTop:contentTop+len(cell)], cell)
		binary.BigEndian.PutUint16(page[cellPtrOff+i*2:cellPtrOff+i*2+2], uint16(contentTop))
	}
	binary.BigEndian.PutUint16(page[hdrOff+5:hdrOff+7], uint16(contentTop))
	return page
}

func encodeSQLiteKVRecord(k, v string) []byte {
	stKey := encodeSQLiteVarint(uint64(len(k)*2 + 13))
	stVal := encodeSQLiteVarint(uint64(len(v)*2 + 13))
	hdrBody := append(stKey, stVal...)
	hdrSize := encodeSQLiteVarint(uint64(1 + len(hdrBody)))
	if len(hdrSize) != 1 {
		hdrSize = encodeSQLiteVarint(uint64(len(hdrSize) + len(hdrBody)))
	}
	rec := append(hdrSize, hdrBody...)
	rec = append(rec, []byte(k)...)
	rec = append(rec, []byte(v)...)
	return rec
}

func encodeSQLiteVarint(v uint64) []byte {
	if v < 0x80 {
		return []byte{byte(v)}
	}
	var buf [9]byte
	n := 0
	for v > 0 {
		buf[n] = byte(v & 0x7f)
		v >>= 7
		n++
	}
	out := make([]byte, n)
	for i := 0; i < n; i++ {
		b := buf[n-1-i]
		if i < n-1 {
			b |= 0x80
		}
		out[i] = b
	}
	return out
}

func TestReadIDEVSCDBHint_PureGoSQLite3AndJSON(t *testing.T) {
	dir := t.TempDir()

	// 1. Real SQLite3 binary with Antigravity IDE auth row + unrelated VS Code noise.
	sqliteBytes := buildMinimalSQLiteItemTable(t, [][2]string{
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
	emptyDB := buildMinimalSQLiteItemTable(t, [][2]string{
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
	sqliteBytes := buildMinimalSQLiteItemTable(t, [][2]string{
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
	sqliteTrue := buildMinimalSQLiteItemTable(t, [][2]string{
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
	sqlitePri := buildMinimalSQLiteItemTable(t, [][2]string{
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

func TestParseCLILogAuthBytes(t *testing.T) {
	// 1. Consumer login, then switch to GCP ToS (via quotaProject), then logout, then re-login via non-consumer authMethod.
	logBytes := "" +
		"I1208 08:00:01.100000   111 auth.go:10] ignore unrelated line\n" +
		"I1208 08:01:00.000000   111 auth.go:20] applyAuthResult: email=First@Gmail.com, authMethod=consumer, quotaProject=\n" +
		"I1208 08:02:00.000000   111 auth.go:20] applyAuthResult: email=, authMethod=consumer, quotaProject=\n" +
		"I1208 08:03:00.000000   111 auth.go:20] applyAuthResult: email=Corp@Example.com, authMethod=consumer, quotaProject=my-gcp-proj\n" +
		"I1208 08:04:00.000000   111 auth.go:30] Logging out current user\n" +
		"I1208 08:05:00.500000   111 auth.go:20] applyAuthResult: email=Next@Example.com, authMethod=gcp_tos, quotaProject=\n"

	st := ParseCLILogAuthBytes([]byte(logBytes), 2026)
	if !st.Found || st.LoggedOut {
		t.Fatalf("expected Found=true, LoggedOut=false, got %+v", st)
	}
	if st.Hint.Email != "next@example.com" || !st.Hint.IsGcpTos {
		t.Fatalf("expected next@example.com + IsGcpTos=true, got %+v", st.Hint)
	}
	wantTS := time.Date(2026, 12, 8, 8, 5, 0, 500_000_000, time.Local).UTC()
	if !st.ObservedAt.Equal(wantTS) {
		t.Fatalf("expected ObservedAt=%s, got %s", wantTS, st.ObservedAt)
	}

	// 2. Tie on timestamp: later line wins.
	tieBytes := "" +
		"I1208 09:00:00.123456   111 auth.go:20] applyAuthResult: email=Alice@Gmail.com, authMethod=consumer, quotaProject=\n" +
		"I1208 09:00:00.123456   111 auth.go:30] Logging out current user\n"
	stTie := ParseCLILogAuthBytes([]byte(tieBytes), 2026)
	if !stTie.Found || !stTie.LoggedOut || stTie.Hint.Email != "" {
		t.Fatalf("expected later logout line to win timestamp tie, got %+v", stTie)
	}

	// 3. Real macOS cli-*.log line format with consumer/oauth authMethod sets IsGcpTos=false.
	consumerBytes := "" +
		"I1208 07:42:12.404475     811 auth_manager.go:388] Logging out current user\n" +
		"I1208 07:42:44.845687    1364 server_oauth.go:221] applyAuthResult: email=User@Gmail.com, authMethod=consumer, quotaProject=\n"
	stCons := ParseCLILogAuthBytes([]byte(consumerBytes), 2026)
	if !stCons.Found || stCons.LoggedOut || stCons.Hint.Email != "user@gmail.com" || stCons.Hint.IsGcpTos {
		t.Fatalf("expected user@gmail.com + IsGcpTos=false, got %+v", stCons)
	}

	// 4. Non-enterprise generic authMethod (e.g. oauth) without quotaProject must NOT be misclassified as GCP ToS.
	oauthBytes := "I1208 10:00:00.000001   222 server_oauth.go:221] applyAuthResult: email=OAuthUser@Gmail.com, authMethod=oauth, quotaProject=\n"
	stOAuth := ParseCLILogAuthBytes([]byte(oauthBytes), 2026)
	if !stOAuth.Found || stOAuth.Hint.Email != "oauthuser@gmail.com" || stOAuth.Hint.IsGcpTos {
		t.Fatalf("expected oauthuser@gmail.com + IsGcpTos=false, got %+v", stOAuth)
	}

	// 5. Dec 31 -> Jan 1 New Year rollover within a single log file: Jan 1 login MUST beat Dec 31 logout.
	rolloverBytes := "" +
		"I1231 23:59:50.000000   111 auth_manager.go:388] Logging out current user\n" +
		"I0101 00:00:10.000000   111 server_oauth.go:221] applyAuthResult: email=NewYear@Gmail.com, authMethod=consumer, quotaProject=\n"
	stRoll := ParseCLILogAuthBytes([]byte(rolloverBytes), 2026)
	if !stRoll.Found || stRoll.LoggedOut || stRoll.Hint.Email != "newyear@gmail.com" {
		t.Fatalf("expected Jan 1 rollover login to beat Dec 31 logout, got %+v", stRoll)
	}
	if stRoll.ObservedAt.In(time.Local).Year() != 2027 {
		t.Fatalf("expected rollover year 2027, got %d", stRoll.ObservedAt.In(time.Local).Year())
	}
}

func TestReadCLILogAuthState_MultiFileAndTop8Limit(t *testing.T) {
	dir := t.TempDir()

	// Missing dir returns os.ErrNotExist.
	if _, err := ReadCLILogAuthState(filepath.Join(dir, "missing")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected os.ErrNotExist for missing logDir, got %v", err)
	}

	// Create 9 valid cli-*.log files + 1 symlink + 1 directory + 1 non-matching file.
	// The oldest file (index 0, outside top 8) has a bogus later timestamp that MUST be ignored!
	baseTime := time.Date(2026, 12, 8, 1, 0, 0, 0, time.UTC)
	for i := 0; i < 9; i++ {
		name := filepath.Join(dir, "cli-20261208_0"+string(rune('1'+i))+"0000.log")
		var content string
		switch i {
		case 0:
			// Outside top 8 most recently modified files -> must NOT be inspected.
			content = "I1208 23:59:59.000000 1 auth.go:1] applyAuthResult: email=stale9th@gmail.com, authMethod=consumer, quotaProject=\n"
		case 6:
			content = "I1208 07:00:00.000000 1 auth.go:1] applyAuthResult: email=Old@Gmail.com, authMethod=consumer, quotaProject=\n"
		case 7:
			// Latest login across inspected files.
			content = "I1208 08:30:00.000000 1 auth.go:1] applyAuthResult: email=Active@Gmail.com, authMethod=consumer, quotaProject=proj-1\n"
		case 8:
			// Newer ModTime file, but contains an earlier timestamp than file 7!
			// ObservedAt precedence (08:30 > 08:15) must pick file 7's event.
			content = "I1208 08:15:00.000000 1 auth.go:1] applyAuthResult: email=Earlier@Gmail.com, authMethod=consumer, quotaProject=\n"
		default:
			content = "I1208 02:00:00.000000 1 main.go:1] startup\n"
		}
		if err := os.WriteFile(name, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		mt := baseTime.Add(time.Duration(i) * time.Hour)
		if err := os.Chtimes(name, mt, mt); err != nil {
			t.Fatal(err)
		}
	}

	// Add a symlink named cli-20261208_235959.log -> must be skipped.
	target := filepath.Join(dir, "other.log")
	if err := os.WriteFile(target, []byte("I1208 23:59:59.000000 1 auth.go:1] applyAuthResult: email=symlink@gmail.com, authMethod=consumer, quotaProject=\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(dir, "cli-20261208_235959.log")); err != nil {
		t.Fatal(err)
	}
	// Add a directory named cli-dir.log -> must be skipped.
	if err := os.Mkdir(filepath.Join(dir, "cli-dir.log"), 0o755); err != nil {
		t.Fatal(err)
	}

	st, err := ReadCLILogAuthState(dir)
	if err != nil {
		t.Fatalf("ReadCLILogAuthState failed: %v", err)
	}
	if !st.Found || st.LoggedOut || st.Hint.Email != "active@gmail.com" || !st.Hint.IsGcpTos {
		t.Fatalf("expected active@gmail.com + IsGcpTos=true, got %+v", st)
	}

	// Now test logout in a newer log file (without YYYYMMDD in filename -> falls back to ModTime year).
	logoutPath := filepath.Join(dir, "cli-latest.log")
	if err := os.WriteFile(logoutPath, []byte("I1208 09:00:00.000000 1 auth.go:1] Logging out current user\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	logoutMT := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	if err := os.Chtimes(logoutPath, logoutMT, logoutMT); err != nil {
		t.Fatal(err)
	}

	stLogout, err := ReadCLILogAuthState(dir)
	if err != nil {
		t.Fatalf("ReadCLILogAuthState after logout failed: %v", err)
	}
	if !stLogout.Found || !stLogout.LoggedOut || stLogout.Hint.Email != "" {
		t.Fatalf("expected LoggedOut=true after logout event, got %+v", stLogout)
	}
	if stLogout.ObservedAt.Year() != 2026 {
		t.Fatalf("expected ModTime fallback year 2026, got %d", stLogout.ObservedAt.Year())
	}
}

func TestReadCLILogAuthState_BoundedLargeFileRead(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "cli-20261208_080000.log")

	// Build a >4 MiB log file with startup login in head and later switch in tail.
	f, err := os.Create(logPath)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString("I1208 08:00:01.000000 1 server_oauth.go:221] applyAuthResult: email=head@gmail.com, authMethod=consumer, quotaProject=\n")
	filler := make([]byte, 64*1024)
	for i := range filler {
		filler[i] = 'x'
	}
	filler[len(filler)-1] = '\n'
	for i := 0; i < 80; i++ { // ~5 MiB filler
		_, _ = f.Write(filler)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}

	// Head-only login MUST be detected even in a 5 MiB file.
	stHead, err := ReadCLILogAuthState(dir)
	if err != nil || !stHead.Found || stHead.Hint.Email != "head@gmail.com" {
		t.Fatalf("expected head@gmail.com from >4MiB log, got st=%+v err=%v", stHead, err)
	}

	// Append a tail switch and verify cache invalidates + tail event wins.
	af, err := os.OpenFile(logPath, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = af.WriteString("I1208 09:00:01.000000 1 server_oauth.go:221] applyAuthResult: email=tail@gmail.com, authMethod=consumer, quotaProject=\n")
	_ = af.Close()

	stTail, err := ReadCLILogAuthState(dir)
	if err != nil || !stTail.Found || stTail.Hint.Email != "tail@gmail.com" {
		t.Fatalf("expected tail@gmail.com from >4MiB log tail, got st=%+v err=%v", stTail, err)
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
	noLoginDB := buildMinimalSQLiteItemTable(t, [][2]string{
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

	// 4. SQLite WAL committed frame overrides stale page 1 in main state.vscdb!
	oldPage := buildMinimalSQLiteItemTable(t, [][2]string{
		{"google.google-antigravity", `{"antigravity-storage":{"agy.onboarding.lastLoginUsername":"old@gmail.com","agy.onboarding.lastLoginIsGcpTos":"0"}}`},
	})
	newPage := buildMinimalSQLiteItemTable(t, [][2]string{
		{"google.google-antigravity", `{"antigravity-storage":{"agy.onboarding.lastLoginUsername":"new-wal@gmail.com","agy.onboarding.lastLoginIsGcpTos":"1"}}`},
	})
	walDBPath := filepath.Join(dir, "wal.vscdb")
	if err := os.WriteFile(walDBPath, oldPage, 0o600); err != nil {
		t.Fatal(err)
	}
	// Construct a valid 32-byte WAL header + 1 committed frame for page 1.
	const pageSize = 4096
	wal := make([]byte, 32+24+pageSize)
	binary.BigEndian.PutUint32(wal[0:4], sqliteWALMagicLE)
	binary.BigEndian.PutUint32(wal[4:8], 3007000)
	binary.BigEndian.PutUint32(wal[8:12], pageSize)
	binary.BigEndian.PutUint32(wal[16:20], 0x11223344) // salt1
	binary.BigEndian.PutUint32(wal[20:24], 0x55667788) // salt2
	// Frame 1 header: pageNum=1, dbSize=1 (commit), matching salt1/salt2.
	binary.BigEndian.PutUint32(wal[32:36], 1)
	binary.BigEndian.PutUint32(wal[36:40], 1)
	binary.BigEndian.PutUint32(wal[40:44], 0x11223344)
	binary.BigEndian.PutUint32(wal[44:48], 0x55667788)
	copy(wal[32+24:], newPage)
	if err := os.WriteFile(walDBPath+"-wal", wal, 0o600); err != nil {
		t.Fatal(err)
	}

	hWAL, err := ReadIDEVSCDBHint(walDBPath)
	if err != nil || hWAL.Email != "new-wal@gmail.com" || !hWAL.IsGcpTos {
		t.Fatalf("expected WAL committed account new-wal@gmail.com + IsGcpTos=true (via string \"1\"), got h=%+v err=%v", hWAL, err)
	}
}
