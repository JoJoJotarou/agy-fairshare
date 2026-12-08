package parser

import (
	"encoding/base64"
	"testing"
)

func TestParseAppStorageHintBytes(t *testing.T) {
	raw := `{"lastLoginEmail": "Alice@Gmail.com", "lastLoginIsGcpTos": true}`
	hint := ParseAppStorageHintBytes([]byte(raw))
	if hint.Email != "alice@gmail.com" || !hint.IsGcpTos {
		t.Fatalf("unexpected hint: %+v", hint)
	}
}

func TestParseOAuthTokenEmailBytes(t *testing.T) {
	// 1. Plain JSON with id_token_email
	if got := ParseOAuthTokenEmailBytes([]byte(`{"id_token_email":"Bob@Gmail.com"}`)); got != "bob@gmail.com" {
		t.Fatalf("expected bob@gmail.com, got %q", got)
	}

	// 2. go-keyring-base64:<encoded json>
	inner := `{"id_token_email":"Carol@Gmail.com","access_token":"secret"}`
	encoded := "go-keyring-base64:" + base64.StdEncoding.EncodeToString([]byte(inner))
	if got := ParseOAuthTokenEmailBytes([]byte(encoded)); got != "carol@gmail.com" {
		t.Fatalf("expected carol@gmail.com from go-keyring-base64, got %q", got)
	}

	// 3. JWT inside id_token field
	hdr := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256"}`))
	payload := base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"123","email":"Dave@Gmail.com"}`))
	jwt := hdr + "." + payload + ".sig"
	if got := ParseOAuthTokenEmailBytes([]byte(`{"id_token":"` + jwt + `"}`)); got != "dave@gmail.com" {
		t.Fatalf("expected dave@gmail.com from JWT, got %q", got)
	}
}
