package config

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
)

const (
	DefaultConfigFilename   = "config.json"
	DefaultTokensFilename   = "tokens.json"
	DefaultDebounceSeconds  = 30
	DefaultMaxBatchSeconds  = 30
	DefaultStatePollSeconds = 180
)

// DeviceConfig defines the local collector configuration stored in ~/.agy-fairshare/config.json.
type DeviceConfig struct {
	SchemaVersion   string                `json:"schema_version"`
	OS              string                `json:"os"`
	Lang            string                `json:"lang,omitempty"`
	ProxyURL        string                `json:"proxy_url,omitempty"`
	Upload          UploadConfig          `json:"upload"`
	QuotaProbe      QuotaProbeConfig      `json:"quota_probe"`
	T3AutoDiscovery T3AutoDiscoveryConfig `json:"t3_auto_discovery"`
	WatchRoots      []WatchRoot           `json:"watch_roots"`
	Groups          []GroupBinding        `json:"groups"`
}

// UploadConfig configures debounce, batching, and state polling cadence.
type UploadConfig struct {
	DebounceSeconds  int `json:"debounce_seconds"`
	MaxBatchSeconds  int `json:"max_batch_seconds"`
	StatePollSeconds int `json:"state_poll_seconds"`
}

// QuotaProbeConfig configures anchor polling intervals.
type QuotaProbeConfig struct {
	NormalPollMinutes         int `json:"normal_poll_minutes"`
	LowPoolPollMinutes        int `json:"low_pool_poll_minutes"`
	T3CacheMinIntervalSeconds int `json:"t3_cache_min_interval_seconds"`
	GroupSkipMinutes          int `json:"group_skip_minutes"`
}

// T3AutoDiscoveryConfig configures automatic discovery of T3 Code Antigravity instances and caches.
type T3AutoDiscoveryConfig struct {
	Enabled                     bool     `json:"enabled"`
	UserdataDir                 string   `json:"userdata_dir"`
	CachesDir                   string   `json:"caches_dir"`
	ExtraHomes                  []string `json:"extra_homes,omitempty"`
	SkipProxyAndAPIKeyInstances bool     `json:"skip_proxy_and_api_key_instances"`
	ReadT3LimitsCache           bool     `json:"read_t3_limits_cache"`
	EnableUsageHomeProbe        bool     `json:"enable_usage_home_probe"`
}

// T3HomeDir describes one resolved T3 Code home directory (userdata + caches) and its rootID prefix.
type T3HomeDir struct {
	BaseDir     string
	UserdataDir string
	CachesDir   string
	IsPrimary   bool
	RootPrefix  string
}

// ResolveHomes returns all deduplicated T3 Code homes: the primary configured (UserdataDir, CachesDir),
// plus optional runtime envT3Home (T3CODE_HOME) and configured ExtraHomes.
// Primary preserves the legacy "t3:" root prefix so existing scan.json checkpoints stay compatible;
// extra homes use a collision-free "t3:<sha8>:" prefix.
func (t T3AutoDiscoveryConfig) ResolveHomes(envT3Home string) []T3HomeDir {
	if !t.Enabled {
		return nil
	}
	seen := make(map[string]struct{})
	var out []T3HomeDir

	normKey := func(p string) string {
		clean := filepath.Clean(strings.TrimSpace(p))
		if runtime.GOOS == "windows" {
			return strings.ToLower(clean)
		}
		return clean
	}

	if ud := strings.TrimSpace(t.UserdataDir); ud != "" {
		cleanUD := filepath.Clean(ud)
		cleanCD := strings.TrimSpace(t.CachesDir)
		if cleanCD == "" {
			cleanCD = filepath.Join(filepath.Dir(cleanUD), "caches")
		} else {
			cleanCD = filepath.Clean(cleanCD)
		}
		seen[normKey(cleanUD)] = struct{}{}
		out = append(out, T3HomeDir{
			BaseDir:     filepath.Dir(cleanUD),
			UserdataDir: cleanUD,
			CachesDir:   cleanCD,
			IsPrimary:   true,
			RootPrefix:  "t3:",
		})
	}

	addBase := func(rawBase string) {
		trimmed := strings.TrimSpace(rawBase)
		if trimmed == "" {
			return
		}
		cleanBase := filepath.Clean(trimmed)
		ud := filepath.Join(cleanBase, "userdata")
		cd := filepath.Join(cleanBase, "caches")
		key := normKey(ud)
		if _, dup := seen[key]; dup {
			return
		}
		seen[key] = struct{}{}
		sum := sha256.Sum256([]byte(filepath.ToSlash(cleanBase)))
		out = append(out, T3HomeDir{
			BaseDir:     cleanBase,
			UserdataDir: ud,
			CachesDir:   cd,
			IsPrimary:   len(out) == 0,
			RootPrefix:  "t3:" + hex.EncodeToString(sum[:4]) + ":",
		})
	}

	if envT3Home != "" {
		addBase(envT3Home)
	}
	for _, extra := range t.ExtraHomes {
		addBase(extra)
	}
	return out
}

// AddExtraHome normalizes and appends a custom T3 home base directory if not already covered.
func (t *T3AutoDiscoveryConfig) AddExtraHome(baseDir string) bool {
	trimmed := strings.TrimSpace(baseDir)
	if trimmed == "" {
		return false
	}
	cleanBase := filepath.Clean(trimmed)
	targetUD := filepath.Join(cleanBase, "userdata")
	for _, existing := range t.ResolveHomes("") {
		if existing.UserdataDir == targetUD || (runtime.GOOS == "windows" && strings.EqualFold(existing.UserdataDir, targetUD)) {
			return false
		}
	}
	t.ExtraHomes = append(t.ExtraHomes, cleanBase)
	return true
}

// WatchRoot represents a local Antigravity brain log directory.
type WatchRoot struct {
	SourceRootID  string  `json:"source_root_id"`
	ClientApp     string  `json:"client_app"`
	Path          string  `json:"path"`
	Enabled       bool    `json:"enabled"`
	AgyBinaryPath *string `json:"agy_binary_path"`
}

// GroupBinding binds this device to one family group hub.
// Device bearer tokens are stored separately in a 0600 tokens.json file.
type GroupBinding struct {
	GroupID        string        `json:"group_id"`
	HubURL         string        `json:"hub_url"`
	UserID         string        `json:"user_id"`
	DeviceID       string        `json:"device_id"`
	EnrolledAt     string        `json:"enrolled_at"`
	StateCachePath string        `json:"state_cache_path"`
	AccountFilter  AccountFilter `json:"account_filter"`
}

// AccountFilter is strictly local and never uploaded to Hub.
type AccountFilter struct {
	Enabled              bool     `json:"enabled"`
	FamilyEmails         []string `json:"family_emails"`
	T3Instances          []string `json:"t3_instances,omitempty"`
	TrustedClients       []string `json:"trusted_clients,omitempty"`
	IgnoreGcpTosAccounts bool     `json:"ignore_gcp_tos_accounts"`
	AppStoragePath       *string  `json:"app_storage_path,omitempty"`
	CLIOAuthTokenPaths   []string `json:"cli_oauth_token_paths,omitempty"`
	IDEVSCDBPath         *string  `json:"ide_vscdb_path,omitempty"`
}

// TokenStore maps group_id -> device_token in a separate 0600 JSON file.
type TokenStore struct {
	Tokens map[string]string `json:"tokens"`
}

// NormalizeOS maps Go's runtime.GOOS to the schema enum ("macos", "windows", "linux").
func NormalizeOS(goos string) string {
	switch strings.ToLower(goos) {
	case "darwin", "macos":
		return "macos"
	case "windows":
		return "windows"
	default:
		return "linux"
	}
}

// DefaultConfigDir returns ~/.agy-fairshare (resolved to an absolute path).
func DefaultConfigDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("resolve user home dir: %w", err)
	}
	return filepath.Join(home, ".agy-fairshare"), nil
}

// DefaultConfigPath returns ~/.agy-fairshare/config.json.
func DefaultConfigPath() (string, error) {
	dir, err := DefaultConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, DefaultConfigFilename), nil
}

// StateDir returns <configDir>/state.
func StateDir(configDir string) string {
	return filepath.Join(configDir, "state")
}

// TokensPathForConfig returns the sibling 0600 tokens.json path for a given config file path.
func TokensPathForConfig(configPath string) string {
	return filepath.Join(filepath.Dir(configPath), DefaultTokensFilename)
}

// DefaultConfig builds a cross-platform default DeviceConfig for the given homeDir and OS.
func DefaultConfig(homeDir, goos string) DeviceConfig {
	normOS := NormalizeOS(goos)

	join := filepath.Join
	if normOS == "windows" {
		join = func(elem ...string) string {
			return strings.ReplaceAll(filepath.Join(elem...), "/", `\`)
		}
	}

	agyBin := defaultAgyBinaryPath(homeDir, normOS)
	var agyBinPtr *string
	if agyBin != "" {
		agyBinPtr = &agyBin
	}

	return DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            normOS,
		Upload: UploadConfig{
			DebounceSeconds:  DefaultDebounceSeconds,
			MaxBatchSeconds:  DefaultMaxBatchSeconds,
			StatePollSeconds: DefaultStatePollSeconds,
		},
		QuotaProbe: QuotaProbeConfig{
			NormalPollMinutes:         15,
			LowPoolPollMinutes:        5,
			T3CacheMinIntervalSeconds: 120,
			GroupSkipMinutes:          10,
		},
		T3AutoDiscovery: T3AutoDiscoveryConfig{
			Enabled:                     true,
			UserdataDir:                 join(homeDir, ".t3", "userdata"),
			CachesDir:                   join(homeDir, ".t3", "caches"),
			SkipProxyAndAPIKeyInstances: true,
			ReadT3LimitsCache:           true,
			EnableUsageHomeProbe:        true,
		},
		WatchRoots: []WatchRoot{
			{
				SourceRootID:  "agy_app",
				ClientApp:     "antigravity-app",
				Path:          join(homeDir, ".gemini", "antigravity", "brain"),
				Enabled:       true,
				AgyBinaryPath: nil,
			},
			{
				SourceRootID:  "agy_ide",
				ClientApp:     "antigravity-ide",
				Path:          join(homeDir, ".gemini", "antigravity-ide", "brain"),
				Enabled:       true,
				AgyBinaryPath: nil,
			},
			{
				SourceRootID:  "agy_cli",
				ClientApp:     "antigravity-cli",
				Path:          join(homeDir, ".gemini", "antigravity-cli", "brain"),
				Enabled:       true,
				AgyBinaryPath: agyBinPtr,
			},
		},
		Groups: []GroupBinding{},
	}
}

// DefaultAccountFilter builds OS-specific local credential/email hint paths.
func DefaultAccountFilter(homeDir, goos string, emails, t3Instances []string) AccountFilter {
	normOS := NormalizeOS(goos)
	appStorage := defaultAppStoragePath(homeDir, normOS)
	ideVSCDB := defaultIDEVSCDBPath(homeDir, normOS)

	cleanEmails := normalizeStringSlice(emails, true)
	cleanInstances := normalizeStringSlice(t3Instances, false)

	f := AccountFilter{
		Enabled:              true,
		FamilyEmails:         cleanEmails,
		T3Instances:          cleanInstances,
		IgnoreGcpTosAccounts: true,
		CLIOAuthTokenPaths: []string{
			filepath.Join(homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
			filepath.Join(homeDir, ".gemini", "jetski-standalone-oauth-token"),
		},
	}
	if appStorage != "" {
		f.AppStoragePath = &appStorage
	}
	if ideVSCDB != "" {
		f.IDEVSCDBPath = &ideVSCDB
	}
	return f
}

func defaultAgyBinaryPath(homeDir, normOS string) string {
	switch normOS {
	case "windows":
		return filepath.Join(homeDir, ".local", "bin", "agy.exe")
	default:
		return filepath.Join(homeDir, ".local", "bin", "agy")
	}
}

func defaultAppStoragePath(homeDir, normOS string) string {
	switch normOS {
	case "macos":
		return filepath.Join(homeDir, "Library", "Application Support", "Antigravity", "app_storage.json")
	case "windows":
		return filepath.Join(homeDir, "AppData", "Roaming", "Antigravity", "app_storage.json")
	default:
		return filepath.Join(homeDir, ".config", "Antigravity", "app_storage.json")
	}
}

func defaultIDEVSCDBPath(homeDir, normOS string) string {
	switch normOS {
	case "macos":
		return filepath.Join(homeDir, "Library", "Application Support", "Antigravity IDE", "User", "globalStorage", "state.vscdb")
	case "windows":
		return filepath.Join(homeDir, "AppData", "Roaming", "Antigravity IDE", "User", "globalStorage", "state.vscdb")
	default:
		return filepath.Join(homeDir, ".config", "Antigravity IDE", "User", "globalStorage", "state.vscdb")
	}
}

func normalizeStringSlice(in []string, lower bool) []string {
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		v := strings.TrimSpace(s)
		if lower {
			v = strings.ToLower(v)
		}
		if v == "" {
			continue
		}
		if _, ok := seen[v]; ok {
			continue
		}
		seen[v] = struct{}{}
		out = append(out, v)
	}
	return out
}

// NormalizeHubOrigin normalizes a Hub URL into a canonical scheme://host origin.
func NormalizeHubOrigin(hubURL string) string {
	raw := strings.TrimSpace(hubURL)
	if raw == "" {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return strings.ToLower(strings.TrimRight(raw, "/"))
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Host)
	if (scheme == "https" && strings.HasSuffix(host, ":443")) || (scheme == "http" && strings.HasSuffix(host, ":80")) {
		host = strings.TrimSuffix(strings.TrimSuffix(host, ":443"), ":80")
	}
	return scheme + "://" + host
}

// BindingKey builds a filesystem-safe, collision-free composite key for (hub_origin, group_id)
// so joining two independent Hubs that share the same group_id (e.g. "default") never collides locally.
func BindingKey(hubURL, groupID string) string {
	cleanID := strings.TrimSpace(groupID)
	origin := NormalizeHubOrigin(hubURL)
	if origin == "" {
		return cleanID
	}
	sum := sha256.Sum256([]byte(origin))
	return fmt.Sprintf("%s__%s", cleanID, hex.EncodeToString(sum[:4]))
}

// DefaultStateCachePathForBinding returns the per-(hub_origin, group_id) local quota cache path under state/.
func DefaultStateCachePathForBinding(configDir, hubURL, groupID string) string {
	return filepath.Join(StateDir(configDir), fmt.Sprintf("quota-%s.json", BindingKey(hubURL, groupID)))
}

// UpsertGroup adds or updates a GroupBinding keyed by (normalized hub_origin, group_id).
func (c *DeviceConfig) UpsertGroup(binding GroupBinding) {
	if existing := c.FindGroupByHub(binding.HubURL, binding.GroupID); existing != nil {
		*existing = binding
		return
	}
	c.Groups = append(c.Groups, binding)
}

// FindGroup returns a pointer to the first GroupBinding matching groupID, or nil.
func (c *DeviceConfig) FindGroup(groupID string) *GroupBinding {
	for i := range c.Groups {
		if c.Groups[i].GroupID == groupID {
			return &c.Groups[i]
		}
	}
	return nil
}

// FindGroupByHub returns a pointer to the GroupBinding matching (hubURL, groupID), or nil.
func (c *DeviceConfig) FindGroupByHub(hubURL, groupID string) *GroupBinding {
	wantOrigin := NormalizeHubOrigin(hubURL)
	for i := range c.Groups {
		if c.Groups[i].GroupID == groupID && NormalizeHubOrigin(c.Groups[i].HubURL) == wantOrigin {
			return &c.Groups[i]
		}
	}
	return nil
}

// FindEmailConflict returns another GroupBinding that already claims email under a different (hub_origin, group_id).
func (c *DeviceConfig) FindEmailConflict(hubURL, groupID, email string) *GroupBinding {
	normEmail := strings.ToLower(strings.TrimSpace(email))
	if normEmail == "" {
		return nil
	}
	wantOrigin := NormalizeHubOrigin(hubURL)
	for i := range c.Groups {
		g := &c.Groups[i]
		if g.GroupID == groupID && NormalizeHubOrigin(g.HubURL) == wantOrigin {
			continue
		}
		for _, existingEmail := range g.AccountFilter.FamilyEmails {
			if strings.ToLower(strings.TrimSpace(existingEmail)) == normEmail {
				return g
			}
		}
	}
	return nil
}

// LoadConfig loads a DeviceConfig from disk.
func LoadConfig(path string) (*DeviceConfig, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read config %q: %w", path, err)
	}
	var cfg DeviceConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return nil, fmt.Errorf("parse config %q: %w", path, err)
	}
	if cfg.OS == "" {
		cfg.OS = NormalizeOS(runtime.GOOS)
	}
	if cfg.SchemaVersion == "" {
		cfg.SchemaVersion = model.SchemaVersion
	}
	return &cfg, nil
}

// SaveConfig atomically writes DeviceConfig with 0600 permissions.
func SaveConfig(path string, cfg *DeviceConfig) error {
	if cfg == nil {
		return errors.New("nil config")
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal config: %w", err)
	}
	data = append(data, '\n')
	return fsutil.WriteFileAtomic(path, data, 0o600)
}

// LoadTokens loads the 0600 group_id -> device_token store. If the file does not exist,
// returns an empty initialized TokenStore with nil error.
func LoadTokens(path string) (*TokenStore, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return &TokenStore{Tokens: make(map[string]string)}, nil
		}
		return nil, fmt.Errorf("read tokens %q: %w", path, err)
	}
	var store TokenStore
	if err := json.Unmarshal(raw, &store); err != nil {
		return nil, fmt.Errorf("parse tokens %q: %w", path, err)
	}
	if store.Tokens == nil {
		store.Tokens = make(map[string]string)
	}
	return &store, nil
}

// SaveTokens atomically writes TokenStore with 0600 permissions.
func SaveTokens(path string, store *TokenStore) error {
	if store == nil {
		return errors.New("nil token store")
	}
	if store.Tokens == nil {
		store.Tokens = make(map[string]string)
	}
	data, err := json.MarshalIndent(store, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal tokens: %w", err)
	}
	data = append(data, '\n')
	return fsutil.WriteFileAtomic(path, data, 0o600)
}

// Set stores a device token for key (group_id or BindingKey).
func (s *TokenStore) Set(key, token string) {
	if s.Tokens == nil {
		s.Tokens = make(map[string]string)
	}
	s.Tokens[key] = token
}

// SetForBinding stores a device token keyed by BindingKey(hubURL, groupID).
func (s *TokenStore) SetForBinding(hubURL, groupID, token string) {
	s.Set(BindingKey(hubURL, groupID), token)
}

// Get retrieves the device token for key.
func (s *TokenStore) Get(key string) (string, bool) {
	if s == nil || s.Tokens == nil {
		return "", false
	}
	tok, ok := s.Tokens[key]
	return tok, ok && tok != ""
}

// GetForBinding retrieves the token for (hubURL, groupID), preferring the composite BindingKey
// and falling back to bare groupID only when allowLegacyBare is true.
func (s *TokenStore) GetForBinding(hubURL, groupID string, allowLegacyBare bool) (string, bool) {
	if tok, ok := s.Get(BindingKey(hubURL, groupID)); ok {
		return tok, true
	}
	if allowLegacyBare {
		return s.Get(groupID)
	}
	return "", false
}
