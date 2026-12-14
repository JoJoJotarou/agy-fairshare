package syncer

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/identity"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/spool"
)

const (
	defaultScanInterval            = 5 * time.Second
	defaultMaintenanceInterval     = 5 * time.Minute
	defaultFutureMaxRetries        = 5
	defaultFutureMaxTTL            = 10 * time.Minute
	defaultFutureRetryBackoff      = 15 * time.Second
	defaultImmediateFlushEvents    = 50
	idleWatermarkHeartbeatInterval = 15 * time.Minute
	DefaultMaxLogBytes             = int64(5 << 20) // 5 MiB
)

// IdentityHint represents the strictly in-memory local account identity for a watch source.
type IdentityHint struct {
	AccountEmail string
	T3InstanceID string
	IsGcpTos     bool
}

// IdentityResolver optionally overrides how local account hints are resolved (useful for testing).
type IdentityResolver func(clientApp, rootPath, t3InstanceID string) IdentityHint

// CommandRunner executes an external command (e.g. `agy usage --json`) under ctx and returns stdout.
// Injectable for deterministic testing without spawning real subprocesses.
type CommandRunner func(ctx context.Context, binaryPath string, args ...string) ([]byte, error)

type futureRetryState struct {
	firstSeen time.Time
	attempts  int
}

type sentAnchorSnapshot struct {
	remainingPct float64
	resetAt      *string
	source       string
	sentAt       time.Time
}

type groupRuntime struct {
	binding                   config.GroupBinding
	token                     string
	revoked                   bool
	etag                      string
	lastStatePoll             time.Time
	lastAnchorSent            time.Time
	lastSentAnchors           map[string]sentAnchorSnapshot
	windowResetAt             map[string]time.Time
	windowAwaitingSince       map[string]time.Time
	lastCLIProbe              time.Time
	cliProbeFails             int
	nextCLIProbeAfter         time.Time
	lastObservedAt            time.Time
	latestMinRemainingPct     *float64
	lastConfirmedFlushedUntil time.Time
	pendingScannedAt          time.Time
	spoolBlocked              bool
	firstQueuedAt             time.Time
	lastQueuedAt              time.Time
	consecutiveFails          int
	nextRetryAfter            time.Time
	nextFlushRetryAfter       time.Time
	nextIdleHeartbeatAfter    time.Time
	futureRetries             map[string]futureRetryState
}

// RotatingLogWriter is a thread-safe, cross-platform io.Writer that appends to path
// and automatically rotates to <path>.1 whenever the file would exceed maxBytes (default 5 MiB).
type RotatingLogWriter struct {
	mu       sync.Mutex
	path     string
	maxBytes int64
}

// NewRotatingLogWriter creates a RotatingLogWriter targeting path with a size limit of maxBytes
// (defaults to DefaultMaxLogBytes = 5 MiB when maxBytes <= 0).
func NewRotatingLogWriter(path string, maxBytes int64) *RotatingLogWriter {
	if maxBytes <= 0 {
		maxBytes = DefaultMaxLogBytes
	}
	return &RotatingLogWriter{
		path:     strings.TrimSpace(path),
		maxBytes: maxBytes,
	}
}

// Write appends p to the log file, rotating the existing file to <path>.1 if writing p
// would exceed maxBytes.
func (w *RotatingLogWriter) Write(p []byte) (int, error) {
	if w == nil || w.path == "" {
		return len(p), nil
	}
	w.mu.Lock()
	defer w.mu.Unlock()

	if err := os.MkdirAll(filepath.Dir(w.path), 0o700); err != nil {
		return 0, err
	}
	if st, err := os.Stat(w.path); err == nil && st.Size()+int64(len(p)) > w.maxBytes {
		// Copy+truncate preserves open file descriptors held by launchd/systemd.
		_ = RotateLogCopyTruncate(w.path, 1)
	}
	f, err := os.OpenFile(w.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return 0, err
	}
	n, writeErr := f.Write(p)
	closeErr := f.Close()
	if writeErr != nil {
		return n, writeErr
	}
	if closeErr != nil {
		return n, closeErr
	}
	return n, nil
}

// RotateLogCopyTruncate rotates path to <path>.1 via copy+truncate when path exceeds maxBytes.
// Copy+truncate preserves open file descriptors held by OS service managers (launchd/systemd).
func RotateLogCopyTruncate(path string, maxBytes int64) error {
	if strings.TrimSpace(path) == "" {
		return nil
	}
	if maxBytes <= 0 {
		maxBytes = DefaultMaxLogBytes
	}
	st, err := os.Stat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if st.IsDir() || st.Size() <= maxBytes {
		return nil
	}

	backup := path + ".1"
	in, err := os.Open(path)
	if err != nil {
		return err
	}
	out, err := os.OpenFile(backup, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		_ = in.Close()
		return err
	}
	_, copyErr := io.Copy(out, in)
	closeOutErr := out.Close()
	_ = in.Close()
	if copyErr != nil {
		return copyErr
	}
	if closeOutErr != nil {
		return closeOutErr
	}
	return os.Truncate(path, 0)
}

// Daemon coordinates multi-group log scanning, durable spooling, T3 cache & CLI quota anchor
// submission, ETag state caching, conversation ownership isolation, and persistent 401 revocation.
type Daemon struct {
	cfg              *config.DeviceConfig
	dataDir          string
	configPath       string
	tokens           *config.TokenStore
	router           *identity.Router
	spool            *spool.Spool
	scan             *spool.ScanStore
	syncState        *spool.SyncStore
	backfills        *spool.BackfillStore
	turnAccounts     *spool.TurnAccountStore
	identity         *identity.Resolver
	client           *Client
	logger           *log.Logger
	identityResolver IdentityResolver
	cmdRunner        CommandRunner
	nowFunc          func() time.Time
	scanInterval     time.Duration
	logPath          string
	maxLogBytes      int64
	futureMaxRetries int
	futureMaxTTL     time.Duration
	backfillOnly     bool

	mu                      sync.Mutex
	groups                  map[string]*groupRuntime
	groupOrder              []string
	bindingKeyByOriginGroup map[string]string
	anchorCacheSeen         map[string]time.Time // cachePath -> last modtime submitted
	lastMaintenanceAt       time.Time
	lastConfigProxy         string
}

// DaemonOption customizes Daemon construction.
type DaemonOption func(*Daemon)

// WithClient overrides the HTTP Client used by Daemon.
func WithClient(c *Client) DaemonOption {
	return func(d *Daemon) { d.client = c }
}

// WithConfigPath enables persisting config.json when Hub updates member google_email.
func WithConfigPath(path string) DaemonOption {
	return func(d *Daemon) { d.configPath = strings.TrimSpace(path) }
}

// WithLogger overrides the diagnostic logger (never logs emails, tokens, prompts, or file paths).
func WithLogger(l *log.Logger) DaemonOption {
	return func(d *Daemon) { d.logger = l }
}

// WithLogFile configures a size-bounded rotating log file (default 5 MiB -> <path>.1) for the daemon logger.
func WithLogFile(path string, maxBytes int64) DaemonOption {
	return func(d *Daemon) {
		cleanPath := strings.TrimSpace(path)
		if cleanPath == "" {
			return
		}
		if maxBytes <= 0 {
			maxBytes = DefaultMaxLogBytes
		}
		d.logPath = cleanPath
		d.maxLogBytes = maxBytes
		d.logger = log.New(NewRotatingLogWriter(cleanPath, maxBytes), "[agy-fairshare] ", log.LstdFlags)
	}
}

// WithScanInterval overrides the main daemon tick interval (default 5s; useful in tests).
func WithScanInterval(interval time.Duration) DaemonOption {
	return func(d *Daemon) {
		if interval > 0 {
			d.scanInterval = interval
		}
	}
}

// WithIdentityResolver overrides local account identity resolution.
func WithIdentityResolver(fn IdentityResolver) DaemonOption {
	return func(d *Daemon) { d.identityResolver = fn }
}

// WithCommandRunner overrides subprocess execution for `agy usage --json` fallback probes.
func WithCommandRunner(fn CommandRunner) DaemonOption {
	return func(d *Daemon) { d.cmdRunner = fn }
}

// WithNowFunc overrides the clock for deterministic testing.
func WithNowFunc(fn func() time.Time) DaemonOption {
	return func(d *Daemon) { d.nowFunc = fn }
}

// WithBackfillOnly skips live spool/revocation disk mutations during NewDaemon so
// `backfill` / `--dry-run` / `--list` / `--rollback` can safely run alongside a live `run` daemon.
func WithBackfillOnly() DaemonOption {
	return func(d *Daemon) { d.backfillOnly = true }
}

func cliTokenEnvForAgy(baseEnv []string, forceFileStorage bool) []string {
	filtered := make([]string, 0, len(baseEnv)+1)
	for _, kv := range baseEnv {
		if strings.HasPrefix(kv, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=") ||
			strings.HasPrefix(kv, "AGY_ACP_FORCE_FILE_TOKEN_STORAGE=") ||
			strings.HasPrefix(kv, "AGY_ACP_FORCE_FILE_STORAGE=") {
			continue
		}
		filtered = append(filtered, kv)
	}
	if forceFileStorage {
		filtered = append(filtered, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1")
	}
	return filtered
}

func (d *Daemon) hasCLIOAuthTokenFile() bool {
	if d == nil {
		return false
	}
	d.mu.Lock()
	var paths []string
	if d.cfg != nil {
		for _, g := range d.cfg.Groups {
			paths = append(paths, g.AccountFilter.CLIOAuthTokenPaths...)
		}
	}
	d.mu.Unlock()

	for _, p := range paths {
		trimmed := strings.TrimSpace(p)
		if trimmed == "" {
			continue
		}
		info, err := os.Stat(trimmed)
		if err != nil {
			continue
		}
		if info.Mode().IsRegular() && info.Size() > 0 {
			return true
		}
	}
	return false
}

func runCommandWithEnv(ctx context.Context, env []string, binaryPath string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, binaryPath, args...)
	cmd.Env = env
	return cmd.Output()
}

// NewDaemon initializes a multi-group collector daemon backed by durable spool, checkpoints,
// conversation ownership, persistent revocation, and confirmed watermark stores under dataDir.
func NewDaemon(cfg *config.DeviceConfig, tokens *config.TokenStore, dataDir string, opts ...DaemonOption) (*Daemon, error) {
	if cfg == nil {
		return nil, errors.New("nil DeviceConfig")
	}
	if tokens == nil {
		tokens = &config.TokenStore{Tokens: make(map[string]string)}
	}
	sp, err := spool.NewSpool(dataDir)
	if err != nil {
		return nil, err
	}
	scanStore, err := spool.NewScanStore(dataDir)
	if err != nil {
		return nil, err
	}
	syncStore, err := spool.NewSyncStore(dataDir)
	if err != nil {
		return nil, err
	}
	bfStore, err := spool.NewBackfillStore(dataDir)
	if err != nil {
		return nil, err
	}
	turnAccounts, err := spool.NewTurnAccountStore(dataDir)
	if err != nil {
		return nil, err
	}

	d := &Daemon{
		cfg:                     cfg,
		dataDir:                 dataDir,
		tokens:                  tokens,
		router:                  identity.NewRouter(cfg.Groups),
		spool:                   sp,
		scan:                    scanStore,
		syncState:               syncStore,
		backfills:               bfStore,
		turnAccounts:            turnAccounts,
		identity:                identity.NewResolver(),
		client:                  NewClientWithProxy(model.DefaultAgentVersion, cfg.ProxyURL),
		logger:                  log.New(os.Stderr, "[agy-fairshare] ", log.LstdFlags),
		nowFunc:                 func() time.Time { return time.Now().UTC() },
		scanInterval:            defaultScanInterval,
		maxLogBytes:             DefaultMaxLogBytes,
		futureMaxRetries:        defaultFutureMaxRetries,
		futureMaxTTL:            defaultFutureMaxTTL,
		groups:                  make(map[string]*groupRuntime, len(cfg.Groups)),
		groupOrder:              make([]string, 0, len(cfg.Groups)),
		bindingKeyByOriginGroup: make(map[string]string, len(cfg.Groups)),
		anchorCacheSeen:         make(map[string]time.Time),
		lastConfigProxy:         strings.TrimSpace(cfg.ProxyURL),
	}
	d.cmdRunner = func(ctx context.Context, binaryPath string, args ...string) ([]byte, error) {
		return runCommandWithEnv(ctx, cliTokenEnvForAgy(os.Environ(), d.hasCLIOAuthTokenFile()), binaryPath, args...)
	}

	for _, opt := range opts {
		if opt != nil {
			opt(d)
		}
	}
	if d.client != nil && d.client.ConfigProxy() == "" && strings.TrimSpace(cfg.ProxyURL) != "" {
		d.client.SetConfigProxy(cfg.ProxyURL)
	}

	groupIDCounts := make(map[string]int, len(cfg.Groups))
	for _, g := range cfg.Groups {
		groupIDCounts[g.GroupID]++
	}

	for _, g := range cfg.Groups {
		compositeKey := config.BindingKey(g.HubURL, g.GroupID)
		allowLegacyBare := groupIDCounts[g.GroupID] == 1
		storageKey := g.GroupID
		if !allowLegacyBare {
			storageKey = compositeKey
		} else if _, ok := tokens.Get(compositeKey); ok {
			storageKey = compositeKey
		}

		if !d.backfillOnly {
			// Isolate spool per enrollment identity (hub_origin | group_id | user_id).
			if qPath, err := sp.EnsureEnrollment(storageKey, g.HubURL, g.UserID); err != nil {
				return nil, fmt.Errorf("ensure spool enrollment for group %q: %w", g.GroupID, err)
			} else if qPath != "" {
				d.logger.Printf("quarantined previous spool for group %s after enrollment change", g.GroupID)
			}
		}

		tok, _ := tokens.GetForBinding(g.HubURL, g.GroupID, allowLegacyBare)
		isRevoked := false
		if tok != "" {
			if syncStore.IsRevoked(storageKey, tok) {
				isRevoked = true
				// Ensure stale state cache is removed for already-revoked group.
				if !d.backfillOnly && g.StateCachePath != "" {
					_ = os.Remove(g.StateCachePath)
				}
			} else if !d.backfillOnly && syncStore.HasRevokedEntry(storageKey) {
				// Re-enrollment replaced the token -> automatically clear stale revocation!
				_ = syncStore.ClearRevoked(storageKey)
			}
		}

		confirmedWM := initialGroupWatermark(storageKey, g, syncStore)
		d.groups[storageKey] = &groupRuntime{
			binding:                   g,
			token:                     tok,
			revoked:                   isRevoked,
			lastSentAnchors:           make(map[string]sentAnchorSnapshot),
			windowResetAt:             make(map[string]time.Time),
			windowAwaitingSince:       make(map[string]time.Time),
			lastConfirmedFlushedUntil: confirmedWM,
			futureRetries:             make(map[string]futureRetryState),
		}
		d.bindingKeyByOriginGroup[config.NormalizeHubOrigin(g.HubURL)+"|"+g.GroupID] = storageKey
		d.groupOrder = append(d.groupOrder, storageKey)
	}

	return d, nil
}

func (d *Daemon) keyForBinding(b *config.GroupBinding) string {
	if b == nil {
		return ""
	}
	d.mu.Lock()
	key, ok := d.bindingKeyByOriginGroup[config.NormalizeHubOrigin(b.HubURL)+"|"+b.GroupID]
	d.mu.Unlock()
	if ok {
		return key
	}
	return b.GroupID
}

func (d *Daemon) currentRouter() *identity.Router {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.router
}

func (d *Daemon) snapshotConfig() config.DeviceConfig {
	d.mu.Lock()
	defer d.mu.Unlock()
	return cloneDeviceConfig(d.cfg)
}

func (d *Daemon) syncClientProxy() {
	if d == nil || d.client == nil {
		return
	}
	d.mu.Lock()
	cur := ""
	if d.cfg != nil {
		cur = strings.TrimSpace(d.cfg.ProxyURL)
	}
	changed := cur != d.lastConfigProxy
	if changed {
		d.lastConfigProxy = cur
	}
	d.mu.Unlock()
	if changed {
		d.client.SetConfigProxy(cur)
	}
}

func cloneDeviceConfig(src *config.DeviceConfig) config.DeviceConfig {
	if src == nil {
		return config.DeviceConfig{}
	}
	cp := *src
	if src.WatchRoots != nil {
		cp.WatchRoots = append([]config.WatchRoot(nil), src.WatchRoots...)
	}
	if src.Groups != nil {
		cp.Groups = make([]config.GroupBinding, len(src.Groups))
		for i, g := range src.Groups {
			gc := g
			if g.AccountFilter.FamilyEmails != nil {
				gc.AccountFilter.FamilyEmails = append([]string(nil), g.AccountFilter.FamilyEmails...)
			}
			if g.AccountFilter.T3Instances != nil {
				gc.AccountFilter.T3Instances = append([]string(nil), g.AccountFilter.T3Instances...)
			}
			if g.AccountFilter.TrustedClients != nil {
				gc.AccountFilter.TrustedClients = append([]string(nil), g.AccountFilter.TrustedClients...)
			}
			if g.AccountFilter.CLIOAuthTokenPaths != nil {
				gc.AccountFilter.CLIOAuthTokenPaths = append([]string(nil), g.AccountFilter.CLIOAuthTokenPaths...)
			}
			cp.Groups[i] = gc
		}
	}
	return cp
}

func initialGroupWatermark(storageKey string, g config.GroupBinding, syncStore *spool.SyncStore) time.Time {
	if syncStore != nil {
		if ts, ok := syncStore.GetWatermark(storageKey); ok {
			return ts
		}
	}
	if strings.TrimSpace(g.EnrolledAt) != "" {
		if ts, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(g.EnrolledAt)); err == nil {
			return ts.UTC()
		}
	}
	return time.Unix(0, 0).UTC()
}

func (d *Daemon) now() time.Time {
	if d.nowFunc != nil {
		return d.nowFunc().UTC()
	}
	return time.Now().UTC()
}

// Spool returns the underlying durable Spool (useful for inspection and testing).
func (d *Daemon) Spool() *spool.Spool {
	return d.spool
}

// IsGroupRevoked returns true if Hub returned HTTP 401 for groupID or storageKey (persisted across restarts).
func (d *Daemon) IsGroupRevoked(groupID string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	if gr, ok := d.groups[groupID]; ok {
		return gr.revoked
	}
	for _, gr := range d.groups {
		if gr.binding.GroupID == groupID && gr.revoked {
			return true
		}
	}
	return false
}

// GroupETag returns the currently cached ETag for groupID.
func (d *Daemon) GroupETag(groupID string) string {
	d.mu.Lock()
	defer d.mu.Unlock()
	gr, ok := d.groups[groupID]
	if !ok {
		return ""
	}
	return gr.etag
}

// LastConfirmedFlushedUntil returns the last Hub-acknowledged live logs_flushed_until watermark for groupID.
func (d *Daemon) LastConfirmedFlushedUntil(groupID string) time.Time {
	d.mu.Lock()
	defer d.mu.Unlock()
	gr, ok := d.groups[groupID]
	if !ok {
		return time.Time{}
	}
	return gr.lastConfirmedFlushedUntil
}

// RecordConversationOwner records verified ownership of a conversation in local state/scan.json.
func (d *Daemon) RecordConversationOwner(rootID, conversationID, email, groupID string, verifiedAt time.Time) error {
	if verifiedAt.IsZero() {
		verifiedAt = d.now()
	}
	key := conversationOwnerKey(rootID, conversationID)
	d.scan.SetOwner(key, spool.ConversationOwner{
		Email:      strings.ToLower(strings.TrimSpace(email)),
		GroupID:    strings.TrimSpace(groupID),
		VerifiedAt: verifiedAt.UTC().Format("2006-01-02T15:04:05Z"),
	})
	return d.scan.Save()
}

// ConversationOwner returns the persisted owner for (rootID, conversationID).
func (d *Daemon) ConversationOwner(rootID, conversationID string) (spool.ConversationOwner, bool) {
	return d.scan.GetOwner(conversationOwnerKey(rootID, conversationID))
}

func conversationOwnerKey(rootID, conversationID string) string {
	return strings.TrimSpace(rootID) + "|" + strings.TrimSpace(conversationID)
}

// waitWhileAllRevoked logs a single notice, flushes local state, and parks in low-power idle
// until ctx is cancelled so launchd/systemd do not enter an infinite crash-restart loop.
func (d *Daemon) waitWhileAllRevoked(ctx context.Context) error {
	d.logger.Printf("all configured groups have been revoked (HTTP 401); idling cleanly until re-enrolled or stopped")
	_ = d.scan.Save()
	<-ctx.Done()
	return nil
}

// Run starts the lightweight multi-group collector loop with debounce upload,
// periodic watch-root/T3 cache scanning, CLI quota fallback probing, ETag state polling,
// and periodic log rotation / turn-accounts compaction.
func (d *Daemon) Run(ctx context.Context) error {
	if d.allGroupsRevoked() {
		return d.waitWhileAllRevoked(ctx)
	}

	scanInterval := d.scanInterval
	if scanInterval <= 0 {
		scanInterval = defaultScanInterval
	}
	ticker := time.NewTicker(scanInterval)
	defer ticker.Stop()

	// Perform an immediate initial scan & state sync on startup.
	d.ScanLogs()
	_ = d.FlushDueGroups(ctx, true)
	_ = d.SendIdleWatermarks(ctx)
	_ = d.ScanAndSubmitT3Anchors(ctx, false)
	d.PollStates(ctx, true)
	_ = d.ProbeCLIQuotaAnchors(ctx, false)
	d.runPeriodicMaintenance()

	if d.allGroupsRevoked() {
		return d.waitWhileAllRevoked(ctx)
	}

	for {
		select {
		case <-ctx.Done():
			// Best-effort scan state flush on shutdown.
			_ = d.scan.Save()
			return ctx.Err()
		case <-ticker.C:
			if d.allGroupsRevoked() {
				return d.waitWhileAllRevoked(ctx)
			}
			d.ScanLogs()
			_ = d.FlushDueGroups(ctx, false)
			_ = d.SendIdleWatermarks(ctx)
			_ = d.ScanAndSubmitT3Anchors(ctx, false)
			d.PollStates(ctx, false)
			_ = d.ProbeCLIQuotaAnchors(ctx, false)
			d.runPeriodicMaintenance()
		}
	}
}

// runPeriodicMaintenance performs low-frequency housekeeping: compacting turn-accounts.jsonl
// when needed and rotating dataDir/daemon.log if it grew beyond maxLogBytes.
func (d *Daemon) runPeriodicMaintenance() {
	now := d.now()
	d.mu.Lock()
	if !d.lastMaintenanceAt.IsZero() && now.Sub(d.lastMaintenanceAt) < defaultMaintenanceInterval {
		d.mu.Unlock()
		return
	}
	d.lastMaintenanceAt = now
	d.mu.Unlock()

	if d.turnAccounts != nil {
		if _, err := d.turnAccounts.CompactIfNeeded(); err != nil {
			d.logger.Printf("turn-accounts compaction error: %v", err)
		}
	}
	if d.logPath != "" {
		_ = RotateLogCopyTruncate(d.logPath, d.maxLogBytes)
	}
}

// RunOnce executes a single synchronous scan -> flush -> anchor -> state poll -> CLI fallback cycle.
// Returns a non-nil error whenever any upload or spool acknowledgement fails.
func (d *Daemon) RunOnce(ctx context.Context) error {
	d.ScanLogs()
	var errs []error
	if err := d.FlushDueGroups(ctx, true); err != nil {
		errs = append(errs, err)
	}
	if err := d.ScanAndSubmitT3Anchors(ctx, true); err != nil {
		errs = append(errs, err)
	}
	if d.pollStatesInternal(ctx, true) {
		if err := d.ScanAndSubmitT3Anchors(ctx, true); err != nil {
			errs = append(errs, err)
		}
		d.pollStatesInternal(ctx, true)
	}
	if err := d.ProbeCLIQuotaAnchors(ctx, true); err != nil {
		errs = append(errs, err)
	}
	return errors.Join(errs...)
}

// SendIdleWatermarks sends a lightweight empty-events POST /v1/ingest heartbeat
// when a group's local spool is empty, unblocked, and at least idleWatermarkHeartbeatInterval (15m)
// has elapsed since its last confirmed logs_flushed_until watermark (or confirmedWM is zero).
// Preserves all P1-6 invariants and never blocks normal event uploads on failure.
func (d *Daemon) SendIdleWatermarks(ctx context.Context) error {
	if d == nil || d.client == nil {
		return nil
	}
	d.syncClientProxy()
	now := d.now()
	var errs []error

	for _, groupID := range d.groupOrder {
		d.mu.Lock()
		gr := d.groups[groupID]
		if gr == nil || gr.revoked || gr.token == "" {
			d.mu.Unlock()
			continue
		}
		if now.Before(gr.nextRetryAfter) || now.Before(gr.nextIdleHeartbeatAfter) {
			d.mu.Unlock()
			continue
		}
		hubURL := gr.binding.HubURL
		token := gr.token
		confirmedWM := gr.lastConfirmedFlushedUntil
		scannedAt := gr.pendingScannedAt
		spoolBlocked := gr.spoolBlocked
		d.mu.Unlock()

		// Strict P1-6 gates: never advance watermark while spool is blocked, before a clean scan,
		// or before idleWatermarkHeartbeatInterval has elapsed since confirmedWM.
		if spoolBlocked || scannedAt.IsZero() || !scannedAt.After(confirmedWM) {
			continue
		}
		if !confirmedWM.IsZero() && scannedAt.Sub(confirmedWM) < idleWatermarkHeartbeatInterval {
			continue
		}
		pendingCount, err := d.spool.Len(groupID)
		if err != nil || pendingCount > 0 {
			continue
		}

		if _, err := d.client.SendWatermarkHeartbeat(ctx, hubURL, token, scannedAt); err != nil {
			if errors.Is(err, ErrUnauthorized) {
				d.markGroupRevoked(groupID)
				continue
			}
			var httpErr *HTTPStatusError
			if errors.As(err, &httpErr) && httpErr.StatusCode == http.StatusBadRequest {
				d.logger.Printf("idle watermark heartbeat rejected (HTTP 400) for group %s; backing off for %v", groupID, idleWatermarkHeartbeatInterval)
				d.setIdleHeartbeatBackoff(groupID, d.now().Add(idleWatermarkHeartbeatInterval))
				continue
			}
			d.logger.Printf("idle watermark heartbeat error for group %s: %v", groupID, err)
			d.setIdleHeartbeatBackoff(groupID, d.now().Add(1*time.Minute))
			errs = append(errs, fmt.Errorf("idle watermark %s: %w", groupID, err))
			continue
		}

		// Re-verify spool is still empty and group is unblocked/active before committing watermark.
		rem, remErr := d.spool.Len(groupID)
		if remErr != nil || rem > 0 {
			continue
		}
		d.mu.Lock()
		grAfter := d.groups[groupID]
		stillSafe := grAfter != nil && !grAfter.revoked && !grAfter.spoolBlocked
		if stillSafe {
			grAfter.nextIdleHeartbeatAfter = time.Time{}
		}
		d.mu.Unlock()
		if stillSafe {
			d.commitConfirmedWatermark(groupID, scannedAt)
		}
	}

	return errors.Join(errs...)
}

func (d *Daemon) setIdleHeartbeatBackoff(groupID string, until time.Time) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if gr := d.groups[groupID]; gr != nil {
		gr.nextIdleHeartbeatAfter = until
	}
}

// FlushDueGroups uploads spooled events for groups whose debounce/max-batch window has elapsed (or all if force=true).
// Returns an aggregated error if any upload, malformed HTTP 200 response, or spool acknowledgement fails.
func (d *Daemon) FlushDueGroups(ctx context.Context, force bool) error {
	d.syncClientProxy()
	now := d.now()
	debounce := time.Duration(d.cfg.Upload.DebounceSeconds) * time.Second
	if debounce <= 0 {
		debounce = time.Duration(config.DefaultDebounceSeconds) * time.Second
	}
	maxBatchWait := time.Duration(d.cfg.Upload.MaxBatchSeconds) * time.Second
	if maxBatchWait <= 0 {
		maxBatchWait = time.Duration(config.DefaultMaxBatchSeconds) * time.Second
	}

	var errs []error

	for _, groupID := range d.groupOrder {
		d.mu.Lock()
		gr := d.groups[groupID]
		if gr == nil || gr.revoked || gr.token == "" {
			d.mu.Unlock()
			continue
		}
		if !force && (now.Before(gr.nextRetryAfter) || now.Before(gr.nextFlushRetryAfter)) {
			d.mu.Unlock()
			continue
		}
		firstQ := gr.firstQueuedAt
		lastQ := gr.lastQueuedAt
		hubURL := gr.binding.HubURL
		token := gr.token
		confirmedWM := gr.lastConfirmedFlushedUntil
		scannedAt := gr.pendingScannedAt
		spoolBlocked := gr.spoolBlocked
		d.mu.Unlock()

		pendingCount, err := d.spool.Len(groupID)
		if err != nil {
			var corruptErr *spool.CorruptSpoolError
			if errors.As(err, &corruptErr) {
				d.logger.Printf("spool corruption quarantined for group %s: %v", groupID, corruptErr)
				errs = append(errs, corruptErr)
			} else {
				d.logger.Printf("spool len error for group %s: %v", groupID, err)
				errs = append(errs, fmt.Errorf("spool len %s: %w", groupID, err))
				continue
			}
		}
		if pendingCount == 0 {
			continue
		}

		if !force && pendingCount < defaultImmediateFlushEvents && !lastQ.IsZero() {
			debounced := now.Sub(lastQ) >= debounce
			maxWaited := !firstQ.IsZero() && now.Sub(firstQ) >= maxBatchWait
			if !debounced && !maxWaited {
				continue
			}
		}

		// Target watermark is scannedAt (recorded before upload); never use time.Now() if no scan occurred,
		// and never advance past confirmedWM while events for this binding remain blocked by ErrSpoolFull.
		targetWM := confirmedWM
		if !spoolBlocked && !scannedAt.IsZero() && scannedAt.After(targetWM) {
			targetWM = scannedAt
		}

		hadFailure := false
		deferredIDs := make(map[string]struct{})

		for {
			remAll, lenErr := d.spool.Len(groupID)
			if lenErr != nil {
				var corruptErr *spool.CorruptSpoolError
				if errors.As(lenErr, &corruptErr) {
					d.logger.Printf("spool corruption quarantined for group %s: %v", groupID, corruptErr)
					errs = append(errs, corruptErr)
				} else {
					errs = append(errs, fmt.Errorf("spool len %s: %w", groupID, lenErr))
					hadFailure = true
					break
				}
			}
			if remAll == 0 {
				break
			}

			events, peekErr := d.spool.PeekExcluding(groupID, MaxIngestBatchEvents, MaxIngestBatchBytes-1024, deferredIDs)
			if peekErr != nil {
				var corruptErr *spool.CorruptSpoolError
				if errors.As(peekErr, &corruptErr) {
					d.logger.Printf("spool corruption quarantined for group %s: %v", groupID, corruptErr)
					errs = append(errs, corruptErr)
				} else {
					errs = append(errs, fmt.Errorf("spool peek %s: %w", groupID, peekErr))
					hadFailure = true
					break
				}
			}
			if len(events) == 0 {
				break
			}

			// P1-6: Only the final chunk that drains the entire queue (with no ErrSpoolFull backpressure)
			// may carry targetWM (scannedAt). Intermediate or blocked chunks carry lastConfirmedFlushedUntil!
			isFinalChunk := !spoolBlocked && len(deferredIDs) == 0 && len(events) == remAll
			_, chunkErr := d.sendLiveChunkWithSplit(ctx, groupID, hubURL, token, events, confirmedWM, targetWM, isFinalChunk, deferredIDs)
			if chunkErr != nil {
				if errors.Is(chunkErr, ErrUnauthorized) {
					d.markGroupRevoked(groupID)
				} else {
					d.recordGroupFailure(groupID, d.now())
					d.logger.Printf("ingest error for group %s: %v", groupID, chunkErr)
					errs = append(errs, fmt.Errorf("group %s: %w", groupID, chunkErr))
				}
				hadFailure = true
				break
			}
		}

		// P1-6: Advance logs_flushed_until ONLY after ALL scanned/spooled live events up to
		// scannedAt have been acknowledged (no failures, no spool backpressure, and no retryable events remaining).
		if !hadFailure && !d.IsGroupRevoked(groupID) {
			rem, remErr := d.spool.Len(groupID)
			if remErr == nil && rem == 0 && len(deferredIDs) == 0 {
				if !spoolBlocked {
					d.commitConfirmedWatermark(groupID, targetWM)
				}
				d.clearGroupQueued(groupID)
				d.clearFlushBackoff(groupID)
			} else if len(deferredIDs) > 0 {
				// Back off ONLY live flush retries for future_timestamp items; NEVER stall PollStates!
				d.recordFlushOnlyBackoff(groupID, d.now())
			}
		}
	}

	return errors.Join(errs...)
}

// sendLiveChunkWithSplit sends a live spool chunk, recursively halving on HTTP 413 down to 1 event
// (quarantining a single oversized event), validating HTTP 200 accounting, quarantining permanently
// invalid rejections, bounding future_timestamp retries/TTL before quarantining, and acking by explicit event_id set.
func (d *Daemon) sendLiveChunkWithSplit(
	ctx context.Context,
	groupID, hubURL, token string,
	chunk []model.UsageEvent,
	confirmedWM, targetWM time.Time,
	isFinal bool,
	deferredIDs map[string]struct{},
) (bool, error) {
	if len(chunk) == 0 {
		return false, nil
	}

	wm := confirmedWM
	if isFinal && len(deferredIDs) == 0 && targetWM.After(wm) {
		wm = targetWM
	}

	now := d.now()
	batch := model.IngestBatch{
		SchemaVersion:    model.SchemaVersion,
		BatchID:          model.DeterministicBatchID(chunk),
		ClientSentAt:     now.Format("2006-01-02T15:04:05Z"),
		LogsFlushedUntil: wm.UTC().Format("2006-01-02T15:04:05Z"),
		AgentVersion:     d.client.agentVersion(),
		IsBackfill:       false,
		Events:           chunk,
	}

	resp, err := d.client.IngestBatch(ctx, hubURL, token, batch)
	if err != nil {
		if errors.Is(err, ErrPayloadTooLarge) {
			if len(chunk) == 1 {
				// Single oversized event: quarantine it and ack out of the live queue so it doesn't wedge forever.
				qItem := spool.QuarantinedEvent{
					Event:         chunk[0],
					ErrorCode:     "payload_too_large",
					Message:       "single event exceeded HTTP 413 payload limit",
					QuarantinedAt: d.now().Format("2006-01-02T15:04:05Z"),
				}
				if qErr := d.spool.QuarantineEvents(groupID, []spool.QuarantinedEvent{qItem}); qErr != nil {
					return false, fmt.Errorf("quarantine oversized event: %w", qErr)
				}
				ackSet := map[string]struct{}{chunk[0].EventID: {}}
				if ackErr := d.spool.AckIDs(groupID, ackSet); ackErr != nil {
					var corruptErr *spool.CorruptSpoolError
					if !errors.As(ackErr, &corruptErr) {
						return false, fmt.Errorf("ack quarantined oversized event: %w", ackErr)
					}
				}
				d.logger.Printf("group %s quarantined single oversized event (HTTP 413)", groupID)
				return false, nil
			}

			// Split chunk in half and retry recursively!
			// Left half is NEVER the final chunk, so it always carries confirmedWM.
			mid := len(chunk) / 2
			leftSent, leftErr := d.sendLiveChunkWithSplit(ctx, groupID, hubURL, token, chunk[:mid], confirmedWM, targetWM, false, deferredIDs)
			if leftErr != nil {
				return leftSent, leftErr
			}
			rightSent, rightErr := d.sendLiveChunkWithSplit(ctx, groupID, hubURL, token, chunk[mid:], confirmedWM, targetWM, isFinal, deferredIDs)
			return leftSent || rightSent, rightErr
		}
		return false, err
	}

	// Separate rejected[] items into retryable (bounded future_timestamp) vs permanently invalid (quarantine).
	retryableIdx := make(map[int]struct{})
	var permanentQuarantine []spool.QuarantinedEvent
	nowAfter := d.now()
	nowStr := nowAfter.Format("2006-01-02T15:04:05Z")

	for _, rej := range resp.Rejected {
		ev := chunk[rej.Index]
		if isRetryableRejectCode(rej.ErrorCode) {
			attempts, exceeded := d.recordFutureTimestampRetry(groupID, ev.EventID, nowAfter)
			if !exceeded {
				retryableIdx[rej.Index] = struct{}{}
				deferredIDs[ev.EventID] = struct{}{}
				continue
			}
			permanentQuarantine = append(permanentQuarantine, spool.QuarantinedEvent{
				Event:         ev,
				ErrorCode:     rej.ErrorCode,
				Message:       fmt.Sprintf("%s (quarantined after %d future_timestamp retries/TTL exceeded)", rej.Message, attempts),
				QuarantinedAt: nowStr,
			})
		} else {
			permanentQuarantine = append(permanentQuarantine, spool.QuarantinedEvent{
				Event:         ev,
				ErrorCode:     rej.ErrorCode,
				Message:       rej.Message,
				QuarantinedAt: nowStr,
			})
		}
	}

	if len(permanentQuarantine) > 0 {
		if err := d.spool.QuarantineEvents(groupID, permanentQuarantine); err != nil {
			return false, fmt.Errorf("quarantine permanently rejected events: %w", err)
		}
	}

	// P0-3: Ack strictly by explicit event_id set (only non-retryable events from THIS chunk).
	ackIDs := make(map[string]struct{}, len(chunk))
	for i, ev := range chunk {
		if _, retryable := retryableIdx[i]; retryable {
			continue
		}
		ackIDs[ev.EventID] = struct{}{}
	}

	if len(ackIDs) > 0 {
		if err := d.spool.AckIDs(groupID, ackIDs); err != nil {
			var corruptErr *spool.CorruptSpoolError
			if !errors.As(err, &corruptErr) {
				return false, fmt.Errorf("spool ack_ids error: %w", err)
			}
			d.logger.Printf("spool corruption quarantined during ack for group %s: %v", groupID, corruptErr)
		}
		d.clearFutureRetriesForIDs(groupID, ackIDs)
	}

	if len(resp.Rejected) > 0 {
		d.logger.Printf("group %s ingest partial rejected=%d retryable=%d quarantined=%d accepted=%d dup=%d",
			groupID, len(resp.Rejected), len(retryableIdx), len(permanentQuarantine), resp.AcceptedCount, resp.DuplicateCount)
	}
	d.recordGroupSuccess(groupID)
	return true, nil
}

func isRetryableRejectCode(code string) bool {
	return strings.EqualFold(strings.TrimSpace(code), "future_timestamp")
}

func (d *Daemon) recordFutureTimestampRetry(groupID, eventID string, now time.Time) (attempts int, exceeded bool) {
	maxRetries := d.futureMaxRetries
	if maxRetries <= 0 {
		maxRetries = defaultFutureMaxRetries
	}
	maxTTL := d.futureMaxTTL
	if maxTTL <= 0 {
		maxTTL = defaultFutureMaxTTL
	}

	d.mu.Lock()
	defer d.mu.Unlock()
	gr := d.groups[groupID]
	if gr == nil {
		return 1, false
	}
	if gr.futureRetries == nil {
		gr.futureRetries = make(map[string]futureRetryState)
	}
	st, exists := gr.futureRetries[eventID]
	if !exists {
		st = futureRetryState{firstSeen: now}
	}
	st.attempts++
	if st.attempts >= maxRetries || now.Sub(st.firstSeen) >= maxTTL {
		delete(gr.futureRetries, eventID)
		return st.attempts, true
	}
	gr.futureRetries[eventID] = st
	return st.attempts, false
}

func (d *Daemon) clearFutureRetriesForIDs(groupID string, ids map[string]struct{}) {
	if len(ids) == 0 {
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	gr := d.groups[groupID]
	if gr == nil || len(gr.futureRetries) == 0 {
		return
	}
	for id := range ids {
		delete(gr.futureRetries, id)
	}
}

func (d *Daemon) recordFlushOnlyBackoff(groupID string, now time.Time) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if gr := d.groups[groupID]; gr != nil {
		gr.nextFlushRetryAfter = now.Add(defaultFutureRetryBackoff)
	}
}

func (d *Daemon) clearFlushBackoff(groupID string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if gr := d.groups[groupID]; gr != nil {
		gr.nextFlushRetryAfter = time.Time{}
	}
}

// PollStates fetches GET /v1/state for each active group whose state_poll_seconds interval has elapsed.
func (d *Daemon) PollStates(ctx context.Context, force bool) {
	_ = d.pollStatesInternal(ctx, force)
}

func (d *Daemon) pollStatesInternal(ctx context.Context, force bool) bool {
	d.syncClientProxy()
	pollEvery := time.Duration(d.cfg.Upload.StatePollSeconds) * time.Second
	if pollEvery <= 0 {
		pollEvery = time.Duration(config.DefaultStatePollSeconds) * time.Second
	}
	now := d.now()
	anyEmailUpdated := false

	for _, groupID := range d.groupOrder {
		d.mu.Lock()
		gr := d.groups[groupID]
		if gr == nil || gr.revoked || gr.token == "" {
			d.mu.Unlock()
			continue
		}
		due := force || gr.lastStatePoll.IsZero() || now.Sub(gr.lastStatePoll) >= pollEvery
		backoffBlocked := !force && now.Before(gr.nextRetryAfter)
		d.mu.Unlock()

		if !due || backoffBlocked {
			continue
		}
		if d.pollGroupState(ctx, groupID) {
			anyEmailUpdated = true
		}
	}
	return anyEmailUpdated
}

func (d *Daemon) pollGroupState(ctx context.Context, groupID string) bool {
	d.mu.Lock()
	gr := d.groups[groupID]
	if gr == nil || gr.revoked || gr.token == "" {
		d.mu.Unlock()
		return false
	}
	hubURL := gr.binding.HubURL
	token := gr.token
	etag := gr.etag
	statePath := gr.binding.StateCachePath
	d.mu.Unlock()

	now := d.now()
	res, err := d.client.FetchState(ctx, hubURL, token, etag)
	if err != nil {
		if errors.Is(err, ErrUnauthorized) {
			d.markGroupRevoked(groupID)
		} else {
			d.recordGroupFailure(groupID, now)
			d.logger.Printf("state poll error for group %s: %v", groupID, err)
		}
		return false
	}

	// P1-17: Commit updated ETag in memory ONLY AFTER WriteStateAtomic succeeds!
	if !res.NotModified && len(res.RawJSON) > 0 && statePath != "" {
		if err := WriteStateAtomic(statePath, res.RawJSON); err != nil {
			d.logger.Printf("write state cache error for group %s: %v", groupID, err)
			d.recordGroupFailure(groupID, now)
			return false
		}
	}

	emailUpdated := false
	var cfgCopy config.DeviceConfig
	d.mu.Lock()
	if gr := d.groups[groupID]; gr != nil {
		gr.etag = res.ETag
		gr.lastStatePoll = now
		gr.consecutiveFails = 0
		gr.nextRetryAfter = time.Time{}
		if res.State != nil {
			updateStateObservationsLocked(gr, res.State, now)
		}
		normMemberEmail := strings.ToLower(strings.TrimSpace(res.MemberEmail))
		if normMemberEmail != "" && !containsFold(gr.binding.AccountFilter.FamilyEmails, normMemberEmail) {
			if d.cfg.FindEmailConflict(gr.binding.HubURL, gr.binding.GroupID, normMemberEmail) == nil {
				// Merge (dedup-append) rather than wiping out existing locally configured family emails!
				merged := make([]string, 0, len(gr.binding.AccountFilter.FamilyEmails)+1)
				for _, existing := range gr.binding.AccountFilter.FamilyEmails {
					if clean := strings.ToLower(strings.TrimSpace(existing)); clean != "" && !containsFold(merged, clean) {
						merged = append(merged, clean)
					}
				}
				merged = append(merged, normMemberEmail)
				gr.binding.AccountFilter.FamilyEmails = merged
				gr.binding.AccountFilter.Enabled = true
				d.cfg.UpsertGroup(gr.binding)
				d.router = identity.NewRouter(d.cfg.Groups)
				emailUpdated = true
			}
		}
	}
	cfgPath := d.configPath
	if emailUpdated && cfgPath != "" {
		cfgCopy = cloneDeviceConfig(d.cfg)
	}
	d.mu.Unlock()

	if emailUpdated && cfgPath != "" {
		if err := config.SaveConfig(cfgPath, &cfgCopy); err != nil {
			d.logger.Printf("persist synced member email failed: %v", err)
		} else {
			d.logger.Printf("synced updated member Google email from Hub")
		}
	}
	return emailUpdated
}

func containsFold(slice []string, want string) bool {
	for _, s := range slice {
		if strings.EqualFold(strings.TrimSpace(s), want) {
			return true
		}
	}
	return false
}

func (d *Daemon) commitConfirmedWatermark(groupID string, ts time.Time) {
	if ts.IsZero() {
		return
	}
	d.mu.Lock()
	gr := d.groups[groupID]
	changed := false
	if gr != nil && ts.After(gr.lastConfirmedFlushedUntil) {
		gr.lastConfirmedFlushedUntil = ts.UTC()
		changed = true
	}
	d.mu.Unlock()
	if changed && d.syncState != nil {
		if err := d.syncState.SetWatermark(groupID, ts); err != nil {
			d.logger.Printf("watermark save error for group %s: %v", groupID, err)
		}
	}
}

func (d *Daemon) markGroupQueued(groupID string, now time.Time) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if gr := d.groups[groupID]; gr != nil {
		if gr.firstQueuedAt.IsZero() {
			gr.firstQueuedAt = now
		}
		gr.lastQueuedAt = now
	}
}

func (d *Daemon) clearGroupQueued(groupID string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if gr := d.groups[groupID]; gr != nil {
		gr.firstQueuedAt = time.Time{}
		gr.lastQueuedAt = time.Time{}
	}
}

func (d *Daemon) markGroupRevoked(groupID string) {
	d.mu.Lock()
	gr := d.groups[groupID]
	if gr == nil {
		d.mu.Unlock()
		return
	}
	alreadyRevoked := gr.revoked
	gr.revoked = true
	token := gr.token
	statePath := gr.binding.StateCachePath
	d.mu.Unlock()

	// P1-17: Persist revoked enrollment state (group_id, sha256(token)) and remove stale state cache!
	if d.syncState != nil && token != "" {
		if err := d.syncState.MarkRevoked(groupID, token, d.now()); err != nil {
			d.logger.Printf("persist revoked state error for group %s: %v", groupID, err)
		}
	}
	if statePath != "" {
		if err := os.Remove(statePath); err != nil && !errors.Is(err, os.ErrNotExist) {
			d.logger.Printf("remove stale state cache error for group %s: %v", groupID, err)
		}
	}
	if !alreadyRevoked {
		d.logger.Printf("group %s returned HTTP 401 (revoked/removed); halting all polling for this group", groupID)
	}
}

func (d *Daemon) recordGroupFailure(groupID string, now time.Time) {
	d.mu.Lock()
	defer d.mu.Unlock()
	gr := d.groups[groupID]
	if gr == nil {
		return
	}
	gr.consecutiveFails++
	shift := gr.consecutiveFails - 1
	if shift > 6 {
		shift = 6
	}
	backoff := time.Duration(5*(1<<shift)) * time.Second
	if backoff > 15*time.Minute {
		backoff = 15 * time.Minute
	}
	gr.nextRetryAfter = now.Add(backoff)
}

func (d *Daemon) recordGroupSuccess(groupID string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if gr := d.groups[groupID]; gr != nil {
		gr.consecutiveFails = 0
		gr.nextRetryAfter = time.Time{}
	}
}

func (d *Daemon) allGroupsRevoked() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	if len(d.groups) == 0 {
		return false
	}
	for _, gr := range d.groups {
		if !gr.revoked {
			return false
		}
	}
	return true
}
