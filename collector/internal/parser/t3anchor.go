package parser

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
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
	containers := unwrapAnchorContainers(root)
	for _, m := range containers {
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
					snap.AccountEmail = s
					break
				}
			}
		}
		if b, ok := extractBool(m, "isGcpTos", "is_gcp_tos", "lastLoginIsGcpTos"); ok && b {
			snap.IsGcpTos = true
		}
		for _, k := range []string{"observedAt", "observed_at", "fetchedAt", "fetched_at", "updatedAt", "updated_at", "timestamp", "cachedAt", "cached_at"} {
			if v, exists := m[k]; exists && v != nil {
				if ts, ok := parseFlexibleTime(v); ok {
					snap.ObservedAt = ts.UTC()
					break
				}
			}
		}
	}

	observedStr := snap.ObservedAt.UTC().Format("2006-01-02T15:04:05Z")
	anchors := extractAnchorItems(containers, "t3_cache", observedStr)
	if len(anchors) == 0 {
		return nil, errors.New("no valid quota windows found in t3 cache")
	}
	snap.Anchors = anchors
	return snap, nil
}

// ParseAgyUsageJSON parses stdout from `agy usage --json` into unverified quota anchor items.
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

	containers := unwrapAnchorContainers(root)
	for _, m := range containers {
		if snap.AccountEmail == "" {
			for _, k := range []string{"email", "accountEmail", "account_email", "user_email", "userEmail"} {
				if s, ok := asNonEmptyString(m[k]); ok {
					snap.AccountEmail = s
					break
				}
			}
		}
		if b, ok := extractBool(m, "isGcpTos", "is_gcp_tos", "lastLoginIsGcpTos"); ok && b {
			snap.IsGcpTos = true
		}
		for _, k := range []string{"observed_at", "observedAt", "timestamp", "fetched_at", "fetchedAt"} {
			if v, exists := m[k]; exists && v != nil {
				if ts, ok := parseFlexibleTime(v); ok {
					snap.ObservedAt = ts.UTC()
					break
				}
			}
		}
	}

	observedStr := snap.ObservedAt.UTC().Format("2006-01-02T15:04:05Z")
	anchors := extractAnchorItems(containers, "agy_cli", observedStr)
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
		item.RemainingPct = clampPct(item.RemainingPct)
		item.AccountVerified = true
		if item.Source != "t3_cache" && item.Source != "agy_cli" {
			item.Source = snap.Source
		}
		key := item.PoolID + ":" + item.WindowType
		dedup[key] = item
	}

	orderedKeys := []string{"gemini:5h", "gemini:7d", "3p:5h", "3p:7d"}
	out := make([]model.QuotaAnchorItem, 0, len(dedup))
	for _, k := range orderedKeys {
		if item, ok := dedup[k]; ok {
			out = append(out, item)
		}
	}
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
	InstanceID     string
	BrainDir       string
	OAuthTokenPath string
	CacheFilePath  string
}

// DiscoverT3Instances reads <userdataDir>/settings.json and discovers Antigravity provider
// instances, automatically excluding proxy and API-key instances when skipProxyAndAPIKey is true.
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
	seen := make(map[string]struct{})
	for id, cfg := range parsed.ProviderInstances {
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
		seen[id] = struct{}{}
		instances = append(instances, buildT3Instance(userdataDir, cachesDir, id))
	}

	// Also check the built-in default "antigravity" instance directory if present.
	if _, ok := seen["antigravity"]; !ok {
		def := buildT3Instance(userdataDir, cachesDir, "antigravity")
		if _, err := os.Stat(def.BrainDir); err == nil {
			instances = append(instances, def)
		}
	}

	return instances, nil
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
	return false
}

func unwrapAnchorContainers(root map[string]any) []map[string]any {
	out := []map[string]any{root}
	for _, key := range []string{"data", "payload", "usage", "result", "quota", "quotas", "limits", "rateLimits", "rate_limits"} {
		if m, ok := asMap(root[key]); ok {
			out = append(out, m)
		}
	}
	return out
}

func extractAnchorItems(containers []map[string]any, source, defaultObservedAt string) []model.QuotaAnchorItem {
	found := make(map[string]model.QuotaAnchorItem, 4)

	put := func(item model.QuotaAnchorItem) {
		key := item.PoolID + ":" + item.WindowType
		if _, exists := found[key]; !exists {
			found[key] = item
		}
	}

	for _, c := range containers {
		// Pattern A: nested pools map: pools.{gemini|3p}.{5h|7d|w5h|w7d}
		for _, mapKey := range []string{"pools", "limits", "quotas", "rateLimits", "rate_limits"} {
			if poolsMap, ok := asMap(c[mapKey]); ok {
				for poolKey, poolVal := range poolsMap {
					poolID := normalizePoolID(poolKey)
					if poolID == "" {
						continue
					}
					pm, ok := asMap(poolVal)
					if !ok {
						continue
					}
					for winKey, winVal := range pm {
						winType := normalizeWindowType(winKey)
						if winType == "" {
							continue
						}
						wm, ok := asMap(winVal)
						if !ok {
							continue
						}
						if item, ok := parseWindowObject(wm, poolID, winType, source, defaultObservedAt); ok {
							put(item)
						}
					}
				}
			}
		}

		// Pattern B: direct pool keys at container level (e.g., {"gemini": {"5h": ...}, "3p": {"5h": ...}})
		for poolKey, poolVal := range c {
			poolID := normalizePoolID(poolKey)
			if poolID == "" {
				continue
			}
			pm, ok := asMap(poolVal)
			if !ok {
				continue
			}
			for winKey, winVal := range pm {
				winType := normalizeWindowType(winKey)
				if winType == "" {
					continue
				}
				wm, ok := asMap(winVal)
				if !ok {
					continue
				}
				if item, ok := parseWindowObject(wm, poolID, winType, source, defaultObservedAt); ok {
					put(item)
				}
			}
		}

		// Pattern C: array of window/bucket/quota objects
		for _, arrKey := range []string{"windows", "buckets", "quotas", "rateLimits", "rate_limits", "limits", "entries", "items", "models", "pools"} {
			arr, ok := c[arrKey].([]any)
			if !ok {
				continue
			}
			for _, elem := range arr {
				wm, ok := asMap(elem)
				if !ok {
					continue
				}
				poolID := extractPoolIDFromMap(wm)
				winType := extractWindowTypeFromMap(wm)
				if poolID == "" || winType == "" {
					continue
				}
				if item, ok := parseWindowObject(wm, poolID, winType, source, defaultObservedAt); ok {
					put(item)
				}
			}
		}
	}

	orderedKeys := []string{"gemini:5h", "gemini:7d", "3p:5h", "3p:7d"}
	out := make([]model.QuotaAnchorItem, 0, len(found))
	for _, k := range orderedKeys {
		if item, ok := found[k]; ok {
			out = append(out, item)
		}
	}
	return out
}

func parseWindowObject(wm map[string]any, poolID, winType, source, defaultObservedAt string) (model.QuotaAnchorItem, bool) {
	remPct, ok := extractRemainingPct(wm)
	if !ok {
		return model.QuotaAnchorItem{}, false
	}

	var resetAt *string
	for _, k := range []string{"reset_at", "resetAt", "resets_at", "resetsAt", "reset_time", "resetTime"} {
		if v, exists := wm[k]; exists && v != nil {
			if ts, ok := parseFlexibleTime(v); ok {
				formatted := ts.UTC().Format("2006-01-02T15:04:05Z")
				resetAt = &formatted
				break
			}
		}
	}

	observedAt := defaultObservedAt
	for _, k := range []string{"observed_at", "observedAt", "updated_at", "updatedAt", "fetched_at", "fetchedAt"} {
		if v, exists := wm[k]; exists && v != nil {
			if ts, ok := parseFlexibleTime(v); ok {
				observedAt = ts.UTC().Format("2006-01-02T15:04:05Z")
				break
			}
		}
	}

	return model.QuotaAnchorItem{
		PoolID:          poolID,
		WindowType:      winType,
		RemainingPct:    clampPct(remPct),
		ResetAt:         resetAt,
		ObservedAt:      observedAt,
		Source:          source,
		AccountVerified: false, // Must be explicitly verified via BuildVerifiedAnchorBatch.
	}, true
}

func extractRemainingPct(wm map[string]any) (float64, bool) {
	// 1. usedPercent / used_percent -> 100.0 - usedPercent (full float64 precision)
	for _, k := range []string{"usedPercent", "used_percent", "usedPct", "used_pct"} {
		if f, ok := toFloat64(wm[k]); ok {
			return 100.0 - f, true
		}
	}
	// 2. remainingPercent / remaining_pct -> direct float64
	for _, k := range []string{"remaining_pct", "remainingPct", "remainingPercent", "remaining_percent"} {
		if f, ok := toFloat64(wm[k]); ok {
			return f, true
		}
	}
	// 3. remaining_fraction / remainingFraction -> fraction * 100.0
	for _, k := range []string{"remaining_fraction", "remainingFraction"} {
		if f, ok := toFloat64(wm[k]); ok {
			return f * 100.0, true
		}
	}
	// 4. used_fraction / usedFraction -> (1.0 - fraction) * 100.0
	for _, k := range []string{"used_fraction", "usedFraction"} {
		if f, ok := toFloat64(wm[k]); ok {
			return (1.0 - f) * 100.0, true
		}
	}
	return 0, false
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
		}
	}
	return false, false
}

func clampPct(v float64) float64 {
	if math.IsNaN(v) || v < 0 {
		return 0
	}
	if v > 100 {
		return 100
	}
	return v
}
