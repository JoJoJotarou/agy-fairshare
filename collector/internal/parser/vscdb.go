package parser

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

var sqliteMagic = []byte("SQLite format 3\x00")

const (
	vscdbMaxRetries = 3
	vscdbRetryBase  = 25 * time.Millisecond
)

// ReadIDEVSCDBHint reads Antigravity IDE's state.vscdb (SQLite3 ItemTable, including any sibling
// -wal/-shm files via an isolated temporary snapshot copy) or plain JSON fallback purely in Go
// with zero CGO to extract the logged-in Google account email and GCP ToS flag.
// Returns ErrMalformedAccountFile on torn/truncated SQLite headers, corrupted databases, or
// malformed JSON so callers treat it as transient rather than "not logged in".
func ReadIDEVSCDBHint(path string) (LocalAccountHint, error) {
	info, err := os.Stat(path)
	if err != nil {
		return LocalAccountHint{}, err
	}
	if info.Size() == 0 {
		return LocalAccountHint{}, nil
	}

	// Sniff the header to distinguish SQLite3 binary from plain JSON fallback.
	head, err := readFilePrefix(path, len(sqliteMagic))
	if err != nil {
		return LocalAccountHint{}, err
	}
	if len(bytes.TrimSpace(head)) == 0 && info.Size() <= int64(len(sqliteMagic)) {
		return LocalAccountHint{}, nil
	}

	if isSQLiteHeaderPrefix(head) {
		if len(head) < len(sqliteMagic) || info.Size() < 100 {
			return LocalAccountHint{}, fmt.Errorf("%w: truncated sqlite3 header", ErrMalformedAccountFile)
		}
		return readSQLiteVSCDBWithRetry(path)
	}

	raw, err := os.ReadFile(path)
	if err != nil {
		return LocalAccountHint{}, err
	}
	return parseIDEVSCDBHintBytesStrict(raw)
}

// ParseIDEVSCDBHintBytes parses state.vscdb (SQLite3 binary) or JSON bytes strictly in memory
// (using a short-lived temp file when decoding SQLite3 binary bytes).
func ParseIDEVSCDBHintBytes(raw []byte) LocalAccountHint {
	hint, err := parseIDEVSCDBHintBytesStrict(raw)
	if err != nil {
		return LocalAccountHint{}
	}
	return hint
}

func parseIDEVSCDBHintBytesStrict(raw []byte) (LocalAccountHint, error) {
	if len(bytes.TrimSpace(raw)) == 0 {
		return LocalAccountHint{}, nil
	}

	// 1. SQLite3 binary format (VS Code / Antigravity IDE state.vscdb ItemTable).
	if isSQLiteHeaderPrefix(raw) {
		if len(raw) < 100 || !bytes.HasPrefix(raw, sqliteMagic) {
			return LocalAccountHint{}, fmt.Errorf("%w: truncated sqlite3 header", ErrMalformedAccountFile)
		}
		tmpDir, err := os.MkdirTemp("", "agy-vscdb-bytes-*")
		if err != nil {
			return LocalAccountHint{}, fmt.Errorf("create temp dir for vscdb: %w", err)
		}
		defer os.RemoveAll(tmpDir)

		tmpDB := filepath.Join(tmpDir, "state.vscdb")
		if err := os.WriteFile(tmpDB, raw, 0o600); err != nil {
			return LocalAccountHint{}, fmt.Errorf("write temp vscdb: %w", err)
		}
		items, err := queryVSCDBItems(tmpDB)
		if err != nil {
			return LocalAccountHint{}, err
		}
		return extractHintFromVSCDBItems(items), nil
	}

	// 2. Plain JSON fallback (e.g., exported ItemTable JSON or flat auth JSON).
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) > 0 && trimmed[0] == '{' {
		var rawMap map[string]any
		if err := json.Unmarshal(trimmed, &rawMap); err != nil {
			return LocalAccountHint{}, fmt.Errorf("%w: invalid state.vscdb JSON: %v", ErrMalformedAccountFile, err)
		}
		if h, err := parseAppStorageHintBytes(trimmed); err == nil && (h.Email != "" || h.IsGcpTos) {
			return h, nil
		}
		items := make(map[string]string, len(rawMap))
		for k, v := range rawMap {
			switch tv := v.(type) {
			case string:
				items[k] = tv
			default:
				if b, err := json.Marshal(tv); err == nil {
					items[k] = string(b)
				}
			}
		}
		return extractHintFromVSCDBItems(items), nil
	}

	return LocalAccountHint{}, fmt.Errorf("%w: unrecognized state.vscdb format", ErrMalformedAccountFile)
}

func isSQLiteHeaderPrefix(b []byte) bool {
	if len(b) == 0 {
		return false
	}
	if len(b) >= len(sqliteMagic) {
		return bytes.Equal(b[:len(sqliteMagic)], sqliteMagic)
	}
	return bytes.HasPrefix(sqliteMagic, b)
}

func readFilePrefix(path string, n int) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	buf := make([]byte, n)
	readN, err := io.ReadFull(f, buf)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		return nil, err
	}
	return buf[:readN], nil
}

// readSQLiteVSCDBWithRetry snapshots state.vscdb (plus sibling -wal/-shm if present) into a
// controlled temporary directory and queries it via modernc.org/sqlite, retrying briefly on
// transient SQLITE_BUSY or mid-write snapshot inconsistencies.
func readSQLiteVSCDBWithRetry(path string) (LocalAccountHint, error) {
	var lastErr error
	for attempt := 0; attempt < vscdbMaxRetries; attempt++ {
		if attempt > 0 {
			time.Sleep(vscdbRetryBase * time.Duration(attempt))
		}
		items, err := snapshotAndQueryVSCDB(path)
		if err == nil {
			return extractHintFromVSCDBItems(items), nil
		}
		lastErr = err
		if !isRetryableVSCDBErr(err) {
			break
		}
	}
	return LocalAccountHint{}, lastErr
}

func isRetryableVSCDBErr(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, ErrMalformedAccountFile) {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "busy") ||
		strings.Contains(msg, "locked") ||
		strings.Contains(msg, "malformed") ||
		strings.Contains(msg, "corrupt")
}

func snapshotAndQueryVSCDB(path string) (map[string]string, error) {
	tmpDir, err := os.MkdirTemp("", "agy-vscdb-*")
	if err != nil {
		return nil, fmt.Errorf("create temp dir for vscdb snapshot: %w", err)
	}
	defer os.RemoveAll(tmpDir)

	dstDB := filepath.Join(tmpDir, "state.vscdb")
	if err := copyFileTo(path, dstDB); err != nil {
		return nil, err
	}
	for _, suffix := range []string{"-wal", "-shm"} {
		srcSidecar := path + suffix
		if err := copyFileTo(srcSidecar, dstDB+suffix); err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
	}

	return queryVSCDBItems(dstDB)
}

func copyFileTo(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(out, in)
	closeErr := out.Close()
	if copyErr != nil {
		return copyErr
	}
	return closeErr
}

func queryVSCDBItems(dbPath string) (map[string]string, error) {
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, fmt.Errorf("%w: open sqlite vscdb: %v", ErrMalformedAccountFile, err)
	}
	defer db.Close()

	// Limit to a single connection so SQLite cleans up WAL/SHM cleanly on db.Close() before RemoveAll.
	db.SetMaxOpenConns(1)

	const query = `
SELECT key, value FROM ItemTable
WHERE lower(key) IN (
    'antigravityauthstatus',
    'antigravity.authstatus',
    'antigravity.userstatus',
    'google.google-antigravity',
    'lastloginemail',
    'lastloginisgcptos'
)
   OR lower(key) LIKE '%antigravity%'
   OR lower(key) LIKE '%jetski%'
   OR lower(key) LIKE '%google%'
   OR lower(key) LIKE '%gemini%'
   OR lower(key) LIKE '%cloudcode%'`

	rows, err := db.Query(query)
	if err != nil {
		// If ItemTable does not exist in an otherwise valid SQLite DB, treat as empty/logged-out.
		if strings.Contains(strings.ToLower(err.Error()), "no such table") {
			var schemaCount int
			if checkErr := db.QueryRow(`SELECT count(*) FROM sqlite_master`).Scan(&schemaCount); checkErr == nil {
				return map[string]string{}, nil
			}
		}
		return nil, fmt.Errorf("%w: query sqlite ItemTable: %v", ErrMalformedAccountFile, err)
	}
	defer rows.Close()

	items := make(map[string]string)
	for rows.Next() {
		var k string
		var rawVal any
		if err := rows.Scan(&k, &rawVal); err != nil {
			return nil, fmt.Errorf("%w: scan sqlite ItemTable row: %v", ErrMalformedAccountFile, err)
		}
		if k == "" {
			continue
		}
		switch v := rawVal.(type) {
		case string:
			items[k] = v
		case []byte:
			items[k] = string(v)
		case nil:
			items[k] = ""
		default:
			items[k] = fmt.Sprint(v)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("%w: iterate sqlite ItemTable: %v", ErrMalformedAccountFile, err)
	}
	return items, nil
}

func extractHintFromVSCDBItems(items map[string]string) LocalAccountHint {
	if len(items) == 0 {
		return LocalAccountHint{}
	}

	// Score keys so explicit Antigravity auth/account keys take priority over generic keys.
	type scoredKV struct {
		score int
		key   string
		val   string
	}
	var candidates []scoredKV
	for k, v := range items {
		s := scoreVSCDBAuthKey(k)
		if s > 0 {
			candidates = append(candidates, scoredKV{score: s, key: k, val: v})
		}
	}
	sort.Slice(candidates, func(i, j int) bool {
		if candidates[i].score != candidates[j].score {
			return candidates[i].score > candidates[j].score
		}
		return candidates[i].key < candidates[j].key
	})

	var fallbackGcpTos bool
	for _, c := range candidates {
		h := extractHintFromVSCDBValue(c.key, c.val)
		if h.Email != "" {
			// For the flat pair (lastLoginEmail, lastLoginIsGcpTos), check only its exact sibling key.
			if strings.EqualFold(strings.TrimSpace(c.key), "lastloginemail") && !h.IsGcpTos {
				for k, v := range items {
					if strings.EqualFold(strings.TrimSpace(k), "lastloginisgcptos") {
						if extractHintFromVSCDBValue(k, v).IsGcpTos {
							h.IsGcpTos = true
						}
						break
					}
				}
			}
			// Stop immediately once a higher-priority active key yields a non-empty Email,
			// so lower-priority historical residue can NEVER pollute IsGcpTos=true.
			return h
		}
		if h.IsGcpTos {
			fallbackGcpTos = true
		}
	}
	if fallbackGcpTos {
		return LocalAccountHint{IsGcpTos: true}
	}
	return LocalAccountHint{}
}

func scoreVSCDBAuthKey(key string) int {
	lk := strings.ToLower(strings.TrimSpace(key))
	if lk == "" {
		return 0
	}
	// Ignore unrelated VS Code state keys (workspace history, extensions, workbench layout, etc.).
	switch {
	case lk == "antigravityauthstatus" || lk == "antigravity.authstatus" || lk == "antigravity.userstatus":
		return 100
	case lk == "google.google-antigravity":
		return 95
	case strings.Contains(lk, "antigravity") && (strings.Contains(lk, "auth") || strings.Contains(lk, "account") || strings.Contains(lk, "login") || strings.Contains(lk, "user") || strings.Contains(lk, "session") || strings.Contains(lk, "tos")):
		return 90
	case strings.Contains(lk, "jetski") && (strings.Contains(lk, "auth") || strings.Contains(lk, "account") || strings.Contains(lk, "login") || strings.Contains(lk, "user")):
		return 85
	case lk == "lastloginemail" || lk == "lastloginisgcptos":
		return 80
	case strings.Contains(lk, "google") && (strings.Contains(lk, "auth") || strings.Contains(lk, "account") || strings.Contains(lk, "login")):
		return 70
	case strings.Contains(lk, "gemini") && (strings.Contains(lk, "auth") || strings.Contains(lk, "account") || strings.Contains(lk, "login")):
		return 65
	case strings.Contains(lk, "cloudcode") && (strings.Contains(lk, "auth") || strings.Contains(lk, "account") || strings.Contains(lk, "login")):
		return 60
	default:
		return 0
	}
}

func extractHintFromVSCDBValue(key, rawVal string) LocalAccountHint {
	val := strings.TrimSpace(rawVal)
	if val == "" {
		return LocalAccountHint{}
	}

	lk := strings.ToLower(strings.TrimSpace(key))
	if lk == "lastloginisgcptos" || strings.HasSuffix(lk, "isgcptos") || strings.HasSuffix(lk, "is_gcp_tos") {
		if strings.EqualFold(val, "true") || val == "1" {
			return LocalAccountHint{IsGcpTos: true}
		}
		return LocalAccountHint{}
	}

	// Unwrap JSON-encoded string (e.g. "\"{\\\"email\\\":...}\"").
	for depth := 0; depth < 3; depth++ {
		if len(val) >= 2 && val[0] == '"' && val[len(val)-1] == '"' {
			var unwrapped string
			if err := json.Unmarshal([]byte(val), &unwrapped); err == nil {
				val = strings.TrimSpace(unwrapped)
				continue
			}
		}
		break
	}

	// 1. Try JSON object or array payload.
	if len(val) > 0 && (val[0] == '{' || val[0] == '[') {
		var parsed any
		if err := json.Unmarshal([]byte(val), &parsed); err == nil {
			// For the broad google.google-antigravity extension storage blob, only trust explicit
			// login/onboarding keys so arbitrary telemetry/support "email" fields are never picked.
			strictOnboardingOnly := lk == "google.google-antigravity"
			return extractHintRecursive(parsed, 0, strictOnboardingOnly)
		}
	}

	// 2. Try OAuth / JWT token payload.
	if h := ParseOAuthTokenHintBytes([]byte(val)); h.Email != "" || h.IsGcpTos {
		return h
	}

	// 3. Plain email value for dedicated email keys.
	if strings.Contains(val, "@") && !strings.ContainsAny(val, " \t\r\n") && strings.Contains(lk, "email") {
		return LocalAccountHint{Email: strings.ToLower(val)}
	}

	return LocalAccountHint{}
}

func extractHintRecursive(v any, depth int, strictOnboardingOnly bool) LocalAccountHint {
	if depth > 6 || v == nil {
		return LocalAccountHint{}
	}
	var hint LocalAccountHint
	emailKeys := []string{
		"agy.onboarding.lastLoginUsername",
		"lastLoginUsername",
		"last_login_username",
		"lastLoginEmail",
		"last_login_email",
	}
	if !strictOnboardingOnly {
		emailKeys = append(emailKeys, "email", "userEmail", "user_email", "accountEmail", "account_email", "id_token_email", "idTokenEmail")
	}

	switch t := v.(type) {
	case map[string]any:
		// Check direct fields first.
		for _, k := range emailKeys {
			if s, ok := asNonEmptyString(t[k]); ok && strings.Contains(s, "@") && !strings.ContainsAny(s, " \t\r\n") {
				hint.Email = strings.ToLower(s)
				break
			}
		}
		if b, ok := extractBool(t, "agy.onboarding.lastLoginIsGcpTos", "lastLoginIsGcpTos", "last_login_is_gcp_tos", "isGcpTos", "is_gcp_tos", "gcpTos", "gcp_tos", "is_gcp_tos_account"); ok && b {
			hint.IsGcpTos = true
		}
		if !strictOnboardingOnly {
			for _, k := range []string{"id_token", "idToken"} {
				if s, ok := asNonEmptyString(t[k]); ok {
					jh := extractHintFromJWT(s)
					if hint.Email == "" && jh.Email != "" {
						hint.Email = jh.Email
					}
					if jh.IsGcpTos {
						hint.IsGcpTos = true
					}
				}
			}
		}
		// Recurse deterministically into nested objects/arrays.
		keys := make([]string, 0, len(t))
		for k := range t {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			sub := extractHintRecursive(t[k], depth+1, strictOnboardingOnly)
			if hint.Email == "" && sub.Email != "" {
				hint.Email = sub.Email
			}
			if sub.IsGcpTos {
				hint.IsGcpTos = true
			}
		}
	case []any:
		for _, elem := range t {
			sub := extractHintRecursive(elem, depth+1, strictOnboardingOnly)
			if hint.Email == "" && sub.Email != "" {
				hint.Email = sub.Email
			}
			if sub.IsGcpTos {
				hint.IsGcpTos = true
			}
		}
	}
	return hint
}
