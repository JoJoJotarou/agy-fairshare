package parser

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
)

// ErrUnverifiedAccount is returned when attempting to build a QuotaAnchorBatch
// without local account verification passing first.
var ErrUnverifiedAccount = errors.New("account not verified against local group allowlist")

// ParsedQuotaSnapshot holds raw parsed quota windows prior to local account verification.
type ParsedQuotaSnapshot struct {
	InstanceID   string
	AccountEmail string
	IsGcpTos     bool
	ObservedAt   time.Time
	Source       string // "t3_cache" or "agy_cli"
	Anchors      []model.QuotaAnchorItem
}

// ParseT3CacheFile reads a T3 Code provider limits cache file (~/.t3/caches/<id>.json)
// without spawning any subprocesses.
func ParseT3CacheFile(path string) (*ParsedQuotaSnapshot, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read t3 cache %q: %w", path, err)
	}
	fallbackTime := time.Now().UTC()
	if st, err := os.Stat(path); err == nil {
		fallbackTime = st.ModTime().UTC()
	}
	base := strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
	return ParseT3CacheBytes(raw, base, fallbackTime)
}

// ParseT3CacheBytes parses T3 Code cache JSON bytes into unverified quota anchor items,
// preserving full IEEE-754 float64 precision (e.g., 100 - 4.474377632141113 = 95.52562236785889).
// Malformed non-null timestamps, out-of-range percentages (<0 or >100), and conflicting
// duplicate window observations are strictly rejected with errors.
func ParseT3CacheBytes(data []byte, fallbackInstanceID string, fallbackObservedAt time.Time) (*ParsedQuotaSnapshot, error) {
	var root map[string]any
	if err := json.Unmarshal(data, &root); err != nil {
		return nil, fmt.Errorf("parse t3 cache json: %w", err)
	}

	snap := &ParsedQuotaSnapshot{
		InstanceID: fallbackInstanceID,
		ObservedAt: fallbackObservedAt.UTC(),
		Source:     "t3_cache",
	}

	// Extract metadata from top-level or nested wrapper.
	namedContainers := unwrapAnchorContainersNamed(root)
	containers := make([]map[string]any, 0, len(namedContainers))
	observedPrio := 0
	for _, nc := range namedContainers {
		m := nc.m
		containers = append(containers, m)
		if snap.InstanceID == "" || snap.InstanceID == fallbackInstanceID {
			for _, k := range []string{"instanceId", "instance_id", "providerInstanceId", "provider_instance_id"} {
				if s, ok := asNonEmptyString(m[k]); ok {
					snap.InstanceID = s
					break
				}
			}
		}
		if snap.AccountEmail == "" {
			for _, k := range []string{"accountEmail", "account_email", "email", "userEmail", "user_email"} {
				if s, ok := asNonEmptyString(m[k]); ok {
					snap.AccountEmail = strings.ToLower(s)
					break
				}
			}
		}
		if b, ok := extractBool(m, "isGcpTos", "is_gcp_tos", "lastLoginIsGcpTos", "gcpTos", "gcp_tos"); ok && b {
			snap.IsGcpTos = true
		}
		for _, k := range []string{"observedAt", "observed_at", "checkedAt", "checked_at", "fetchedAt", "fetched_at", "updatedAt", "updated_at", "timestamp", "cachedAt", "cached_at"} {
			if v, exists := m[k]; exists && v != nil {
				ts, ok := parseFlexibleTime(v)
				if !ok {
					return nil, fmt.Errorf("malformed %s timestamp in t3 cache: %v", k, v)
				}
				prio := anchorTimestampPriority(nc.name, k)
				if prio > observedPrio || (prio == observedPrio && ts.UTC().After(snap.ObservedAt)) {
					snap.ObservedAt = ts.UTC()
					observedPrio = prio
				}
				break
			}
		}
	}

	observedStr := snap.ObservedAt.UTC().Format("2006-01-02T15:04:05Z")
	anchors, err := extractAnchorItems(containers, "t3_cache", observedStr)
	if err != nil {
		return nil, err
	}
	if len(anchors) == 0 {
		return nil, errors.New("no valid quota windows found in t3 cache")
	}
	snap.Anchors = anchors
	return snap, nil
}

// ParseAgyUsageJSON parses stdout from `agy usage --json` into unverified quota anchor items.
// Malformed non-null timestamps, out-of-range percentages (<0 or >100), and conflicting
// duplicate window observations are strictly rejected with errors.
func ParseAgyUsageJSON(data []byte, observedAt time.Time) (*ParsedQuotaSnapshot, error) {
	var root map[string]any
	if err := json.Unmarshal(data, &root); err != nil {
		return nil, fmt.Errorf("parse agy usage json: %w", err)
	}
	if observedAt.IsZero() {
		observedAt = time.Now().UTC()
	}

	snap := &ParsedQuotaSnapshot{
		ObservedAt: observedAt.UTC(),
		Source:     "agy_cli",
	}

	namedContainers := unwrapAnchorContainersNamed(root)
	containers := make([]map[string]any, 0, len(namedContainers))
	observedPrio := 0
	for _, nc := range namedContainers {
		m := nc.m
		containers = append(containers, m)
		if snap.AccountEmail == "" {
			for _, k := range []string{"email", "accountEmail", "account_email", "user_email", "userEmail"} {
				if s, ok := asNonEmptyString(m[k]); ok {
					snap.AccountEmail = strings.ToLower(s)
					break
				}
			}
		}
		if b, ok := extractBool(m, "isGcpTos", "is_gcp_tos", "lastLoginIsGcpTos", "gcpTos", "gcp_tos"); ok && b {
			snap.IsGcpTos = true
		}
		for _, k := range []string{"observed_at", "observedAt", "timestamp", "fetched_at", "fetchedAt"} {
			if v, exists := m[k]; exists && v != nil {
				ts, ok := parseFlexibleTime(v)
				if !ok {
					return nil, fmt.Errorf("malformed %s timestamp in agy usage json: %v", k, v)
				}
				prio := anchorTimestampPriority(nc.name, k)
				if prio > observedPrio || (prio == observedPrio && ts.UTC().After(snap.ObservedAt)) {
					snap.ObservedAt = ts.UTC()
					observedPrio = prio
				}
				break
			}
		}
	}

	observedStr := snap.ObservedAt.UTC().Format("2006-01-02T15:04:05Z")
	anchors, err := extractAnchorItems(containers, "agy_cli", observedStr)
	if err != nil {
		return nil, err
	}
	if len(anchors) == 0 {
		return nil, errors.New("no valid quota windows found in agy usage json")
	}
	snap.Anchors = anchors
	return snap, nil
}

// BuildVerifiedAnchorBatch constructs a schema-compliant QuotaAnchorBatch ONLY when
// local account verification has succeeded (verified == true).
func BuildVerifiedAnchorBatch(snap *ParsedQuotaSnapshot, verified bool, logsFlushedUntil time.Time) (*model.QuotaAnchorBatch, error) {
	if !verified {
		return nil, ErrUnverifiedAccount
	}
	if snap == nil || len(snap.Anchors) == 0 {
		return nil, errors.New("empty quota snapshot")
	}
	if logsFlushedUntil.IsZero() {
		logsFlushedUntil = time.Now().UTC()
	}

	dedup := make(map[string]model.QuotaAnchorItem, 4)
	for _, item := range snap.Anchors {
		if (item.PoolID != "gemini" && item.PoolID != "3p") || (item.WindowType != "5h" && item.WindowType != "7d") {
			continue
		}
		if !isValidPct(item.RemainingPct) {
			return nil, fmt.Errorf("anchor %s:%s remaining_pct %.6f out of [0, 100] range", item.PoolID, item.WindowType, item.RemainingPct)
		}
		item.AccountVerified = true
		if item.Source != "t3_cache" && item.Source != "agy_cli" {
			item.Source = snap.Source
		}
		key := item.PoolID + ":" + item.WindowType
		if prev, exists := dedup[key]; exists {
			if anchorsConflict(prev, item) {
				return nil, fmt.Errorf("conflicting duplicate anchor for %s", key)
			}
			continue
		}
		dedup[key] = item
	}

	out := orderAnchorItems(dedup)
	if len(out) == 0 {
		return nil, errors.New("no valid (pool_id, window_type) anchors in snapshot")
	}

	return &model.QuotaAnchorBatch{
		SchemaVersion:    model.SchemaVersion,
		LogsFlushedUntil: logsFlushedUntil.UTC().Format("2006-01-02T15:04:05Z"),
		Anchors:          out,
	}, nil
}

// T3Instance represents an auto-discovered T3 Code Antigravity provider instance.
type T3Instance struct {
	InstanceID             string
	DisplayName            string
	BrainDir               string
	OAuthTokenPath         string
	CacheFilePath          string
	AccountEmail           string
	IsGcpTos               bool
	HasFileTokenStorageEnv bool
}

// T3DeploymentInfo captures T3 Code runtime mode signals from desktop-settings.json and settings.json
// so doctor and enroll can warn about WSL backends, pure remote clients, and linked environments.
type T3DeploymentInfo struct {
	WSLBackendEnabled     bool
	WSLOnly               bool
	WSLDistro             string
	LocalEnvironmentFalse bool
	LinkedEnvironmentsOn  bool
}

// InspectT3DeploymentMode reads optional desktop-settings.json and settings.json inside userdataDir.
// Missing or unreadable files are tolerated and simply yield zero-value flags.
func InspectT3DeploymentMode(userdataDir string) T3DeploymentInfo {
	var info T3DeploymentInfo
	if strings.TrimSpace(userdataDir) == "" {
		return info
	}

	if raw, err := os.ReadFile(filepath.Join(userdataDir, "desktop-settings.json")); err == nil {
		var ds map[string]any
		if json.Unmarshal(raw, &ds) == nil && ds != nil {
			if b, ok := ds["wslBackendEnabled"].(bool); ok {
				info.WSLBackendEnabled = b
			} else if mode, ok := asNonEmptyString(ds["wslMode"]); ok && strings.EqualFold(mode, "wsl") {
				info.WSLBackendEnabled = true
			}
			if b, ok := ds["wslOnly"].(bool); ok && b {
				info.WSLOnly = true
			}
			if d, ok := asNonEmptyString(ds["wslDistro"]); ok {
				info.WSLDistro = d
			}
			if b, ok := ds["localEnvironmentEnabled"].(bool); ok && !b {
				info.LocalEnvironmentFalse = true
			}
		}
	}

	if raw, err := os.ReadFile(filepath.Join(userdataDir, "settings.json")); err == nil {
		var s map[string]any
		if json.Unmarshal(raw, &s) == nil && s != nil {
			if b, ok := s["linkedEnvironmentsEnabled"].(bool); ok && b {
				info.LinkedEnvironmentsOn = true
			}
		}
	}

	return info
}

// DiscoverT3Instances reads <userdataDir>/settings.json and discovers eligible Antigravity
// provider instances, automatically excluding disabled, proxy, and API-key instances when
// skipProxyAndAPIKey is true. A disabled/proxy/API-key default "antigravity" entry in
// settings.json is NEVER re-added via directory fallback.
func DiscoverT3Instances(userdataDir, cachesDir string, skipProxyAndAPIKey bool) ([]T3Instance, error) {
	settingsPath := filepath.Join(userdataDir, "settings.json")
	raw, err := os.ReadFile(settingsPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}

	var parsed struct {
		ProviderInstances map[string]map[string]any `json:"providerInstances"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, fmt.Errorf("parse t3 settings.json: %w", err)
	}

	var instances []T3Instance
	configured := make(map[string]struct{}, len(parsed.ProviderInstances))
	for _, id := range slices.Sorted(maps.Keys(parsed.ProviderInstances)) {
		configured[id] = struct{}{}
		cfg := parsed.ProviderInstances[id]
		if cfg == nil {
			continue
		}
		driver, _ := asNonEmptyString(cfg["driver"])
		if !strings.EqualFold(driver, "antigravity") {
			continue
		}
		if enabled, ok := cfg["enabled"].(bool); ok && !enabled {
			continue
		}
		if skipProxyAndAPIKey && isProxyOrAPIKeyInstance(cfg) {
			continue
		}
		inst := buildT3Instance(userdataDir, cachesDir, id)
		if dn, ok := asNonEmptyString(cfg["displayName"]); ok {
			inst.DisplayName = dn
		} else {
			inst.DisplayName = id
		}
		inst.HasFileTokenStorageEnv = hasFileTokenStorageEnv(cfg["environment"])
		for _, k := range []string{"accountEmail", "account_email", "email", "userEmail", "user_email"} {
			if s, ok := asNonEmptyString(cfg[k]); ok && strings.Contains(s, "@") {
				inst.AccountEmail = strings.ToLower(s)
				break
			}
		}
		if b, ok := extractBool(cfg, "isGcpTos", "is_gcp_tos", "lastLoginIsGcpTos", "gcpTos", "gcp_tos"); ok && b {
			inst.IsGcpTos = true
		}
		instances = append(instances, inst)
	}

	// Only check the built-in default "antigravity" instance directory if it was NOT
	// explicitly configured (and potentially disabled/proxy/API-key) in settings.json.
	if _, explicitlyConfigured := configured["antigravity"]; !explicitlyConfigured {
		def := buildT3Instance(userdataDir, cachesDir, "antigravity")
		def.DisplayName = "Antigravity"
		def.HasFileTokenStorageEnv = false
		if _, err := os.Stat(def.BrainDir); err == nil {
			instances = append(instances, def)
		}
	}

	sort.Slice(instances, func(i, j int) bool {
		return instances[i].InstanceID < instances[j].InstanceID
	})
	return instances, nil
}

func hasFileTokenStorageEnv(envRaw any) bool {
	switch env := envRaw.(type) {
	case []any:
		found := false
		for _, elem := range env {
			item, ok := asMap(elem)
			if !ok {
				continue
			}
			name, ok := asNonEmptyString(item["name"])
			if !ok || name != "AGY_CLI_FORCE_FILE_TOKEN_STORAGE" {
				continue
			}
			found = isTruthyEnvValue(item["value"])
		}
		return found
	case map[string]any:
		val, exists := env["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"]
		return exists && isTruthyEnvValue(val)
	default:
		return false
	}
}

func isTruthyEnvValue(v any) bool {
	switch val := v.(type) {
	case string:
		s := strings.ToLower(strings.TrimSpace(val))
		return s != "" && s != "0" && s != "false"
	case bool:
		return val
	case float64:
		return val != 0
	case int:
		return val != 0
	case int64:
		return val != 0
	default:
		return false
	}
}

func buildT3Instance(userdataDir, cachesDir, instanceID string) T3Instance {
	sum := sha256.Sum256([]byte(instanceID))
	hashHex := hex.EncodeToString(sum[:])
	instRoot := filepath.Join(userdataDir, "providers", "antigravity", hashHex)
	return T3Instance{
		InstanceID:     instanceID,
		BrainDir:       filepath.Join(instRoot, "antigravity-acp", "brain"),
		OAuthTokenPath: filepath.Join(instRoot, "antigravity-acp", "antigravity-oauth-token"),
		CacheFilePath:  filepath.Join(cachesDir, instanceID+".json"),
	}
}

func isProxyOrAPIKeyInstance(cfg map[string]any) bool {
	for _, key := range []string{"apiKey", "api_key", "proxyUrl", "proxy_url", "baseUrl", "base_url", "customEndpoint", "custom_endpoint"} {
		if s, ok := asNonEmptyString(cfg[key]); ok && s != "" {
			return true
		}
	}
	if authMode, ok := asNonEmptyString(cfg["authMode"]); ok {
		lower := strings.ToLower(authMode)
		if strings.Contains(lower, "api_key") || strings.Contains(lower, "apikey") || strings.Contains(lower, "proxy") {
			return true
		}
	}
	if hasProxyOrAPIKeyEnv(cfg["environment"]) {
		return true
	}
	return false
}

func hasProxyOrAPIKeyEnv(envRaw any) bool {
	isMatch := func(name string, val any) bool {
		upper := strings.ToUpper(strings.TrimSpace(name))
		if upper == "" {
			return false
		}
		if !(upper == "API_KEY" || strings.HasSuffix(upper, "_API_KEY") || upper == "BASE_URL" || strings.HasSuffix(upper, "_BASE_URL")) {
			return false
		}
		s, ok := asNonEmptyString(val)
		return ok && s != ""
	}
	switch env := envRaw.(type) {
	case []any:
		for _, elem := range env {
			item, ok := asMap(elem)
			if !ok {
				continue
			}
			name, ok := asNonEmptyString(item["name"])
			if !ok {
				continue
			}
			if isMatch(name, item["value"]) {
				return true
			}
		}
	case map[string]any:
		for name, val := range env {
			if isMatch(name, val) {
				return true
			}
		}
	}
	return false
}

type namedAnchorContainer struct {
	name string
	m    map[string]any
}

func unwrapAnchorContainersNamed(root map[string]any) []namedAnchorContainer {
	out := []namedAnchorContainer{{name: "", m: root}}
	for _, key := range []string{"data", "payload", "usage", "usageLimits", "usage_limits", "result", "quota", "quotas", "limits", "rateLimits", "rate_limits", "command"} {
		if m, ok := asMap(root[key]); ok {
			out = append(out, namedAnchorContainer{name: key, m: m})
			if key == "command" {
				if dm, ok := asMap(m["data"]); ok {
					out = append(out, namedAnchorContainer{name: "command.data", m: dm})
				}
			}
		}
	}
	return out
}

func anchorTimestampPriority(containerName, key string) int {
	switch key {
	case "observedAt", "observed_at", "fetchedAt", "fetched_at":
		if containerName == "" {
			return 4
		}
		return 3
	case "checkedAt", "checked_at":
		if containerName == "usageLimits" || containerName == "usage_limits" {
			return 3
		}
		return 2
	default:
		// updatedAt / updated_at / timestamp / cachedAt / cached_at
		return 1
	}
}

func extractAnchorItems(containers []map[string]any, source, defaultObservedAt string) ([]model.QuotaAnchorItem, error) {
	found := make(map[string]model.QuotaAnchorItem, 4)

	readWindow := func(wm map[string]any, poolID, winType string) error {
		item, present, err := parseWindowObject(wm, poolID, winType, source, defaultObservedAt)
		if err != nil || !present {
			return err
		}
		key := poolID + ":" + winType
		if existing, exists := found[key]; exists {
			if anchorsConflict(existing, item) {
				return fmt.Errorf("conflicting duplicate quota observation for %s", key)
			}
			return nil
		}
		found[key] = item
		return nil
	}

	readPoolMap := func(pools map[string]any) error {
		// Sort keys because the first error and the first equivalent observation win.
		for _, poolKey := range slices.Sorted(maps.Keys(pools)) {
			poolID := normalizePoolID(poolKey)
			pm, ok := asMap(pools[poolKey])
			if poolID == "" || !ok {
				continue
			}
			for _, winKey := range slices.Sorted(maps.Keys(pm)) {
				winType := normalizeWindowType(winKey)
				wm, ok := asMap(pm[winKey])
				if winType == "" || !ok {
					continue
				}
				if err := readWindow(wm, poolID, winType); err != nil {
					return err
				}
			}
		}
		return nil
	}

	readWindows := func(windows []any, groupPoolID string) error {
		for _, elem := range windows {
			wm, ok := asMap(elem)
			if !ok {
				continue
			}
			poolID := extractPoolIDFromMap(wm)
			if poolID == "" {
				poolID = groupPoolID
			}
			winType := extractWindowTypeFromMap(wm)
			if poolID == "" || winType == "" {
				continue
			}
			if err := readWindow(wm, poolID, winType); err != nil {
				return err
			}
		}
		return nil
	}

	for _, c := range containers {
		// Nested pool maps precede direct pool keys such as gemini and 3p.
		for _, key := range []string{"pools", "limits", "quotas", "rateLimits", "rate_limits"} {
			pools, _ := asMap(c[key])
			if err := readPoolMap(pools); err != nil {
				return nil, err
			}
		}
		if err := readPoolMap(c); err != nil {
			return nil, err
		}

		for _, key := range []string{"windows", "buckets", "quotas", "rateLimits", "rate_limits", "limits", "entries", "items", "models", "pools"} {
			windows, _ := c[key].([]any)
			if err := readWindows(windows, ""); err != nil {
				return nil, err
			}
		}

		// agy usage --json also groups buckets by pool.
		groups, _ := c["groups"].([]any)
		for _, elem := range groups {
			group, ok := asMap(elem)
			if !ok {
				continue
			}
			groupPoolID := extractPoolIDFromMap(group)
			for _, key := range []string{"buckets", "windows"} {
				windows, _ := group[key].([]any)
				if err := readWindows(windows, groupPoolID); err != nil {
					return nil, err
				}
			}
		}
	}

	return orderAnchorItems(found), nil
}

func orderAnchorItems(items map[string]model.QuotaAnchorItem) []model.QuotaAnchorItem {
	out := make([]model.QuotaAnchorItem, 0, len(items))
	for _, key := range []string{"gemini:5h", "gemini:7d", "3p:5h", "3p:7d"} {
		if item, ok := items[key]; ok {
			out = append(out, item)
		}
	}
	return out
}

func parseWindowObject(wm map[string]any, poolID, winType, source, defaultObservedAt string) (model.QuotaAnchorItem, bool, error) {
	remPct, present, err := extractRemainingPct(wm)
	if err != nil {
		return model.QuotaAnchorItem{}, false, fmt.Errorf("window %s:%s: %w", poolID, winType, err)
	}
	if !present {
		return model.QuotaAnchorItem{}, false, nil
	}
	if !isValidPct(remPct) {
		return model.QuotaAnchorItem{}, false, fmt.Errorf("window %s:%s remaining_pct %.6f out of [0, 100] range", poolID, winType, remPct)
	}

	var resetAt *string
	for _, k := range []string{"reset_at", "resetAt", "resets_at", "resetsAt", "reset_time", "resetTime"} {
		if v, exists := wm[k]; exists && v != nil {
			ts, ok := parseFlexibleTime(v)
			if !ok {
				return model.QuotaAnchorItem{}, false, fmt.Errorf("window %s:%s malformed %s timestamp: %v", poolID, winType, k, v)
			}
			// Antigravity CLI uses Unix epoch 0 ("1970-01-01T00:00:00Z") as a sentinel for
			// an idle/unstarted window with no active reset timer; normalize <= 0 to nil.
			if ts.Unix() > 0 {
				formatted := ts.UTC().Format("2006-01-02T15:04:05Z")
				resetAt = &formatted
			}
			break
		}
	}

	observedAt := defaultObservedAt
	for _, k := range []string{"observed_at", "observedAt", "updated_at", "updatedAt", "fetched_at", "fetchedAt"} {
		if v, exists := wm[k]; exists && v != nil {
			ts, ok := parseFlexibleTime(v)
			if !ok {
				return model.QuotaAnchorItem{}, false, fmt.Errorf("window %s:%s malformed %s timestamp: %v", poolID, winType, k, v)
			}
			observedAt = ts.UTC().Format("2006-01-02T15:04:05Z")
			break
		}
	}

	return model.QuotaAnchorItem{
		PoolID:          poolID,
		WindowType:      winType,
		RemainingPct:    remPct,
		ResetAt:         resetAt,
		ObservedAt:      observedAt,
		Source:          source,
		AccountVerified: false, // Must be explicitly verified via BuildVerifiedAnchorBatch.
	}, true, nil
}

func extractRemainingPct(wm map[string]any) (float64, bool, error) {
	// 1. usedPercent / used_percent -> 100.0 - usedPercent (full float64 precision)
	for _, k := range []string{"usedPercent", "used_percent", "usedPct", "used_pct"} {
		if v, exists := wm[k]; exists && v != nil {
			f, ok := toFloat64(v)
			if !ok {
				return 0, false, fmt.Errorf("invalid numeric value for %s: %v", k, v)
			}
			return 100.0 - f, true, nil
		}
	}
	// 2. remainingPercent / remaining_pct -> direct float64
	for _, k := range []string{"remaining_pct", "remainingPct", "remainingPercent", "remaining_percent"} {
		if v, exists := wm[k]; exists && v != nil {
			f, ok := toFloat64(v)
			if !ok {
				return 0, false, fmt.Errorf("invalid numeric value for %s: %v", k, v)
			}
			return f, true, nil
		}
	}
	// 3. remaining_fraction / remainingFraction -> fraction * 100.0
	for _, k := range []string{"remaining_fraction", "remainingFraction"} {
		if v, exists := wm[k]; exists && v != nil {
			f, ok := toFloat64(v)
			if !ok {
				return 0, false, fmt.Errorf("invalid numeric value for %s: %v", k, v)
			}
			return f * 100.0, true, nil
		}
	}
	// 4. used_fraction / usedFraction -> (1.0 - fraction) * 100.0
	for _, k := range []string{"used_fraction", "usedFraction"} {
		if v, exists := wm[k]; exists && v != nil {
			f, ok := toFloat64(v)
			if !ok {
				return 0, false, fmt.Errorf("invalid numeric value for %s: %v", k, v)
			}
			return (1.0 - f) * 100.0, true, nil
		}
	}
	return 0, false, nil
}

func isValidPct(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0) && v >= 0.0 && v <= 100.0
}

func anchorsConflict(a, b model.QuotaAnchorItem) bool {
	if math.Abs(a.RemainingPct-b.RemainingPct) > 1e-9 {
		return true
	}
	if (a.ResetAt == nil) != (b.ResetAt == nil) {
		return true
	}
	if a.ResetAt != nil && b.ResetAt != nil && *a.ResetAt != *b.ResetAt {
		return true
	}
	return false
}

func extractPoolIDFromMap(wm map[string]any) string {
	for _, k := range []string{"pool_id", "poolId", "pool", "model_group", "modelGroup", "group", "bucket", "name", "label", "id"} {
		if s, ok := asNonEmptyString(wm[k]); ok {
			if p := normalizePoolID(s); p != "" {
				return p
			}
		}
	}
	return ""
}

func extractWindowTypeFromMap(wm map[string]any) string {
	for _, k := range []string{"window_type", "windowType", "window", "duration", "period", "bucket", "name", "label", "id"} {
		if s, ok := asNonEmptyString(wm[k]); ok {
			if w := normalizeWindowType(s); w != "" {
				return w
			}
		}
	}
	// Also check numeric windowMinutes / windowDurationSeconds if present.
	if mins, ok := toFloat64(wm["windowDurationMins"]); ok {
		if mins == 300 {
			return "5h"
		}
		if mins == 10080 {
			return "7d"
		}
	}
	if secs, ok := toFloat64(wm["window_seconds"]); ok {
		if secs == 18000 {
			return "5h"
		}
		if secs == 604800 {
			return "7d"
		}
	}
	return ""
}

func normalizePoolID(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	switch {
	case s == "gemini" || strings.Contains(s, "gemini") || s == "google" || s == "1p" || strings.Contains(s, "first_party") || strings.Contains(s, "first-party"):
		return "gemini"
	case s == "3p" || strings.Contains(s, "3p") || strings.Contains(s, "third_party") || strings.Contains(s, "third-party") || strings.Contains(s, "claude") || strings.Contains(s, "anthropic") || strings.Contains(s, "partner"):
		return "3p"
	default:
		return ""
	}
}

func normalizeWindowType(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	switch {
	case s == "5h" || s == "w5h" || s == "5hr" || s == "5_hour" || s == "5-hour" || s == "five_hour" || s == "short" || s == "primary" || strings.Contains(s, "5h") || strings.Contains(s, "5_hour") || strings.Contains(s, "5-hour"):
		return "5h"
	case s == "7d" || s == "w7d" || s == "7day" || s == "7_day" || s == "7-day" || s == "weekly" || s == "seven_day" || s == "long" || s == "secondary" || strings.Contains(s, "7d") || strings.Contains(s, "7_day") || strings.Contains(s, "weekly"):
		return "7d"
	default:
		return ""
	}
}

func toFloat64(v any) (float64, bool) {
	if v == nil {
		return 0, false
	}
	switch t := v.(type) {
	case float64:
		if math.IsNaN(t) || math.IsInf(t, 0) {
			return 0, false
		}
		return t, true
	case int:
		return float64(t), true
	case int64:
		return float64(t), true
	case json.Number:
		f, err := t.Float64()
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return 0, false
		}
		return f, true
	default:
		return 0, false
	}
}

func extractBool(m map[string]any, keys ...string) (bool, bool) {
	for _, k := range keys {
		if v, exists := m[k]; exists && v != nil {
			if b, ok := v.(bool); ok {
				return b, true
			}
			if s, ok := v.(string); ok {
				switch strings.ToLower(strings.TrimSpace(s)) {
				case "true", "1":
					return true, true
				case "false", "0":
					return false, true
				}
			}
		}
	}
	return false, false
}
