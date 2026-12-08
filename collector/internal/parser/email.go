package parser

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ErrMalformedAccountFile is returned when a non-empty local account hint file fails JSON parsing.
var ErrMalformedAccountFile = errors.New("malformed account hint file")

// LocalAccountHint is strictly in-memory and MUST NEVER be logged or uploaded to Hub.
type LocalAccountHint struct {
	Email    string
	IsGcpTos bool
}

// CLILogAuthState holds the latest login/switch/logout state extracted from Antigravity CLI logs.
type CLILogAuthState struct {
	Hint       LocalAccountHint
	LoggedOut  bool
	ObservedAt time.Time
	Found      bool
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

const (
	maxCLILogFullReadBytes = 4 << 20   // 4 MiB: read whole file directly
	cliLogHeadSampleBytes  = 512 << 10 // 512 KiB: capture startup applyAuthResult on huge logs
	cliLogTailSampleBytes  = 2 << 20   // 2 MiB: capture latest switches/logouts on huge logs
)

type cliLogDirCacheEntry struct {
	fingerprint string
	state       CLILogAuthState
}

var (
	cliLogCacheMu sync.Mutex
	cliLogCache   = make(map[string]cliLogDirCacheEntry)
)

// ReadCLILogAuthState inspects up to the 8 most recently modified regular cli-*.log files in logDir
// and returns the latest authentication login/switch/logout event across them.
// Reads are strictly size-bounded and memoized by directory stat fingerprint so repeated calls
// (e.g., 1s daemon ticks or PreInvocation hooks) incur minimal latency.
func ReadCLILogAuthState(logDir string) (CLILogAuthState, error) {
	entries, err := os.ReadDir(logDir)
	if err != nil {
		return CLILogAuthState{}, err
	}

	type logFileEntry struct {
		path    string
		name    string
		size    int64
		modTime time.Time
	}

	var files []logFileEntry
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasPrefix(name, "cli-") || !strings.HasSuffix(name, ".log") {
			continue
		}
		if entry.Type()&os.ModeType != 0 {
			continue
		}
		fullPath := filepath.Join(logDir, name)
		info, err := os.Lstat(fullPath)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		files = append(files, logFileEntry{
			path:    fullPath,
			name:    name,
			size:    info.Size(),
			modTime: info.ModTime(),
		})
	}

	sort.Slice(files, func(i, j int) bool {
		if !files[i].modTime.Equal(files[j].modTime) {
			return files[i].modTime.After(files[j].modTime)
		}
		return files[i].name > files[j].name
	})
	if len(files) > 8 {
		files = files[:8]
	}

	var fpBuilder strings.Builder
	for _, f := range files {
		fpBuilder.WriteString(f.name)
		fpBuilder.WriteByte(':')
		fpBuilder.WriteString(strconv.FormatInt(f.size, 10))
		fpBuilder.WriteByte(':')
		fpBuilder.WriteString(strconv.FormatInt(f.modTime.UnixNano(), 10))
		fpBuilder.WriteByte(';')
	}
	fingerprint := fpBuilder.String()
	cleanDir := filepath.Clean(logDir)

	cliLogCacheMu.Lock()
	if cached, ok := cliLogCache[cleanDir]; ok && cached.fingerprint == fingerprint {
		cliLogCacheMu.Unlock()
		return cached.state, nil
	}
	cliLogCacheMu.Unlock()

	var best CLILogAuthState
	// Process oldest-to-newest among the top 8 so ties break in favor of the newer file.
	for i := len(files) - 1; i >= 0; i-- {
		f := files[i]
		raw, err := readCLILogBounded(f.path, f.size)
		if err != nil {
			continue
		}
		year := extractCLILogYear(f.name, f.modTime)
		st := ParseCLILogAuthBytes(raw, year)
		if st.Found && (!best.Found || !st.ObservedAt.Before(best.ObservedAt)) {
			best = st
		}
	}

	cliLogCacheMu.Lock()
	if len(cliLogCache) > 64 {
		cliLogCache = make(map[string]cliLogDirCacheEntry)
	}
	cliLogCache[cleanDir] = cliLogDirCacheEntry{
		fingerprint: fingerprint,
		state:       best,
	}
	cliLogCacheMu.Unlock()

	return best, nil
}

func readCLILogBounded(path string, hintedSize int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	size := hintedSize
	if st, err := f.Stat(); err == nil {
		size = st.Size()
	}
	if size <= maxCLILogFullReadBytes {
		return io.ReadAll(io.LimitReader(f, maxCLILogFullReadBytes))
	}

	// For unusually large session logs (>4 MiB), sample head (startup login) + tail (latest switches/logout).
	head := make([]byte, cliLogHeadSampleBytes)
	nHead, err := io.ReadFull(f, head)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		return nil, err
	}
	head = head[:nHead]
	if lastNL := bytes.LastIndexByte(head, '\n'); lastNL >= 0 {
		head = head[:lastNL+1]
	}

	tailStart := size - cliLogTailSampleBytes
	if tailStart < int64(len(head)) {
		tailStart = int64(len(head))
	}
	if _, err := f.Seek(tailStart, io.SeekStart); err != nil {
		return head, nil
	}
	tail, err := io.ReadAll(io.LimitReader(f, cliLogTailSampleBytes+4096))
	if err != nil {
		return head, nil
	}
	if firstNL := bytes.IndexByte(tail, '\n'); firstNL >= 0 {
		tail = tail[firstNL+1:]
	}

	combined := make([]byte, 0, len(head)+1+len(tail))
	combined = append(combined, head...)
	if len(head) > 0 && head[len(head)-1] != '\n' {
		combined = append(combined, '\n')
	}
	combined = append(combined, tail...)
	return combined, nil
}

var (
	cliApplyAuthNeedle = []byte("applyAuthResult:")
	cliLogoutNeedle    = []byte("Logging out current user")
)

// ParseCLILogAuthBytes parses Antigravity CLI glog bytes for the latest applyAuthResult or logout event.
func ParseCLILogAuthBytes(raw []byte, year int) CLILogAuthState {
	if year <= 0 {
		year = time.Now().In(time.Local).Year()
	}

	var best CLILogAuthState
	curYear := year
	prevMonth := 0

	rem := raw
	for len(rem) > 0 {
		var lineBytes []byte
		if nl := bytes.IndexByte(rem, '\n'); nl >= 0 {
			lineBytes = rem[:nl]
			rem = rem[nl+1:]
		} else {
			lineBytes = rem
			rem = nil
		}

		// Track Dec->Jan year rollover across long-running log files even on non-auth lines.
		if len(lineBytes) >= 5 && (lineBytes[0] == 'I' || lineBytes[0] == 'W' || lineBytes[0] == 'E' || lineBytes[0] == 'F') && isAllDigitsBytes(lineBytes[1:5]) {
			mm := int(lineBytes[1]-'0')*10 + int(lineBytes[2]-'0')
			if mm >= 1 && mm <= 12 {
				if prevMonth == 12 && mm == 1 {
					curYear++
				}
				prevMonth = mm
			}
		}

		// Fast path: skip lines that do not contain auth events before parsing timestamps.
		hasApply := bytes.Contains(lineBytes, cliApplyAuthNeedle)
		hasLogout := !hasApply && bytes.Contains(lineBytes, cliLogoutNeedle)
		if !hasApply && !hasLogout {
			continue
		}

		line := strings.TrimSpace(string(lineBytes))
		ts, rest, ok := parseGlogLinePrefix(line, curYear)
		if !ok {
			continue
		}

		var cand CLILogAuthState
		if hasApply {
			idx := strings.Index(rest, "applyAuthResult:")
			if idx < 0 {
				continue
			}
			fields := rest[idx+len("applyAuthResult:"):]
			email := extractLogKV(fields, "email")
			if !strings.Contains(email, "@") {
				continue
			}
			authMethod := extractLogKV(fields, "authMethod")
			quotaProject := extractLogKV(fields, "quotaProject")
			isGcpTos := quotaProject != "" || isEnterpriseCLIAuthMethod(authMethod)
			cand = CLILogAuthState{
				Hint: LocalAccountHint{
					Email:    strings.ToLower(email),
					IsGcpTos: isGcpTos,
				},
				LoggedOut:  false,
				ObservedAt: ts,
				Found:      true,
			}
		} else {
			cand = CLILogAuthState{
				Hint:       LocalAccountHint{},
				LoggedOut:  true,
				ObservedAt: ts,
				Found:      true,
			}
		}

		if !best.Found || !cand.ObservedAt.Before(best.ObservedAt) {
			best = cand
		}
	}
	return best
}

func isEnterpriseCLIAuthMethod(method string) bool {
	m := strings.ToLower(strings.TrimSpace(method))
	if m == "" || m == "consumer" || m == "oauth" || m == "google" || m == "personal" {
		return false
	}
	for _, tok := range []string{"gcp", "enterprise", "cloud", "vertex", "service_account", "workload", "adc", "workspace", "corp"} {
		if strings.Contains(m, tok) {
			return true
		}
	}
	return false
}

func isAllDigitsBytes(b []byte) bool {
	if len(b) == 0 {
		return false
	}
	for _, c := range b {
		if c < '0' || c > '9' {
			return false
		}
	}
	return true
}

func extractCLILogYear(filename string, fallbackModTime time.Time) int {
	if strings.HasPrefix(filename, "cli-") {
		rest := strings.TrimPrefix(filename, "cli-")
		if len(rest) >= 8 && isAllDigits(rest[:8]) {
			if y, err := strconv.Atoi(rest[:4]); err == nil && y >= 1970 && y <= 9999 {
				return y
			}
		}
	}
	if !fallbackModTime.IsZero() {
		return fallbackModTime.In(time.Local).Year()
	}
	return time.Now().In(time.Local).Year()
}

func parseGlogLinePrefix(line string, year int) (time.Time, string, bool) {
	// Minimum glog timestamp prefix: [IWEF]MMDD HH:MM:SS.f (at least 17 chars; standard is 21 chars for .ffffff)
	if len(line) < 17 {
		return time.Time{}, "", false
	}
	switch line[0] {
	case 'I', 'W', 'E', 'F':
	default:
		return time.Time{}, "", false
	}
	mmdd := line[1:5]
	if !isAllDigits(mmdd) || line[5] != ' ' {
		return time.Time{}, "", false
	}
	end := 6
	for end < len(line) && line[end] != ' ' && line[end] != '\t' {
		end++
	}
	timePart := line[6:end]
	if len(timePart) < 10 || timePart[2] != ':' || timePart[5] != ':' || timePart[8] != '.' {
		return time.Time{}, "", false
	}
	if !isAllDigits(timePart[0:2]) || !isAllDigits(timePart[3:5]) || !isAllDigits(timePart[6:8]) || !isAllDigits(timePart[9:]) {
		return time.Time{}, "", false
	}
	// glog timestamps are emitted in the host's local timezone.
	ts, err := time.ParseInLocation("20060102 15:04:05.999999999", fmt.Sprintf("%04d%s %s", year, mmdd, timePart), time.Local)
	if err != nil {
		return time.Time{}, "", false
	}
	return ts.UTC(), line[end:], true
}

func extractLogKV(fields, key string) string {
	needle := key + "="
	pos := 0
	for pos < len(fields) {
		idx := strings.Index(fields[pos:], needle)
		if idx < 0 {
			return ""
		}
		absIdx := pos + idx
		if absIdx > 0 {
			prev := fields[absIdx-1]
			if prev != ' ' && prev != '\t' && prev != ',' && prev != ';' {
				pos = absIdx + 1
				continue
			}
		}
		valStart := absIdx + len(needle)
		end := valStart
		for end < len(fields) && fields[end] != ',' && fields[end] != ' ' && fields[end] != '\t' && fields[end] != '\r' && fields[end] != '\n' {
			end++
		}
		val := fields[valStart:end]
		if len(val) >= 2 && val[0] == val[len(val)-1] && (val[0] == '"' || val[0] == '\'') {
			val = val[1 : len(val)-1]
		}
		return val
	}
	return ""
}

func isAllDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}
