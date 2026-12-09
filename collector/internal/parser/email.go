package parser

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
)

// ErrMalformedAccountFile is returned when a non-empty local account hint file fails JSON parsing.
var ErrMalformedAccountFile = errors.New("malformed account hint file")

// LocalAccountHint is strictly in-memory and MUST NEVER be logged or uploaded to Hub.
type LocalAccountHint struct {
	Email    string
	IsGcpTos bool
}

// ReadAppStorageHint reads Antigravity's local app_storage.json in memory to determine
// the currently logged-in account email and whether it is a GCP ToS enterprise account.
func ReadAppStorageHint(path string) (LocalAccountHint, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return LocalAccountHint{}, err
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return LocalAccountHint{}, nil
	}
	hint, err := parseAppStorageHintBytes(raw)
	if err != nil {
		return LocalAccountHint{}, fmt.Errorf("%w: %v", ErrMalformedAccountFile, err)
	}
	return hint, nil
}

// ParseAppStorageHintBytes parses app_storage.json bytes strictly in memory.
func ParseAppStorageHintBytes(raw []byte) LocalAccountHint {
	hint, err := parseAppStorageHintBytes(raw)
	if err != nil {
		return LocalAccountHint{}
	}
	return hint
}

func parseAppStorageHintBytes(raw []byte) (LocalAccountHint, error) {
	var root map[string]any
	if err := json.Unmarshal(raw, &root); err != nil {
		return LocalAccountHint{}, err
	}

	var hint LocalAccountHint
	containers := []map[string]any{root}
	for _, sub := range []string{"account", "auth", "user", "login", "session"} {
		if m, ok := asMap(root[sub]); ok {
			containers = append(containers, m)
		}
	}

	for _, m := range containers {
		if hint.Email == "" {
			for _, k := range []string{
				"agy.onboarding.lastLoginUsername",
				"lastLoginEmail",
				"last_login_email",
				"lastLoginUsername",
				"last_login_username",
				"email",
				"userEmail",
				"user_email",
				"accountEmail",
				"account_email",
			} {
				if s, ok := asNonEmptyString(m[k]); ok && strings.Contains(s, "@") {
					hint.Email = strings.ToLower(s)
					break
				}
			}
		}
		if !hint.IsGcpTos {
			if b, ok := extractBool(
				m,
				"agy.onboarding.lastLoginIsGcpTos",
				"lastLoginIsGcpTos",
				"last_login_is_gcp_tos",
				"isGcpTos",
				"is_gcp_tos",
				"gcpTos",
				"gcp_tos",
			); ok && b {
				hint.IsGcpTos = true
			}
		}
	}
	return hint, nil
}

// ReadOAuthTokenHint reads Antigravity CLI / T3 OAuth token files
// (antigravity-oauth-token, jetski-standalone-oauth-token) purely in memory to extract
// both the account email hint and GCP ToS enterprise flag when present.
func ReadOAuthTokenHint(path string) (LocalAccountHint, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return LocalAccountHint{}, err
	}
	return ParseOAuthTokenHintBytes(raw), nil
}

// ParseOAuthTokenHintBytes extracts email and GCP ToS status from OAuth token bytes strictly in memory.
func ParseOAuthTokenHintBytes(raw []byte) LocalAccountHint {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return LocalAccountHint{}
	}

	// Support go-keyring-base64:<payload> format used by Antigravity CLI / T3 Code.
	const keyringPrefix = "go-keyring-base64:"
	if strings.HasPrefix(trimmed, keyringPrefix) {
		encoded := strings.TrimSpace(strings.TrimPrefix(trimmed, keyringPrefix))
		if decoded, err := decodeFlexibleBase64(encoded); err == nil {
			trimmed = strings.TrimSpace(string(decoded))
		}
	}

	// 1. Try JSON payload.
	var obj map[string]any
	if err := json.Unmarshal([]byte(trimmed), &obj); err == nil {
		return extractHintFromOAuthMap(obj)
	}

	// 2. Fallback: raw JWT string directly.
	return extractHintFromJWT(trimmed)
}

// ReadOAuthTokenEmail reads Antigravity CLI / T3 OAuth token files purely in memory
// to extract the account email hint.
func ReadOAuthTokenEmail(path string) (string, error) {
	hint, err := ReadOAuthTokenHint(path)
	if err != nil {
		return "", err
	}
	return hint.Email, nil
}

// ParseOAuthTokenEmailBytes extracts an email address from OAuth token bytes strictly in memory.
func ParseOAuthTokenEmailBytes(raw []byte) string {
	return ParseOAuthTokenHintBytes(raw).Email
}

func extractHintFromOAuthMap(obj map[string]any) LocalAccountHint {
	var hint LocalAccountHint
	containers := []map[string]any{obj}
	for _, sub := range []string{"token", "credentials", "auth", "user", "account", "profile", "metadata"} {
		if m, ok := asMap(obj[sub]); ok {
			containers = append(containers, m)
		}
	}

	for _, m := range containers {
		if !hint.IsGcpTos {
			if b, ok := extractBool(m, "lastLoginIsGcpTos", "last_login_is_gcp_tos", "isGcpTos", "is_gcp_tos", "gcpTos", "gcp_tos", "is_gcp_tos_account"); ok && b {
				hint.IsGcpTos = true
			}
		}
		if hint.Email == "" {
			for _, k := range []string{"id_token_email", "idTokenEmail", "email", "user_email", "userEmail", "account_email", "accountEmail", "lastLoginEmail", "last_login_email"} {
				if s, ok := asNonEmptyString(m[k]); ok && strings.Contains(s, "@") {
					hint.Email = strings.ToLower(s)
					break
				}
			}
		}
		for _, k := range []string{"id_token", "idToken"} {
			if s, ok := asNonEmptyString(m[k]); ok {
				jwtHint := extractHintFromJWT(s)
				if hint.Email == "" && jwtHint.Email != "" {
					hint.Email = jwtHint.Email
				}
				if jwtHint.IsGcpTos {
					hint.IsGcpTos = true
				}
			}
		}
	}
	return hint
}

func extractHintFromJWT(jwt string) LocalAccountHint {
	parts := strings.Split(strings.TrimSpace(jwt), ".")
	if len(parts) != 3 {
		return LocalAccountHint{}
	}
	payloadBytes, err := decodeFlexibleBase64(parts[1])
	if err != nil {
		return LocalAccountHint{}
	}
	var claims map[string]any
	if err := json.Unmarshal(payloadBytes, &claims); err != nil {
		return LocalAccountHint{}
	}
	var hint LocalAccountHint
	if s, ok := asNonEmptyString(claims["email"]); ok && strings.Contains(s, "@") {
		hint.Email = strings.ToLower(s)
	}
	if b, ok := extractBool(claims, "is_gcp_tos", "isGcpTos", "gcp_tos", "gcpTos"); ok && b {
		hint.IsGcpTos = true
	}
	return hint
}

func decodeFlexibleBase64(s string) ([]byte, error) {
	if b, err := base64.StdEncoding.DecodeString(s); err == nil {
		return b, nil
	}
	if b, err := base64.RawStdEncoding.DecodeString(s); err == nil {
		return b, nil
	}
	if b, err := base64.RawURLEncoding.DecodeString(s); err == nil {
		return b, nil
	}
	return base64.URLEncoding.DecodeString(s)
}
