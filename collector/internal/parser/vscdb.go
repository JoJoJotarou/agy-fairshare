package parser

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"os"
	"sort"
	"strings"
)

var sqliteMagic = []byte("SQLite format 3\x00")

// ReadIDEVSCDBHint reads Antigravity IDE's state.vscdb (SQLite3 ItemTable) or JSON
// purely in Go with zero CGO to extract the logged-in Google account email and GCP ToS flag.
// If the file is missing, unreadable, or contains no recognizable account entry, it returns
// an empty LocalAccountHint (never falling back to App or CLI credentials).
func ReadIDEVSCDBHint(path string) (LocalAccountHint, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return LocalAccountHint{}, err
	}
	return ParseIDEVSCDBHintBytes(raw), nil
}

// ParseIDEVSCDBHintBytes parses state.vscdb (SQLite3 binary) or JSON bytes strictly in memory.
func ParseIDEVSCDBHintBytes(raw []byte) LocalAccountHint {
	if len(raw) == 0 {
		return LocalAccountHint{}
	}

	// 1. SQLite3 binary format (VS Code / Antigravity IDE state.vscdb ItemTable).
	if len(raw) >= 100 && bytes.Equal(raw[:16], sqliteMagic) {
		items := extractSQLiteKeyValues(raw)
		return extractHintFromVSCDBItems(items)
	}

	// 2. Plain JSON fallback (e.g., exported ItemTable JSON or flat auth JSON).
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) > 0 && trimmed[0] == '{' {
		if h := ParseAppStorageHintBytes(trimmed); h.Email != "" || h.IsGcpTos {
			return h
		}
		var rawMap map[string]any
		if err := json.Unmarshal(trimmed, &rawMap); err == nil {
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
			return extractHintFromVSCDBItems(items)
		}
	}

	return LocalAccountHint{}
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
			return extractHintRecursive(parsed, 0)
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

func extractHintRecursive(v any, depth int) LocalAccountHint {
	if depth > 6 || v == nil {
		return LocalAccountHint{}
	}
	var hint LocalAccountHint
	switch t := v.(type) {
	case map[string]any:
		// Check direct fields first.
		for _, k := range []string{"lastLoginEmail", "last_login_email", "email", "userEmail", "user_email", "accountEmail", "account_email", "id_token_email", "idTokenEmail"} {
			if s, ok := asNonEmptyString(t[k]); ok && strings.Contains(s, "@") && !strings.ContainsAny(s, " \t\r\n") {
				hint.Email = strings.ToLower(s)
				break
			}
		}
		if b, ok := extractBool(t, "lastLoginIsGcpTos", "last_login_is_gcp_tos", "isGcpTos", "is_gcp_tos", "gcpTos", "gcp_tos", "is_gcp_tos_account"); ok && b {
			hint.IsGcpTos = true
		}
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
		// Recurse deterministically into nested objects/arrays.
		keys := make([]string, 0, len(t))
		for k := range t {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			sub := extractHintRecursive(t[k], depth+1)
			if hint.Email == "" && sub.Email != "" {
				hint.Email = sub.Email
			}
			if sub.IsGcpTos {
				hint.IsGcpTos = true
			}
		}
	case []any:
		for _, elem := range t {
			sub := extractHintRecursive(elem, depth+1)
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
	if len(raw) < 100 || !bytes.Equal(raw[:16], sqliteMagic) {
		return nil
	}

	pageSize := int(binary.BigEndian.Uint16(raw[16:18]))
	if pageSize == 1 {
		pageSize = 65536
	}
	if pageSize < 512 || (pageSize&(pageSize-1)) != 0 {
		return nil
	}
	reserved := int(raw[20])
	usableSize := pageSize - reserved
	if usableSize < 480 {
		return nil
	}

	numPages := len(raw) / pageSize
	if numPages <= 0 {
		return nil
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

	return items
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
