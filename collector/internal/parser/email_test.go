package parser

import (
	"encoding/base64"
	"encoding/binary"
	"os"
	"path/filepath"
	"testing"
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
