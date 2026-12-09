package identity

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/parser"
)

const maxCacheEntries = 512

// Hint represents the strictly in-memory local account identity for a watch source.
// It MUST NEVER be logged or uploaded to Hub.
type Hint struct {
	AccountEmail string
	T3InstanceID string
	IsGcpTos     bool
}

// Source describes a local client watch root or discovered T3 instance for identity resolution.
type Source struct {
	ClientApp      string
	RootPath       string
	T3InstanceID   string
	OAuthTokenPath string
	AccountEmail   string
	IsGcpTos       bool
}

type fileStamp struct {
	exists      bool
	size        int64
	modTimeNano int64
}

type vscdbStamp struct {
	main fileStamp
	wal  fileStamp
}

type t3SettingsStamp struct {
	settings           fileStamp
	defaultBrainExists bool
}

type cachedHint struct {
	stamp fileStamp
	hint  parser.LocalAccountHint
}

type cachedVSCDBHint struct {
	stamp vscdbStamp
	hint  parser.LocalAccountHint
}

type cachedT3Instances struct {
	stamp     t3SettingsStamp
	instances []parser.T3Instance
}

// Resolver unifies local account identity resolution across all 4 clients
// (Antigravity App, IDE, CLI, and T3 Code) with (mtime, size) metadata caching
// so unchanged state.vscdb (+ -wal), app_storage.json, settings.json, and
// OAuth token files are not repeatedly read or re-opened.
type Resolver struct {
	mu              sync.Mutex
	appStorageCache map[string]cachedHint
	vscdbCache      map[string]cachedVSCDBHint
	oauthCache      map[string]cachedHint
	t3SettingsCache map[string]cachedT3Instances

	// Injectable hooks for deterministic unit testing.
	readAppStorageFn func(string) (parser.LocalAccountHint, error)
	readIDEVSCDBFn   func(string) (parser.LocalAccountHint, error)
	readOAuthTokenFn func(string) (parser.LocalAccountHint, error)
	discoverT3Fn     func(string, string, bool) ([]parser.T3Instance, error)
}

// NewResolver creates a new cached local identity Resolver.
func NewResolver() *Resolver {
	return &Resolver{
		appStorageCache:  make(map[string]cachedHint),
		vscdbCache:       make(map[string]cachedVSCDBHint),
		oauthCache:       make(map[string]cachedHint),
		t3SettingsCache:  make(map[string]cachedT3Instances),
		readAppStorageFn: parser.ReadAppStorageHint,
		readIDEVSCDBFn:   parser.ReadIDEVSCDBHint,
		readOAuthTokenFn: parser.ReadOAuthTokenHint,
		discoverT3Fn:     parser.DiscoverT3Instances,
	}
}

// Invalidate clears all cached file hints and discovered T3 instance entries.
func (r *Resolver) Invalidate() {
	if r == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.appStorageCache = make(map[string]cachedHint)
	r.vscdbCache = make(map[string]cachedVSCDBHint)
	r.oauthCache = make(map[string]cachedHint)
	r.t3SettingsCache = make(map[string]cachedT3Instances)
}

func statFileStamp(path string) (fileStamp, error) {
	info, err := os.Stat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return fileStamp{exists: false}, nil
		}
		return fileStamp{}, err
	}
	return fileStamp{
		exists:      true,
		size:        info.Size(),
		modTimeNano: info.ModTime().UnixNano(),
	}, nil
}

// ReadAppStorageHint returns the cached app_storage.json hint when (mtime, size) is unchanged.
// Transient read/parse errors are never cached so recovery happens immediately on the next call.
func (r *Resolver) ReadAppStorageHint(path string) (parser.LocalAccountHint, error) {
	clean := filepath.Clean(strings.TrimSpace(path))
	if clean == "" || clean == "." {
		return parser.LocalAccountHint{}, os.ErrNotExist
	}
	stamp, err := statFileStamp(clean)
	if err != nil {
		return parser.LocalAccountHint{}, err
	}
	if !stamp.exists {
		r.mu.Lock()
		delete(r.appStorageCache, clean)
		r.mu.Unlock()
		return parser.LocalAccountHint{}, os.ErrNotExist
	}

	r.mu.Lock()
	if ent, ok := r.appStorageCache[clean]; ok && ent.stamp == stamp {
		r.mu.Unlock()
		return ent.hint, nil
	}
	readFn := r.readAppStorageFn
	r.mu.Unlock()

	hint, err := readFn(clean)
	if err != nil {
		return parser.LocalAccountHint{}, err
	}

	r.mu.Lock()
	if len(r.appStorageCache) >= maxCacheEntries {
		r.appStorageCache = make(map[string]cachedHint)
	}
	r.appStorageCache[clean] = cachedHint{stamp: stamp, hint: hint}
	r.mu.Unlock()
	return hint, nil
}

// ReadIDEVSCDBHint returns the cached state.vscdb hint when BOTH state.vscdb and its sibling
// state.vscdb-wal have unchanged (mtime, size), avoiding repeated SQLite snapshot copies/opens.
func (r *Resolver) ReadIDEVSCDBHint(path string) (parser.LocalAccountHint, error) {
	clean := filepath.Clean(strings.TrimSpace(path))
	if clean == "" || clean == "." {
		return parser.LocalAccountHint{}, os.ErrNotExist
	}
	mainStamp, err := statFileStamp(clean)
	if err != nil {
		return parser.LocalAccountHint{}, err
	}
	if !mainStamp.exists {
		r.mu.Lock()
		delete(r.vscdbCache, clean)
		r.mu.Unlock()
		return parser.LocalAccountHint{}, os.ErrNotExist
	}
	walStamp, walErr := statFileStamp(clean + "-wal")
	if walErr != nil {
		return parser.LocalAccountHint{}, walErr
	}
	stamp := vscdbStamp{main: mainStamp, wal: walStamp}

	r.mu.Lock()
	if ent, ok := r.vscdbCache[clean]; ok && ent.stamp == stamp {
		r.mu.Unlock()
		return ent.hint, nil
	}
	readFn := r.readIDEVSCDBFn
	r.mu.Unlock()

	hint, err := readFn(clean)
	if err != nil {
		return parser.LocalAccountHint{}, err
	}

	r.mu.Lock()
	if len(r.vscdbCache) >= maxCacheEntries {
		r.vscdbCache = make(map[string]cachedVSCDBHint)
	}
	r.vscdbCache[clean] = cachedVSCDBHint{stamp: stamp, hint: hint}
	r.mu.Unlock()
	return hint, nil
}

// ReadOAuthTokenHint returns the cached OAuth token hint when (mtime, size) is unchanged.
func (r *Resolver) ReadOAuthTokenHint(path string) (parser.LocalAccountHint, error) {
	clean := filepath.Clean(strings.TrimSpace(path))
	if clean == "" || clean == "." {
		return parser.LocalAccountHint{}, os.ErrNotExist
	}
	stamp, err := statFileStamp(clean)
	if err != nil {
		return parser.LocalAccountHint{}, err
	}
	if !stamp.exists {
		r.mu.Lock()
		delete(r.oauthCache, clean)
		r.mu.Unlock()
		return parser.LocalAccountHint{}, os.ErrNotExist
	}

	r.mu.Lock()
	if ent, ok := r.oauthCache[clean]; ok && ent.stamp == stamp {
		r.mu.Unlock()
		return ent.hint, nil
	}
	readFn := r.readOAuthTokenFn
	r.mu.Unlock()

	hint, err := readFn(clean)
	if err != nil {
		return parser.LocalAccountHint{}, err
	}

	r.mu.Lock()
	if len(r.oauthCache) >= maxCacheEntries {
		r.oauthCache = make(map[string]cachedHint)
	}
	r.oauthCache[clean] = cachedHint{stamp: stamp, hint: hint}
	r.mu.Unlock()
	return hint, nil
}

// DiscoverT3Instances returns cached eligible T3 Code Antigravity instances when
// <userdataDir>/settings.json (mtime, size) and default brain dir presence are unchanged.
func (r *Resolver) DiscoverT3Instances(userdataDir, cachesDir string, skipProxyAndAPIKey bool) ([]parser.T3Instance, error) {
	ud := filepath.Clean(strings.TrimSpace(userdataDir))
	cd := filepath.Clean(strings.TrimSpace(cachesDir))
	if ud == "" || ud == "." {
		return nil, nil
	}

	settingsPath := filepath.Join(ud, "settings.json")
	settingsStamp, err := statFileStamp(settingsPath)
	if err != nil {
		return nil, err
	}
	if !settingsStamp.exists {
		return nil, nil
	}

	defSum := sha256.Sum256([]byte("antigravity"))
	defBrain := filepath.Join(ud, "providers", "antigravity", hex.EncodeToString(defSum[:]), "antigravity-acp", "brain")
	_, defErr := os.Stat(defBrain)
	stamp := t3SettingsStamp{
		settings:           settingsStamp,
		defaultBrainExists: defErr == nil,
	}

	cacheKey := ud + "|" + cd + "|"
	if skipProxyAndAPIKey {
		cacheKey += "1"
	} else {
		cacheKey += "0"
	}

	r.mu.Lock()
	if ent, ok := r.t3SettingsCache[cacheKey]; ok && ent.stamp == stamp {
		out := make([]parser.T3Instance, len(ent.instances))
		copy(out, ent.instances)
		r.mu.Unlock()
		return out, nil
	}
	discFn := r.discoverT3Fn
	r.mu.Unlock()

	instances, err := discFn(userdataDir, cachesDir, skipProxyAndAPIKey)
	if err != nil {
		return nil, err
	}

	r.mu.Lock()
	if len(r.t3SettingsCache) >= maxCacheEntries {
		r.t3SettingsCache = make(map[string]cachedT3Instances)
	}
	stored := make([]parser.T3Instance, len(instances))
	copy(stored, instances)
	r.t3SettingsCache[cacheKey] = cachedT3Instances{stamp: stamp, instances: stored}
	r.mu.Unlock()
	return instances, nil
}

// Resolve strictly resolves a single client's local account identity ONLY from its own
// configured profile (never borrowing IDE -> App/CLI OAuth, preserving IsGcpTos across all paths).
// Returns (hint, transientErr) where transientErr is true when an existing credential file failed
// to read or parse transiently.
func (r *Resolver) Resolve(cfg *config.DeviceConfig, src Source) (Hint, bool) {
	hint := Hint{T3InstanceID: src.T3InstanceID}
	if cfg == nil {
		return hint, false
	}

	switch src.ClientApp {
	case "t3-code":
		hint.AccountEmail = strings.ToLower(strings.TrimSpace(src.AccountEmail))
		hint.IsGcpTos = src.IsGcpTos
		if src.OAuthTokenPath != "" {
			if h, err := r.ReadOAuthTokenHint(src.OAuthTokenPath); err == nil {
				if h.Email != "" {
					hint.AccountEmail = h.Email
				}
				if h.IsGcpTos {
					hint.IsGcpTos = true
				}
			}
		}
		return hint, false

	case "antigravity-app":
		hadTransientErr := false
		anyAppFileExists := false
		seenApp := make(map[string]struct{})
		for _, g := range cfg.Groups {
			if g.AccountFilter.AppStoragePath == nil || strings.TrimSpace(*g.AccountFilter.AppStoragePath) == "" {
				continue
			}
			p := filepath.Clean(strings.TrimSpace(*g.AccountFilter.AppStoragePath))
			if _, dup := seenApp[p]; dup {
				continue
			}
			seenApp[p] = struct{}{}
			h, err := r.ReadAppStorageHint(p)
			if err == nil {
				anyAppFileExists = true
				if h.Email != "" || h.IsGcpTos {
					hint.AccountEmail = h.Email
					hint.IsGcpTos = h.IsGcpTos
					return hint, false
				}
			} else if !errors.Is(err, os.ErrNotExist) {
				hadTransientErr = true
				anyAppFileExists = true
			}
		}
		if !anyAppFileExists && !hadTransientErr {
			seenIDE := make(map[string]struct{})
			for _, g := range cfg.Groups {
				if g.AccountFilter.IDEVSCDBPath == nil || strings.TrimSpace(*g.AccountFilter.IDEVSCDBPath) == "" {
					continue
				}
				p := filepath.Clean(strings.TrimSpace(*g.AccountFilter.IDEVSCDBPath))
				if _, dup := seenIDE[p]; dup {
					continue
				}
				seenIDE[p] = struct{}{}
				h, err := r.ReadIDEVSCDBHint(p)
				if err == nil {
					if h.Email != "" || h.IsGcpTos {
						hint.AccountEmail = h.Email
						hint.IsGcpTos = h.IsGcpTos
						return hint, false
					}
				} else if !errors.Is(err, os.ErrNotExist) {
					hadTransientErr = true
				}
			}
		}
		return hint, hadTransientErr

	case "antigravity-ide":
		// Strictly read ide_vscdb_path ONLY; NEVER fall back to App or CLI OAuth!
		hadTransientErr := false
		seenIDE := make(map[string]struct{})
		for _, g := range cfg.Groups {
			if g.AccountFilter.IDEVSCDBPath == nil || strings.TrimSpace(*g.AccountFilter.IDEVSCDBPath) == "" {
				continue
			}
			p := filepath.Clean(strings.TrimSpace(*g.AccountFilter.IDEVSCDBPath))
			if _, dup := seenIDE[p]; dup {
				continue
			}
			seenIDE[p] = struct{}{}
			h, err := r.ReadIDEVSCDBHint(p)
			if err == nil {
				if h.Email != "" || h.IsGcpTos {
					hint.AccountEmail = h.Email
					hint.IsGcpTos = h.IsGcpTos
					return hint, false
				}
			} else if !errors.Is(err, os.ErrNotExist) {
				hadTransientErr = true
			}
		}
		return hint, hadTransientErr

	case "antigravity-cli":
		// Strictly read cli_oauth_token_paths ONLY; no cli-*.log text scraping.
		hadTransientErr := false
		seenCLI := make(map[string]struct{})
		for _, g := range cfg.Groups {
			for _, rawP := range g.AccountFilter.CLIOAuthTokenPaths {
				trimmed := strings.TrimSpace(rawP)
				if trimmed == "" {
					continue
				}
				p := filepath.Clean(trimmed)
				if _, dup := seenCLI[p]; dup {
					continue
				}
				seenCLI[p] = struct{}{}
				h, err := r.ReadOAuthTokenHint(p)
				if err == nil {
					if h.Email != "" || h.IsGcpTos {
						hint.AccountEmail = h.Email
						hint.IsGcpTos = h.IsGcpTos
						return hint, false
					}
				} else if !errors.Is(err, os.ErrNotExist) {
					hadTransientErr = true
				}
			}
		}
		return hint, hadTransientErr

	default:
		// Unknown / acp-other client: do NOT borrow App, IDE, or CLI credentials.
		return hint, false
	}
}
