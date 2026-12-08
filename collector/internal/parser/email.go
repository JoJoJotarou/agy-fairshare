package parser

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"strings"
)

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
	return ParseAppStorageHintBytes(raw), nil
}

// ParseAppStorageHintBytes parses app_storage.json bytes strictly in memory.
func ParseAppStorageHintBytes(raw []byte) LocalAccountHint {
	var root map[string]any
	if err := json.Unmarshal(raw, &root); err != nil {
		return LocalAccountHint{}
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
			for _, k := range []string{"lastLoginEmail", "last_login_email", "email", "userEmail", "user_email", "accountEmail"} {
				if s, ok := asNonEmptyString(m[k]); ok && strings.Contains(s, "@") {
					hint.Email = strings.ToLower(s)
					break
				}
			}
		}
		if !hint.IsGcpTos {
			if b, ok := extractBool(m, "lastLoginIsGcpTos", "last_login_is_gcp_tos", "isGcpTos", "is_gcp_tos", "gcpTos"); ok && b {
				hint.IsGcpTos = true
			}
		}
	}
	return hint
}

// ReadOAuthTokenEmail reads Antigravity CLI / T3 OAuth token files
// (antigravity-oauth-token, jetski-standalone-oauth-token) purely in memory to extract
// the account email hint. Supports plain JSON, go-keyring-base64:<b64>, and raw JWT payloads.
func ReadOAuthTokenEmail(path string) (string, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	return ParseOAuthTokenEmailBytes(raw), nil
}

// ParseOAuthTokenEmailBytes extracts an email address from OAuth token bytes strictly in memory.
func ParseOAuthTokenEmailBytes(raw []byte) string {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return ""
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
		if email := extractEmailFromOAuthMap(obj); email != "" {
			return email
		}
	}

	// 2. Fallback: raw JWT string directly.
	if email := extractEmailFromJWT(trimmed); email != "" {
		return email
	}

	return ""
}

func extractEmailFromOAuthMap(obj map[string]any) string {
	containers := []map[string]any{obj}
	for _, sub := range []string{"token", "credentials", "auth", "user", "account"} {
		if m, ok := asMap(obj[sub]); ok {
			containers = append(containers, m)
		}
	}

	for _, m := range containers {
		for _, k := range []string{"id_token_email", "idTokenEmail", "email", "user_email", "userEmail", "account_email", "accountEmail"} {
			if s, ok := asNonEmptyString(m[k]); ok && strings.Contains(s, "@") {
				return strings.ToLower(s)
			}
		}
		for _, k := range []string{"id_token", "idToken"} {
			if s, ok := asNonEmptyString(m[k]); ok {
				if email := extractEmailFromJWT(s); email != "" {
					return email
				}
			}
		}
	}
	return ""
}

func extractEmailFromJWT(jwt string) string {
	parts := strings.Split(strings.TrimSpace(jwt), ".")
	if len(parts) != 3 {
		return ""
	}
	payloadBytes, err := decodeFlexibleBase64(parts[1])
	if err != nil {
		return ""
	}
	var claims map[string]any
	if err := json.Unmarshal(payloadBytes, &claims); err != nil {
		return ""
	}
	if s, ok := asNonEmptyString(claims["email"]); ok && strings.Contains(s, "@") {
		return strings.ToLower(s)
	}
	return ""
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
