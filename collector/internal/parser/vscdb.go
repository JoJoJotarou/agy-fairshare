package parser

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sort"
	"strings"
)

var sqliteMagic = []byte("SQLite format 3\x00")

const (
	sqliteWALMagicLE = 0x377f0682
	sqliteWALMagicBE = 0x377f0683
)

// ReadIDEVSCDBHint reads Antigravity IDE's state.vscdb (SQLite3 ItemTable, with optional -wal
// committed-frame overlay) or JSON purely in Go with zero CGO to extract the logged-in Google
// account email and GCP ToS flag.
// Returns ErrMalformedAccountFile on torn/truncated SQLite headers, malformed JSON, or mid-write
// WAL states so callers treat it as transient rather than "not logged in".
func ReadIDEVSCDBHint(path string) (LocalAccountHint, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return LocalAccountHint{}, err
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return LocalAccountHint{}, nil
	}

	// If SQLite binary has a sibling -wal file, overlay any committed WAL frames purely in memory.
	walActivePending := false
	if len(raw) >= 16 && bytes.Equal(raw[:16], sqliteMagic) {
		walRaw, walErr := os.ReadFile(path + "-wal")
		if walErr != nil && !errors.Is(walErr, os.ErrNotExist) {
			return LocalAccountHint{}, walErr
		}
		if walErr == nil && len(walRaw) > 0 {
			merged, pending, ok := applySQLiteWAL(raw, walRaw)
			if !ok {
				return LocalAccountHint{}, fmt.Errorf("%w: unreadable or torn sqlite wal", ErrMalformedAccountFile)
			}
			raw = merged
			walActivePending = pending
		}
	}

	hint, err := parseIDEVSCDBHintBytesStrict(raw)
	if err != nil {
		return LocalAccountHint{}, err
	}
	if walActivePending && hint.Email == "" && !hint.IsGcpTos {
		return LocalAccountHint{}, fmt.Errorf("%w: sqlite wal transaction in progress", ErrMalformedAccountFile)
	}
	return hint, nil
}

// ParseIDEVSCDBHintBytes parses state.vscdb (SQLite3 binary) or JSON bytes strictly in memory.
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
	if bytes.HasPrefix(raw, sqliteMagic) || (len(raw) < len(sqliteMagic) && bytes.HasPrefix(sqliteMagic, raw)) {
		items, err := extractSQLiteKeyValuesStrict(raw)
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

// applySQLiteWAL overlays committed frames from a SQLite WAL buffer onto a copy of raw.
// Returns (mergedBytes, hasUncommittedPendingFrames, headerValid).
func applySQLiteWAL(raw, wal []byte) ([]byte, bool, bool) {
	if len(raw) < 100 || !bytes.Equal(raw[:16], sqliteMagic) {
		return raw, false, false
	}
	if len(wal) < 32 {
		// Partially created WAL header mid-write.
		return raw, true, true
	}
	magic := binary.BigEndian.Uint32(wal[0:4])
	if magic != sqliteWALMagicLE && magic != sqliteWALMagicBE {
		return raw, false, false
	}
	walPageSize := int(binary.BigEndian.Uint32(wal[8:12]))
	dbPageSize := int(binary.BigEndian.Uint16(raw[16:18]))
	if dbPageSize == 1 {
		dbPageSize = 65536
	}
	if walPageSize != dbPageSize || walPageSize < 512 || (walPageSize&(walPageSize-1)) != 0 {
		return raw, false, false
	}
	salt1 := binary.BigEndian.Uint32(wal[16:20])
	salt2 := binary.BigEndian.Uint32(wal[20:24])

	frameSize := 24 + walPageSize
	committed := make(map[int][]byte)
	pending := make(map[int][]byte)
	committedDBSize := 0

	off := 32
	for off+frameSize <= len(wal) {
		hdr := wal[off : off+24]
		pageNum := int(binary.BigEndian.Uint32(hdr[0:4]))
		dbSize := int(binary.BigEndian.Uint32(hdr[4:8]))
		fSalt1 := binary.BigEndian.Uint32(hdr[8:12])
		fSalt2 := binary.BigEndian.Uint32(hdr[12:16])
		if fSalt1 != salt1 || fSalt2 != salt2 {
			break
		}
		if pageNum <= 0 || pageNum > 1<<20 {
			return raw, false, false
		}
		pageData := wal[off+24 : off+frameSize]
		pending[pageNum] = pageData
		if dbSize > 0 {
			for pNum, pBytes := range pending {
				committed[pNum] = pBytes
			}
			committedDBSize = dbSize
			pending = make(map[int][]byte)
		}
		off += frameSize
	}

	hasPending := len(pending) > 0 || (len(wal)-off) > 0
	if len(committed) == 0 {
		return raw, hasPending, true
	}

	numPages := len(raw) / walPageSize
	if committedDBSize > 0 {
		numPages = committedDBSize
	}
	for pNum := range committed {
		if pNum > numPages {
			numPages = pNum
		}
	}
	// Guard against absurdly large DB allocation from malformed WAL metadata.
	if numPages <= 0 || numPages*walPageSize > 256<<20 {
		return raw, false, false
	}

	merged := make([]byte, numPages*walPageSize)
	copyLen := len(raw)
	if copyLen > len(merged) {
		copyLen = len(merged)
	}
	copy(merged[:copyLen], raw[:copyLen])
	for pNum, pBytes := range committed {
		if pNum >= 1 && pNum <= numPages {
			dstOff := (pNum - 1) * walPageSize
			copy(merged[dstOff:dstOff+walPageSize], pBytes)
		}
	}
	return merged, hasPending, true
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

	var hint LocalAccountHint
	for _, c := range candidates {
		h := extractHintFromVSCDBValue(c.key, c.val)
		if hint.Email == "" && h.Email != "" {
			hint.Email = h.Email
		}
		if h.IsGcpTos {
			hint.IsGcpTos = true
		}
		if hint.Email != "" && hint.IsGcpTos {
			break
		}
	}
	return hint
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
	case strings.Contains(lk, "google") && (strings.Contains(lk, "auth") || strings.Contains(lk, "account") || strings.Contains(lk, "login")):
		return 70
	case strings.Contains(lk, "gemini") && (strings.Contains(lk, "auth") || strings.Contains(lk, "account") || strings.Contains(lk, "login")):
		return 65
	case strings.Contains(lk, "cloudcode") && (strings.Contains(lk, "auth") || strings.Contains(lk, "account") || strings.Contains(lk, "login")):
		return 60
	case lk == "lastloginemail" || lk == "lastloginisgcptos":
		return 80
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

// extractSQLiteKeyValues walks all table B-tree leaf pages (type 0x0d) in a SQLite3
// database binary and extracts 2-column (TEXT/BLOB key, TEXT/BLOB value) rows such as
// VS Code's ItemTable(key, value), with full overflow page support and zero CGO.
func extractSQLiteKeyValues(raw []byte) map[string]string {
	items, err := extractSQLiteKeyValuesStrict(raw)
	if err != nil {
		return nil
	}
	return items
}

func extractSQLiteKeyValuesStrict(raw []byte) (map[string]string, error) {
	if len(raw) < 100 || !bytes.Equal(raw[:16], sqliteMagic) {
		return nil, fmt.Errorf("%w: truncated sqlite3 header", ErrMalformedAccountFile)
	}

	pageSize := int(binary.BigEndian.Uint16(raw[16:18]))
	if pageSize == 1 {
		pageSize = 65536
	}
	if pageSize < 512 || (pageSize&(pageSize-1)) != 0 {
		return nil, fmt.Errorf("%w: invalid sqlite3 page size %d", ErrMalformedAccountFile, pageSize)
	}
	reserved := int(raw[20])
	usableSize := pageSize - reserved
	if usableSize < 480 {
		return nil, fmt.Errorf("%w: invalid sqlite3 usable size %d", ErrMalformedAccountFile, usableSize)
	}

	if len(raw) < pageSize || len(raw)%pageSize != 0 {
		return nil, fmt.Errorf("%w: truncated sqlite3 file (%d bytes, pageSize %d)", ErrMalformedAccountFile, len(raw), pageSize)
	}
	numPages := len(raw) / pageSize
	declaredPages := int(binary.BigEndian.Uint32(raw[28:32]))
	if declaredPages > 0 && numPages < declaredPages {
		return nil, fmt.Errorf("%w: sqlite3 file shorter than header page count (%d < %d)", ErrMalformedAccountFile, numPages, declaredPages)
	}

	items := make(map[string]string)

	for pageNum := 1; pageNum <= numPages; pageNum++ {
		pageStart := (pageNum - 1) * pageSize
		page := raw[pageStart : pageStart+pageSize]

		hdrOff := 0
		if pageNum == 1 {
			hdrOff = 100
		}
		if hdrOff+8 > len(page) {
			continue
		}
		// 0x0d = table B-tree leaf page.
		if page[hdrOff] != 0x0d {
			continue
		}

		cellCount := int(binary.BigEndian.Uint16(page[hdrOff+3 : hdrOff+5]))
		cellPtrStart := hdrOff + 8
		if cellPtrStart+cellCount*2 > usableSize {
			continue
		}

		for i := 0; i < cellCount; i++ {
			cellOff := int(binary.BigEndian.Uint16(page[cellPtrStart+i*2 : cellPtrStart+i*2+2]))
			if cellOff < hdrOff+8 || cellOff >= usableSize {
				continue
			}

			payloadSizeU64, n1 := readSQLiteVarint(page[cellOff:usableSize])
			if n1 <= 0 || payloadSizeU64 == 0 || payloadSizeU64 > 16<<20 {
				continue
			}
			_, n2 := readSQLiteVarint(page[cellOff+n1 : usableSize])
			if n2 <= 0 {
				continue
			}

			payloadStart := cellOff + n1 + n2
			payloadSize := int(payloadSizeU64)
			payload := readSQLiteTablePayload(raw, page, payloadStart, payloadSize, pageSize, usableSize, numPages)
			if len(payload) == 0 {
				continue
			}

			k, v, ok := decodeSQLiteKeyValueRecord(payload)
			if ok && k != "" {
				items[k] = v
			}
		}
	}

	return items, nil
}

func readSQLiteTablePayload(raw, page []byte, localStart, payloadSize, pageSize, usableSize, numPages int) []byte {
	x := usableSize - 35
	if payloadSize <= x {
		if localStart+payloadSize > usableSize {
			return nil
		}
		return page[localStart : localStart+payloadSize]
	}

	m := ((usableSize - 12) * 32 / 255) - 23
	k := m + ((payloadSize - m) % (usableSize - 4))
	localSize := m
	if k <= x {
		localSize = k
	}
	if localSize < 0 || localStart+localSize+4 > usableSize {
		return nil
	}

	out := make([]byte, 0, payloadSize)
	out = append(out, page[localStart:localStart+localSize]...)
	nextPage := int(binary.BigEndian.Uint32(page[localStart+localSize : localStart+localSize+4]))

	visited := make(map[int]struct{})
	for len(out) < payloadSize && nextPage >= 1 && nextPage <= numPages {
		if _, seen := visited[nextPage]; seen {
			return nil // guard against cyclic overflow pointers
		}
		visited[nextPage] = struct{}{}

		opStart := (nextPage - 1) * pageSize
		op := raw[opStart : opStart+usableSize]
		if len(op) < 4 {
			return nil
		}
		nextPage = int(binary.BigEndian.Uint32(op[0:4]))
		chunk := usableSize - 4
		rem := payloadSize - len(out)
		if chunk > rem {
			chunk = rem
		}
		out = append(out, op[4:4+chunk]...)
	}

	if len(out) != payloadSize {
		return nil
	}
	return out
}

func decodeSQLiteKeyValueRecord(payload []byte) (string, string, bool) {
	hdrSizeU64, n := readSQLiteVarint(payload)
	if n <= 0 {
		return "", "", false
	}
	hdrSize := int(hdrSizeU64)
	if hdrSize < n || hdrSize > len(payload) {
		return "", "", false
	}

	var serialTypes []uint64
	pos := n
	for pos < hdrSize {
		st, sn := readSQLiteVarint(payload[pos:hdrSize])
		if sn <= 0 {
			return "", "", false
		}
		serialTypes = append(serialTypes, st)
		pos += sn
	}
	if len(serialTypes) != 2 {
		return "", "", false
	}

	bodyPos := hdrSize
	cols := make([][]byte, 2)
	for i, st := range serialTypes {
		colLen, isTextOrBlob := sqliteSerialTypeLen(st)
		if !isTextOrBlob {
			return "", "", false
		}
		if bodyPos+colLen > len(payload) {
			return "", "", false
		}
		cols[i] = payload[bodyPos : bodyPos+colLen]
		bodyPos += colLen
	}
	return string(cols[0]), string(cols[1]), true
}

func sqliteSerialTypeLen(st uint64) (int, bool) {
	if st >= 12 {
		if st%2 == 0 {
			return int((st - 12) / 2), true // BLOB
		}
		return int((st - 13) / 2), true // TEXT
	}
	return 0, false
}

func readSQLiteVarint(b []byte) (uint64, int) {
	var v uint64
	for i := 0; i < 9 && i < len(b); i++ {
		c := b[i]
		if i == 8 {
			v = (v << 8) | uint64(c)
			return v, 9
		}
		v = (v << 7) | uint64(c&0x7f)
		if c&0x80 == 0 {
			return v, i + 1
		}
	}
	return 0, 0
}
