package syncer

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/parser"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/router"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/spool"
)

const cliProbeTimeout = 15 * time.Second

var validBackfillIDRe = regexp.MustCompile(`^bf_[A-Za-z0-9_-]{8,48}$`)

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

// BackfillOptions controls manual historical backfill (`agy-fairshare backfill`).
type BackfillOptions struct {
	Since     time.Time
	Until     *time.Time
	Sources   []string
	GroupID   string
	DryRun    bool
	OwnedOnly bool
}

// SourceBackfillStats breaks down matched backfill events for a single local watch source.
type SourceBackfillStats struct {
	RootID        string
	ClientApp     string
	MatchedEvents int
	OwnedEvents   int
	UnownedEvents int
	Conversations int
	EarliestTS    string
	LatestTS      string
}

// SkippedSourceInfo records why a configured/discovered source produced no backfill events.
type SkippedSourceInfo struct {
	RootID    string
	ClientApp string
	Reason    string
}

// GroupBackfillResult summarizes backfill results for one family group.
type GroupBackfillResult struct {
	GroupID               string
	StorageKey            string
	BackfillID            string
	MatchedEvents         int
	UploadedEvents        int
	AcceptedCount         int
	DuplicateCount        int
	IgnoredCount          int
	RejectedCount         int
	BatchesSent           int
	Revoked               bool
	SkippedOwnedOnlyFiles int
	SkippedConflictFiles  int
	EarliestTS            string
	LatestTS              string
	Sources               []SourceBackfillStats
}

// BackfillResult aggregates manual backfill results across matched groups.
type BackfillResult struct {
	DryRun                bool
	Since                 time.Time
	Until                 *time.Time
	Sources               []string
	OwnedOnly             bool
	Groups                map[string]*GroupBackfillResult
	SkippedSources        []SkippedSourceInfo
	SkippedOwnedOnlyFiles int
	SkippedConflictFiles  int
}

// RollbackBackfillResult summarizes DELETE /v1/backfill/:backfill_id results.
type RollbackBackfillResult struct {
	BackfillID    string
	GroupID       string
	StorageKey    string
	DeletedCount  int
	ServerTimeUTC string
}

type groupRuntime struct {
	binding                   config.GroupBinding
	token                     string
	revoked                   bool
	etag                      string
	lastStatePoll             time.Time
	lastAnchorSent            time.Time
	lastCLIProbe              time.Time
	lastObservedAt            time.Time
	latestMinRemainingPct     *float64
	lastConfirmedFlushedUntil time.Time
	pendingScannedAt          time.Time
	firstQueuedAt             time.Time
	lastQueuedAt              time.Time
	consecutiveFails          int
	nextRetryAfter            time.Time
}

// Daemon coordinates multi-group log scanning, durable spooling, T3 cache & CLI quota anchor
// submission, ETag state caching, conversation ownership isolation, and persistent 401 revocation.
type Daemon struct {
	cfg              *config.DeviceConfig
	configPath       string
	tokens           *config.TokenStore
	router           *router.Router
	spool            *spool.Spool
	checkpoints      *spool.CheckpointStore
	owners           *spool.ConversationOwnerStore
	revokedStore     *spool.RevocationStore
	watermarks       *spool.WatermarkStore
	backfills        *spool.BackfillStore
	turnAccounts     *spool.TurnAccountStore
	client           *Client
	logger           *log.Logger
	identityResolver IdentityResolver
	cmdRunner        CommandRunner
	nowFunc          func() time.Time
	backfillOnly     bool

	mu              sync.Mutex
	groups                  map[string]*groupRuntime
	groupOrder              []string
	bindingKeyByOriginGroup map[string]string
	anchorCacheSeen         map[string]time.Time // cachePath -> last modtime submitted
}

// DaemonOption customizes Daemon construction.
type DaemonOption func(*Daemon)

// WithClient overrides the HTTP Client used by Daemon.
func WithClient(c *Client) DaemonOption {
	return func(d *Daemon) { d.client = c }
}

// WithConfigPath enables persisting device-config.json when Hub updates member google_email.
func WithConfigPath(path string) DaemonOption {
	return func(d *Daemon) { d.configPath = strings.TrimSpace(path) }
}

// WithLogger overrides the diagnostic logger (never logs emails, tokens, prompts, or file paths).
func WithLogger(l *log.Logger) DaemonOption {
	return func(d *Daemon) { d.logger = l }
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
	cp, err := spool.NewCheckpointStore(dataDir)
	if err != nil {
		return nil, err
	}
	owners, err := spool.NewConversationOwnerStore(dataDir)
	if err != nil {
		return nil, err
	}
	revStore, err := spool.NewRevocationStore(dataDir)
	if err != nil {
		return nil, err
	}
	wmStore, err := spool.NewWatermarkStore(dataDir)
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
		cfg:             cfg,
		tokens:          tokens,
		router:          router.New(cfg.Groups),
		spool:           sp,
		checkpoints:     cp,
		owners:          owners,
		revokedStore:    revStore,
		watermarks:      wmStore,
		backfills:       bfStore,
		turnAccounts:    turnAccounts,
		client:                  NewClient(model.DefaultAgentVersion),
		logger:                  log.New(os.Stderr, "[agy-fairshare] ", log.LstdFlags),
		nowFunc:                 func() time.Time { return time.Now().UTC() },
		groups:                  make(map[string]*groupRuntime, len(cfg.Groups)),
		groupOrder:              make([]string, 0, len(cfg.Groups)),
		bindingKeyByOriginGroup: make(map[string]string, len(cfg.Groups)),
		anchorCacheSeen:         make(map[string]time.Time),
	}
	d.cmdRunner = func(ctx context.Context, binaryPath string, args ...string) ([]byte, error) {
		return runCommandWithEnv(ctx, cliTokenEnvForAgy(os.Environ(), d.hasCLIOAuthTokenFile()), binaryPath, args...)
	}

	for _, opt := range opts {
		if opt != nil {
			opt(d)
		}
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
			if revStore.IsRevoked(storageKey, tok) {
				isRevoked = true
				// Ensure stale state cache is removed for already-revoked group.
				if !d.backfillOnly && g.StateCachePath != "" {
					_ = os.Remove(g.StateCachePath)
				}
			} else if !d.backfillOnly && revStore.HasEntry(storageKey) {
				// Re-enrollment replaced the token -> automatically clear stale revocation!
				_ = revStore.Clear(storageKey)
			}
		}

		confirmedWM := initialGroupWatermark(storageKey, g, wmStore)
		d.groups[storageKey] = &groupRuntime{
			binding:                   g,
			token:                     tok,
			revoked:                   isRevoked,
			lastConfirmedFlushedUntil: confirmedWM,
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
	if key, ok := d.bindingKeyByOriginGroup[config.NormalizeHubOrigin(b.HubURL)+"|"+b.GroupID]; ok {
		return key
	}
	return b.GroupID
}

func initialGroupWatermark(storageKey string, g config.GroupBinding, wmStore *spool.WatermarkStore) time.Time {
	if wmStore != nil {
		if ts, ok := wmStore.Get(storageKey); ok {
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

// TurnAccounts returns the local PreInvocation turn-account marker store.
func (d *Daemon) TurnAccounts() *spool.TurnAccountStore {
	return d.turnAccounts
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

// RecordConversationOwner records verified ownership of a conversation in local conversation_owners.json.
func (d *Daemon) RecordConversationOwner(rootID, conversationID, email, groupID string, verifiedAt time.Time) error {
	if verifiedAt.IsZero() {
		verifiedAt = d.now()
	}
	key := conversationOwnerKey(rootID, conversationID)
	d.owners.Set(key, spool.ConversationOwner{
		Email:      strings.ToLower(strings.TrimSpace(email)),
		GroupID:    strings.TrimSpace(groupID),
		VerifiedAt: verifiedAt.UTC().Format("2006-01-02T15:04:05Z"),
	})
	return d.owners.Save()
}

// ConversationOwner returns the persisted owner for (rootID, conversationID).
func (d *Daemon) ConversationOwner(rootID, conversationID string) (spool.ConversationOwner, bool) {
	return d.owners.Get(conversationOwnerKey(rootID, conversationID))
}

func conversationOwnerKey(rootID, conversationID string) string {
	return strings.TrimSpace(rootID) + "|" + strings.TrimSpace(conversationID)
}

// Run starts the lightweight multi-group collector loop with debounce upload,
// periodic watch-root/T3 cache scanning, CLI quota fallback probing, and ETag state polling.
func (d *Daemon) Run(ctx context.Context) error {
	if d.allGroupsRevoked() {
		return errors.New("all configured groups have been revoked (HTTP 401); halting daemon")
	}

	scanInterval := 1 * time.Second
	ticker := time.NewTicker(scanInterval)
	defer ticker.Stop()

	// Perform an immediate initial scan & state sync on startup.
	d.ScanLogs()
	_ = d.FlushDueGroups(ctx, true)
	_ = d.ScanAndSubmitT3Anchors(ctx, false)
	d.PollStates(ctx, true)
	_ = d.ProbeCLIQuotaAnchors(ctx, false)

	for {
		select {
		case <-ctx.Done():
			// Best-effort checkpoint flush on shutdown.
			_ = d.checkpoints.Save()
			_ = d.owners.Save()
			return ctx.Err()
		case <-ticker.C:
			if d.allGroupsRevoked() {
				return errors.New("all configured groups have been revoked (HTTP 401); halting daemon")
			}
			d.ScanLogs()
			_ = d.FlushDueGroups(ctx, false)
			_ = d.ScanAndSubmitT3Anchors(ctx, false)
			d.PollStates(ctx, false)
			_ = d.ProbeCLIQuotaAnchors(ctx, false)
		}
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
	if err := d.ProbeCLIQuotaAnchors(ctx, false); err != nil {
		errs = append(errs, err)
	}
	return errors.Join(errs...)
}

// ScanLogs incrementally reads all enabled watch roots and auto-discovered T3 instances,
// routes finalized events to their matching group's durable spool, and silently drops unmatched events.
//
// Invariants:
//   - On first live scan of a root (no existing checkpoint yet), initializes checkpoints at the last
//     complete newline boundary at/near EOF rather than scanning historical lines from byte 0.
//   - Enforces conversation ownership from conversation_owners.json: conflicting accounts are suppressed.
//   - Verifies handle-scoped FileID and TailFingerprint on the already-opened file before reading,
//     rewinding to 0 on rotation, truncation, or in-place overwrite.
func (d *Daemon) ScanLogs() int {
	if d.turnAccounts != nil {
		_ = d.turnAccounts.Reload()
	}

	sources := d.collectLogSources()
	totalEnqueued := 0
	checkpointsDirty := false
	ownersDirty := false
	now := d.now()

	for _, src := range sources {
		rootKey := src.rootID + "|" + filepath.Clean(src.rootPath)
		rootInitialized := d.checkpoints.IsRootInitialized(rootKey)

		files, err := parser.DiscoverTranscriptFiles(src.rootPath)
		if err != nil {
			continue
		}

		// Resolve local account identity strictly from this client's own configured profile.
		hint, transientErr := d.resolveIdentityDetailed(src)
		target, verified := d.router.RouteVerified(src.clientApp, hint.AccountEmail, hint.T3InstanceID, hint.IsGcpTos)
		normHintEmail := strings.ToLower(strings.TrimSpace(hint.AccountEmail))
		var targetKey string
		if target != nil {
			targetKey = d.keyForBinding(target)
		}

		for _, filePath := range files {
			cp, hasCP := d.checkpoints.Get(filePath)

			// P0-2: On first live scan (no existing checkpoint yet and root not yet baselined),
			// initialize checkpoint at the last complete newline boundary at/near EOF.
			// Do NOT scan historical lines from byte 0 on first install!
			if !hasCP && !rootInitialized {
				eofInfo, err := parser.InspectTranscriptEOF(filePath)
				if err != nil {
					continue
				}
				d.checkpoints.Set(filePath, spool.FileCheckpoint{
					Offset:          eofInfo.Offset,
					Size:            eofInfo.Size,
					ModTimeUnix:     eofInfo.ModTimeUnix,
					FileID:          eofInfo.FileID,
					TailFingerprint: eofInfo.TailFingerprint,
				})
				checkpointsDirty = true
				continue
			}

			convID := parser.ExtractConversationID(filePath)
			convKey := conversationOwnerKey(src.rootID, convID)
			owner, hasOwner := d.owners.Get(convKey)
			hasMarkers := src.clientApp != "t3-code" && d.turnAccounts != nil && d.turnAccounts.HasMarkers(filePath)

			if !hasMarkers {
				// Transient read/parse errors (e.g. truncated app_storage.json mid-write):
				// skip without advancing checkpoint so events are picked up on the next tick.
				if transientErr {
					continue
				}

				// If account is unmatched (personal, GCP ToS, or unknown), advance checkpoint to
				// last complete newline boundary and silently drop!
				if target == nil {
					eofInfo, err := parser.InspectTranscriptEOF(filePath)
					if err != nil {
						continue
					}
					if !hasCP || eofInfo.Offset != cp.Offset || eofInfo.Size != cp.Size || eofInfo.FileID != cp.FileID || eofInfo.TailFingerprint != cp.TailFingerprint {
						d.checkpoints.Set(filePath, spool.FileCheckpoint{
							Offset:          eofInfo.Offset,
							Size:            eofInfo.Size,
							ModTimeUnix:     eofInfo.ModTimeUnix,
							FileID:          eofInfo.FileID,
							TailFingerprint: eofInfo.TailFingerprint,
							LastEventTS:     cp.LastEventTS,
						})
						checkpointsDirty = true
					}
					continue
				}

				// P0-2: Enforce conversation ownership conflict suppression.
				if hasOwner && ownerConflicts(owner, targetKey, normHintEmail) {
					eofInfo, err := parser.InspectTranscriptEOF(filePath)
					if err != nil {
						continue
					}
					if !hasCP || eofInfo.Offset != cp.Offset || eofInfo.Size != cp.Size || eofInfo.FileID != cp.FileID || eofInfo.TailFingerprint != cp.TailFingerprint {
						d.logger.Printf("suppressing conflicting conversation usage for group %s (owner mismatch)", targetKey)
						d.checkpoints.Set(filePath, spool.FileCheckpoint{
							Offset:          eofInfo.Offset,
							Size:            eofInfo.Size,
							ModTimeUnix:     eofInfo.ModTimeUnix,
							FileID:          eofInfo.FileID,
							TailFingerprint: eofInfo.TailFingerprint,
							LastEventTS:     cp.LastEventTS,
						})
						checkpointsDirty = true
					}
					continue
				}

				if d.IsGroupRevoked(targetKey) {
					continue
				}
			}

			startOffset := int64(0)
			expectedFileID := ""
			expectedTailFP := ""
			if hasCP {
				startOffset = cp.Offset
				expectedFileID = cp.FileID
				expectedTailFP = cp.TailFingerprint
			}

			// P0-4: Verify FileID, fileSize, and TailFingerprint on the ALREADY-OPENED *os.File,
			// automatically rewinding to 0 on rotation, truncation, or in-place overwrite.
			res, err := parser.ParseUsageFileDetailed(filePath, parser.ParseUsageOptions{
				ClientApp:               src.clientApp,
				OS:                      d.cfg.OS,
				RootID:                  src.rootID,
				ConversationID:          convID,
				Offset:                  startOffset,
				ExpectedFileID:          expectedFileID,
				ExpectedTailFingerprint: expectedTailFP,
			})
			if err != nil {
				continue
			}

			eventsByGroup := make(map[string][]model.UsageEvent)
			var groupOrderForFile []string
			abortCheckpoint := false

			for i, ev := range res.Events {
				var evTarget *config.GroupBinding
				if hasMarkers {
					var lineOff int64
					if i < len(res.EventOffsets) {
						lineOff = res.EventOffsets[i]
					}
					if m, ok := d.turnAccounts.Lookup(filePath, lineOff); ok {
						evTarget, _ = d.router.RouteVerified(src.clientApp, m.AccountHash, "", m.IsGcpTos)
					} else if transientErr {
						abortCheckpoint = true
						break
					} else if target != nil && (!hasOwner || !ownerConflicts(owner, targetKey, normHintEmail)) {
						evTarget = target
					}
				} else {
					evTarget = target
				}

				if evTarget == nil {
					continue
				}
				evTargetKey := d.keyForBinding(evTarget)
				if d.IsGroupRevoked(evTargetKey) {
					continue
				}
				if _, exists := eventsByGroup[evTargetKey]; !exists {
					groupOrderForFile = append(groupOrderForFile, evTargetKey)
				}
				eventsByGroup[evTargetKey] = append(eventsByGroup[evTargetKey], ev)
			}

			if abortCheckpoint {
				continue
			}

			enqueueFailed := false
			for _, evTargetKey := range groupOrderForFile {
				evs := eventsByGroup[evTargetKey]
				if len(evs) == 0 {
					continue
				}
				if err := d.spool.Enqueue(evTargetKey, evs); err != nil {
					var corruptErr *spool.CorruptSpoolError
					if errors.As(err, &corruptErr) {
						d.logger.Printf("spool corruption quarantined for group %s: %v", evTargetKey, corruptErr)
					} else {
						d.logger.Printf("spool enqueue error for group %s: %v", evTargetKey, err)
						enqueueFailed = true
						break
					}
				}
				totalEnqueued += len(evs)
				d.markGroupQueued(evTargetKey, now)
			}
			if enqueueFailed {
				continue
			}

			// Do not stamp a single conversation-level owner for marker-attributed files because a
			// conversation with turn markers may mix family and personal turns; markers remain authoritative.
			if len(groupOrderForFile) > 0 && !hasMarkers && !hasOwner && verified {
				d.owners.Set(convKey, spool.ConversationOwner{
					Email:      normHintEmail,
					GroupID:    targetKey,
					VerifiedAt: now.Format("2006-01-02T15:04:05Z"),
				})
				ownersDirty = true
			}

			lastTS := cp.LastEventTS
			if len(res.Events) > 0 {
				lastTS = res.Events[len(res.Events)-1].EventTS
			}
			if !hasCP || res.Rewound || res.NextOffset != cp.Offset || res.Size != cp.Size || res.FileID != cp.FileID || res.TailFingerprint != cp.TailFingerprint {
				d.checkpoints.Set(filePath, spool.FileCheckpoint{
					Offset:          res.NextOffset,
					Size:            res.Size,
					ModTimeUnix:     res.ModTimeUnix,
					FileID:          res.FileID,
					TailFingerprint: res.TailFingerprint,
					LastEventTS:     lastTS,
				})
				checkpointsDirty = true
			}
		}

		if !rootInitialized {
			d.checkpoints.MarkRootInitialized(rootKey, now)
			checkpointsDirty = true
		}
	}

	if ownersDirty {
		if err := d.owners.Save(); err != nil {
			d.logger.Printf("conversation owners save error: %v", err)
		}
	}
	if checkpointsDirty {
		if err := d.checkpoints.Save(); err != nil {
			d.logger.Printf("checkpoint save error: %v", err)
		}
	}

	// P1-6: Record scan completion timestamp BEFORE uploading.
	scannedAt := d.now()
	d.mu.Lock()
	for _, gr := range d.groups {
		if gr != nil && !gr.revoked {
			gr.pendingScannedAt = scannedAt
		}
	}
	d.mu.Unlock()

	return totalEnqueued
}

func ownerConflicts(owner spool.ConversationOwner, targetGroupID, normHintEmail string) bool {
	if owner.GroupID != "" && owner.GroupID != targetGroupID {
		return true
	}
	if owner.Email != "" && owner.Email != normHintEmail {
		return true
	}
	return false
}

// FlushDueGroups uploads spooled events for groups whose debounce/max-batch window has elapsed (or all if force=true).
// Returns an aggregated error if any upload, malformed HTTP 200 response, or spool acknowledgement fails.
func (d *Daemon) FlushDueGroups(ctx context.Context, force bool) error {
	now := d.now()
	debounce := time.Duration(d.cfg.Upload.DebounceSeconds) * time.Second
	if debounce <= 0 {
		debounce = 2 * time.Second
	}
	maxBatchWait := time.Duration(d.cfg.Upload.MaxBatchSeconds) * time.Second
	if maxBatchWait <= 0 {
		maxBatchWait = 15 * time.Second
	}

	var errs []error

	for _, groupID := range d.groupOrder {
		d.mu.Lock()
		gr := d.groups[groupID]
		if gr == nil || gr.revoked || gr.token == "" {
			d.mu.Unlock()
			continue
		}
		if !force && now.Before(gr.nextRetryAfter) {
			d.mu.Unlock()
			continue
		}
		firstQ := gr.firstQueuedAt
		lastQ := gr.lastQueuedAt
		hubURL := gr.binding.HubURL
		token := gr.token
		confirmedWM := gr.lastConfirmedFlushedUntil
		scannedAt := gr.pendingScannedAt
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

		if !force && !lastQ.IsZero() {
			debounced := now.Sub(lastQ) >= debounce
			maxWaited := !firstQ.IsZero() && now.Sub(firstQ) >= maxBatchWait
			if !debounced && !maxWaited {
				continue
			}
		}

		// Target watermark is scannedAt (recorded before upload); never use time.Now() if no scan occurred.
		targetWM := confirmedWM
		if !scannedAt.IsZero() && scannedAt.After(targetWM) {
			targetWM = scannedAt
		}

		flushedAny := false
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

			// P1-6: Only the final chunk that drains the entire queue may carry targetWM (scannedAt).
			// Intermediate chunks carry lastConfirmedFlushedUntil!
			isFinalChunk := len(deferredIDs) == 0 && len(events) == remAll
			sentAny, chunkErr := d.sendLiveChunkWithSplit(ctx, groupID, hubURL, token, events, confirmedWM, targetWM, isFinalChunk, deferredIDs)
			if sentAny {
				flushedAny = true
			}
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
		// scannedAt have been acknowledged (no failures and no retryable events remaining in spool).
		if !hadFailure && !d.IsGroupRevoked(groupID) {
			rem, remErr := d.spool.Len(groupID)
			if remErr == nil && rem == 0 && len(deferredIDs) == 0 {
				d.commitConfirmedWatermark(groupID, targetWM)
				d.clearGroupQueued(groupID)
			} else if len(deferredIDs) > 0 {
				// Retryable future_timestamp items remain; back off briefly before retrying.
				d.recordGroupFailure(groupID, d.now())
			}
		}

		// After a successful upload, proactively refresh /v1/state once.
		if flushedAny && !d.IsGroupRevoked(groupID) {
			d.pollGroupState(ctx, groupID)
		}
	}

	return errors.Join(errs...)
}

// sendLiveChunkWithSplit sends a live spool chunk, recursively halving on HTTP 413 down to 1 event
// (quarantining a single oversized event), validating HTTP 200 accounting, quarantining permanently
// invalid rejections, retaining retryable future_timestamp rejections, and acking by explicit event_id set.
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

	batch := model.IngestBatch{
		SchemaVersion:    model.SchemaVersion,
		ClientSentAt:     d.now().Format("2006-01-02T15:04:05Z"),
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

	// Separate rejected[] items into retryable (future_timestamp) vs permanently invalid (quarantine).
	retryableIdx := make(map[int]struct{})
	var permanentQuarantine []spool.QuarantinedEvent
	nowStr := d.now().Format("2006-01-02T15:04:05Z")

	for _, rej := range resp.Rejected {
		if isRetryableRejectCode(rej.ErrorCode) {
			retryableIdx[rej.Index] = struct{}{}
			deferredIDs[chunk[rej.Index].EventID] = struct{}{}
		} else {
			permanentQuarantine = append(permanentQuarantine, spool.QuarantinedEvent{
				Event:         chunk[rej.Index],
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

// ScanAndSubmitT3Anchors reads cache JSONs belonging strictly to eligible T3 instances returned
// by DiscoverT3Instances (never blindly scanning caches_dir) and uploads verified quota snapshots
// using each group's last confirmed live logs_flushed_until watermark.
func (d *Daemon) ScanAndSubmitT3Anchors(ctx context.Context, force bool) error {
	if !d.cfg.T3AutoDiscovery.Enabled || !d.cfg.T3AutoDiscovery.ReadT3LimitsCache {
		return nil
	}
	userdataDir := d.cfg.T3AutoDiscovery.UserdataDir
	cachesDir := d.cfg.T3AutoDiscovery.CachesDir
	if userdataDir == "" || cachesDir == "" {
		return nil
	}

	// P1-12: Strictly enumerate eligible instances from settings.json; NEVER blindly scan caches_dir!
	instances, err := parser.DiscoverT3Instances(
		userdataDir,
		cachesDir,
		d.cfg.T3AutoDiscovery.SkipProxyAndAPIKeyInstances,
	)
	if err != nil || len(instances) == 0 {
		return nil
	}

	minInterval := time.Duration(d.cfg.QuotaProbe.T3CacheMinIntervalSeconds) * time.Second
	if minInterval <= 0 {
		minInterval = 120 * time.Second
	}
	now := d.now()
	var errs []error

	for _, inst := range instances {
		cachePath := inst.CacheFilePath
		info, err := os.Stat(cachePath)
		if err != nil || info.IsDir() {
			continue
		}

		d.mu.Lock()
		lastSeenMod, alreadySeen := d.anchorCacheSeen[cachePath]
		d.mu.Unlock()
		if !force && alreadySeen && !info.ModTime().After(lastSeenMod) {
			continue
		}

		snap, err := parser.ParseT3CacheFile(cachePath)
		if err != nil {
			continue
		}
		if snap.InstanceID != "" && snap.InstanceID != inst.InstanceID {
			continue
		}
		snap.InstanceID = inst.InstanceID

		// Resolve T3 instance identity strictly from this instance's OAuth token + metadata + cache.
		var oauthHint parser.LocalAccountHint
		if inst.OAuthTokenPath != "" {
			if h, err := parser.ReadOAuthTokenHint(inst.OAuthTokenPath); err == nil {
				oauthHint = h
			}
		}

		// Reject if OAuth token email and cache email explicitly disagree.
		if oauthHint.Email != "" && snap.AccountEmail != "" && !strings.EqualFold(oauthHint.Email, snap.AccountEmail) {
			continue
		}
		emailHint := oauthHint.Email
		if emailHint == "" {
			emailHint = inst.AccountEmail
		}
		if emailHint == "" {
			emailHint = snap.AccountEmail
		}
		isGcpTos := snap.IsGcpTos || inst.IsGcpTos || oauthHint.IsGcpTos

		// Strict verification gate: anchors MUST ONLY be uploaded when verified == true!
		target, verified := d.router.RouteVerified("t3-code", emailHint, inst.InstanceID, isGcpTos)
		if target == nil || !verified {
			continue
		}

		targetKey := d.keyForBinding(target)

		d.mu.Lock()
		gr := d.groups[targetKey]
		if gr == nil || gr.revoked || gr.token == "" {
			d.mu.Unlock()
			continue
		}
		if !force && now.Before(gr.nextRetryAfter) {
			d.mu.Unlock()
			continue
		}
		if !force && !gr.lastAnchorSent.IsZero() && now.Sub(gr.lastAnchorSent) < minInterval {
			d.mu.Unlock()
			continue
		}
		hubURL := gr.binding.HubURL
		token := gr.token
		confirmedWM := gr.lastConfirmedFlushedUntil
		d.mu.Unlock()

		// P1-6: Anchor-only uploads send last confirmed live flush watermark (never time.Now(), never advance).
		batch, err := parser.BuildVerifiedAnchorBatch(snap, verified, confirmedWM)
		if err != nil {
			continue
		}

		if _, err := d.client.Anchor(ctx, hubURL, token, *batch); err != nil {
			if errors.Is(err, ErrUnauthorized) {
				d.markGroupRevoked(targetKey)
			} else {
				d.recordGroupFailure(targetKey, now)
				d.logger.Printf("anchor submit error for group %s: %v", targetKey, err)
				errs = append(errs, fmt.Errorf("anchor %s: %w", targetKey, err))
			}
			continue
		}

		d.mu.Lock()
		d.anchorCacheSeen[cachePath] = info.ModTime()
		if gr := d.groups[targetKey]; gr != nil {
			gr.consecutiveFails = 0
			gr.nextRetryAfter = time.Time{}
			gr.lastAnchorSent = now
			if snap.ObservedAt.After(gr.lastObservedAt) {
				gr.lastObservedAt = snap.ObservedAt
			}
			updateMinRemainingPctLocked(gr, batch.Anchors)
		}
		d.mu.Unlock()
	}

	return errors.Join(errs...)
}

// ProbeCLIQuotaAnchors executes the `agy usage --json` subprocess fallback (15s timeout)
// when no fresh T3 cache anchor or recent group observation arrived within group_skip_minutes,
// honoring normal_poll_minutes vs low_pool_poll_minutes (<= 20% remaining) and strict account verification.
func (d *Daemon) ProbeCLIQuotaAnchors(ctx context.Context, force bool) error {
	if d.cmdRunner == nil {
		return nil
	}
	binPath, rootPath := d.findAgyBinaryRoot()
	if binPath == "" {
		return nil
	}

	// Verify local CLI account identity BEFORE spawning any subprocess.
	hint := d.resolveIdentity(logSource{
		rootID:    "agy_cli",
		clientApp: "antigravity-cli",
		rootPath:  rootPath,
	})
	target, verified := d.router.RouteVerified("antigravity-cli", hint.AccountEmail, "", hint.IsGcpTos)
	if target == nil || !verified {
		return nil
	}

	now := d.now()
	normalPoll := time.Duration(d.cfg.QuotaProbe.NormalPollMinutes) * time.Minute
	if normalPoll <= 0 {
		normalPoll = 15 * time.Minute
	}
	lowPoolPoll := time.Duration(d.cfg.QuotaProbe.LowPoolPollMinutes) * time.Minute
	if lowPoolPoll <= 0 {
		lowPoolPoll = 5 * time.Minute
	}
	groupSkip := time.Duration(d.cfg.QuotaProbe.GroupSkipMinutes) * time.Minute
	if groupSkip <= 0 {
		groupSkip = 10 * time.Minute
	}

	targetKey := d.keyForBinding(target)

	d.mu.Lock()
	gr := d.groups[targetKey]
	if gr == nil || gr.revoked || gr.token == "" {
		d.mu.Unlock()
		return nil
	}
	if !force && now.Before(gr.nextRetryAfter) {
		d.mu.Unlock()
		return nil
	}

	// Respect group_skip_minutes: skip if a fresh T3 cache anchor or recent group observation arrived.
	mostRecentObs := gr.lastAnchorSent
	if gr.lastObservedAt.After(mostRecentObs) {
		mostRecentObs = gr.lastObservedAt
	}
	if !force && !mostRecentObs.IsZero() && now.Sub(mostRecentObs) < groupSkip {
		d.mu.Unlock()
		return nil
	}

	// Respect low_pool_poll_minutes when latest known remaining % <= 20%, else normal_poll_minutes.
	pollInterval := normalPoll
	if gr.latestMinRemainingPct != nil && *gr.latestMinRemainingPct <= 20.0 {
		pollInterval = lowPoolPoll
	}
	if !force && !gr.lastCLIProbe.IsZero() && now.Sub(gr.lastCLIProbe) < pollInterval {
		d.mu.Unlock()
		return nil
	}

	hubURL := gr.binding.HubURL
	token := gr.token
	confirmedWM := gr.lastConfirmedFlushedUntil
	d.mu.Unlock()

	probeCtx, cancel := context.WithTimeout(ctx, cliProbeTimeout)
	defer cancel()

	out, err := d.cmdRunner(probeCtx, binPath, "usage", "--json")
	if err != nil {
		d.logger.Printf("agy usage fallback probe error for group %s: %v", targetKey, err)
		return fmt.Errorf("agy usage probe %s: %w", targetKey, err)
	}

	snap, err := parser.ParseAgyUsageJSON(out, now)
	if err != nil {
		d.logger.Printf("agy usage fallback parse error for group %s: %v", targetKey, err)
		return fmt.Errorf("parse agy usage %s: %w", targetKey, err)
	}

	// Re-verify account identity using both local CLI credential hint and probe output.
	if hint.AccountEmail != "" && snap.AccountEmail != "" && !strings.EqualFold(hint.AccountEmail, snap.AccountEmail) {
		return nil
	}
	finalEmail := hint.AccountEmail
	if finalEmail == "" {
		finalEmail = snap.AccountEmail
	}
	finalGcpTos := hint.IsGcpTos || snap.IsGcpTos
	finalTarget, finalVerified := d.router.RouteVerified("antigravity-cli", finalEmail, "", finalGcpTos)
	if finalTarget == nil || !finalVerified || d.keyForBinding(finalTarget) != targetKey {
		return nil
	}

	// P1-6: Anchor-only upload carries last confirmed live flush watermark.
	batch, err := parser.BuildVerifiedAnchorBatch(snap, finalVerified, confirmedWM)
	if err != nil {
		return nil
	}

	if _, err := d.client.Anchor(ctx, hubURL, token, *batch); err != nil {
		if errors.Is(err, ErrUnauthorized) {
			d.markGroupRevoked(targetKey)
			return nil
		}
		d.recordGroupFailure(targetKey, now)
		d.logger.Printf("agy usage anchor submit error for group %s: %v", targetKey, err)
		return fmt.Errorf("cli anchor %s: %w", targetKey, err)
	}

	d.mu.Lock()
	if gr := d.groups[targetKey]; gr != nil {
		gr.lastCLIProbe = now
		gr.lastAnchorSent = now
		if snap.ObservedAt.After(gr.lastObservedAt) {
			gr.lastObservedAt = snap.ObservedAt
		}
		updateMinRemainingPctLocked(gr, batch.Anchors)
	}
	d.mu.Unlock()
	return nil
}

func (d *Daemon) findAgyBinaryRoot() (binPath, rootPath string) {
	for _, wr := range d.cfg.WatchRoots {
		if !wr.Enabled || wr.AgyBinaryPath == nil {
			continue
		}
		p := strings.TrimSpace(*wr.AgyBinaryPath)
		if p != "" && wr.ClientApp == "antigravity-cli" {
			return p, wr.Path
		}
	}
	for _, wr := range d.cfg.WatchRoots {
		if !wr.Enabled || wr.AgyBinaryPath == nil {
			continue
		}
		p := strings.TrimSpace(*wr.AgyBinaryPath)
		if p != "" {
			return p, wr.Path
		}
	}
	return "", ""
}

func updateMinRemainingPctLocked(gr *groupRuntime, anchors []model.QuotaAnchorItem) {
	if gr == nil || len(anchors) == 0 {
		return
	}
	minVal := anchors[0].RemainingPct
	for _, a := range anchors[1:] {
		if a.RemainingPct < minVal {
			minVal = a.RemainingPct
		}
	}
	gr.latestMinRemainingPct = &minVal
}

func updateStateObservationsLocked(gr *groupRuntime, st *model.LocalStateCache) {
	if gr == nil || st == nil {
		return
	}
	windows := []model.WindowSnapshot{
		st.Pools.Gemini.W5h,
		st.Pools.Gemini.W7d,
		st.Pools.ThirdP.W5h,
		st.Pools.ThirdP.W7d,
	}
	var minPct *float64
	for _, w := range windows {
		if w.OfficialRemainingPct != nil {
			v := *w.OfficialRemainingPct
			if minPct == nil || v < *minPct {
				copyV := v
				minPct = &copyV
			}
		}
		if w.ObservedAt != nil && *w.ObservedAt != "" {
			if ts, err := time.Parse(time.RFC3339Nano, *w.ObservedAt); err == nil {
				if ts.UTC().After(gr.lastObservedAt) {
					gr.lastObservedAt = ts.UTC()
				}
			}
		}
	}
	if minPct != nil {
		gr.latestMinRemainingPct = minPct
	}
}

// PollStates fetches GET /v1/state for each active group whose state_poll_seconds interval has elapsed.
func (d *Daemon) PollStates(ctx context.Context, force bool) {
	_ = d.pollStatesInternal(ctx, force)
}

func (d *Daemon) pollStatesInternal(ctx context.Context, force bool) bool {
	pollEvery := time.Duration(d.cfg.Upload.StatePollSeconds) * time.Second
	if pollEvery <= 0 {
		pollEvery = 60 * time.Second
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
	d.mu.Lock()
	if gr := d.groups[groupID]; gr != nil {
		gr.etag = res.ETag
		gr.lastStatePoll = now
		gr.consecutiveFails = 0
		gr.nextRetryAfter = time.Time{}
		if res.State != nil {
			updateStateObservationsLocked(gr, res.State)
		}
		if res.MemberEmail != "" && !containsFold(gr.binding.AccountFilter.FamilyEmails, res.MemberEmail) {
			if d.cfg.FindEmailConflict(gr.binding.HubURL, gr.binding.GroupID, res.MemberEmail) == nil {
				gr.binding.AccountFilter.FamilyEmails = []string{res.MemberEmail}
				gr.binding.AccountFilter.Enabled = true
				d.cfg.UpsertGroup(gr.binding)
				d.router = router.New(d.cfg.Groups)
				emailUpdated = true
			}
		}
	}
	cfgPath := d.configPath
	d.mu.Unlock()

	if emailUpdated && cfgPath != "" {
		if err := config.SaveConfig(cfgPath, d.cfg); err != nil {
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

func newBackfillID(now time.Time) string {
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	return fmt.Sprintf("bf_%s_%s", now.UTC().Format("20060102T150405Z"), hex.EncodeToString(rnd[:]))
}

// Backfill implements manual `agy-fairshare backfill --since <rfc3339> [--until <rfc3339>] [--source <s1,s2>] [--group <id>] [--owned-only] [--dry-run]`.
// It scans local logs from offset 0 without altering live checkpoints or live logs_flushed_until,
// includes unowned pre-enrollment conversations by default (unless opts.OwnedOnly is true) while
// always blocking explicit conversation_owners.json conflicts, filters events in [Since, Until),
// and either previews detailed breakdowns (DryRun=true, zero HTTP calls) or uploads chunks tagged
// with a shared backfill_id and is_backfill=true.
func (d *Daemon) Backfill(ctx context.Context, opts BackfillOptions) (*BackfillResult, error) {
	if opts.Since.IsZero() {
		return nil, errors.New("backfill requires non-zero Since timestamp")
	}

	sinceUTC := opts.Since.UTC()
	var untilUTC *time.Time
	if opts.Until != nil && !opts.Until.IsZero() {
		u := opts.Until.UTC()
		if !u.After(sinceUTC) {
			return nil, errors.New("--until must be after --since")
		}
		untilUTC = &u
	}

	groupFilter := strings.TrimSpace(opts.GroupID)
	if groupFilter != "" && !d.hasGroupFilterMatch(groupFilter) {
		return nil, fmt.Errorf("unknown group_id %q", groupFilter)
	}

	if d.turnAccounts != nil {
		_ = d.turnAccounts.Reload()
	}

	allSources := d.collectLogSources()
	selectedSources, cleanSourceFilters, err := filterBackfillSources(allSources, opts.Sources)
	if err != nil {
		return nil, err
	}

	type sourceAccum struct {
		stats SourceBackfillStats
		convs map[string]struct{}
	}

	grouped := make(map[string][]model.UsageEvent)
	groupDisplayID := make(map[string]string)
	seenIDs := make(map[string]map[string]struct{})
	groupSourceStats := make(map[string]map[string]*sourceAccum)
	groupSkippedOwnedOnly := make(map[string]int)
	groupSkippedConflict := make(map[string]int)
	var skippedSources []SkippedSourceInfo
	totalSkippedOwnedOnly := 0
	totalSkippedConflict := 0

	for _, src := range selectedSources {
		hint := d.resolveIdentity(src)
		target, verified := d.router.RouteVerified(src.clientApp, hint.AccountEmail, hint.T3InstanceID, hint.IsGcpTos)

		files, discoverErr := parser.DiscoverTranscriptFiles(src.rootPath)
		anyFileHasMarkers := false
		if discoverErr == nil && src.clientApp != "t3-code" && d.turnAccounts != nil {
			for _, f := range files {
				if d.turnAccounts.HasMarkers(f) {
					anyFileHasMarkers = true
					break
				}
			}
		}

		if (target == nil || !verified) && !anyFileHasMarkers {
			reason := "account_unmatched"
			switch {
			case hint.IsGcpTos:
				reason = "gcp_tos_ignored"
			case src.clientApp == "antigravity-cli" && strings.TrimSpace(hint.AccountEmail) == "":
				reason = "cli_token_missing"
			case src.clientApp == "t3-code" && strings.TrimSpace(hint.AccountEmail) == "":
				reason = "t3_token_missing"
			case strings.TrimSpace(hint.AccountEmail) == "" && strings.TrimSpace(src.t3InstanceID) == "":
				reason = "not_logged_in"
			}
			skippedSources = append(skippedSources, SkippedSourceInfo{
				RootID:    src.rootID,
				ClientApp: src.clientApp,
				Reason:    reason,
			})
			continue
		}

		var sourceTargetKey string
		sourceMatchesGroupFilter := false
		if target != nil && verified {
			sourceTargetKey = d.keyForBinding(target)
			groupDisplayID[sourceTargetKey] = target.GroupID
			sourceMatchesGroupFilter = groupFilter == "" || target.GroupID == groupFilter || sourceTargetKey == groupFilter
			if !sourceMatchesGroupFilter && !anyFileHasMarkers {
				skippedSources = append(skippedSources, SkippedSourceInfo{
					RootID:    src.rootID,
					ClientApp: src.clientApp,
					Reason:    "group_filtered",
				})
				continue
			}
		}

		if discoverErr != nil || len(files) == 0 {
			skippedSources = append(skippedSources, SkippedSourceInfo{
				RootID:    src.rootID,
				ClientApp: src.clientApp,
				Reason:    "no_transcripts",
			})
			continue
		}

		normHintEmail := strings.ToLower(strings.TrimSpace(hint.AccountEmail))

		for _, filePath := range files {
			hasMarkers := src.clientApp != "t3-code" && d.turnAccounts != nil && d.turnAccounts.HasMarkers(filePath)
			if !hasMarkers && (target == nil || !verified || !sourceMatchesGroupFilter) {
				continue
			}

			convID := parser.ExtractConversationID(filePath)
			convKey := conversationOwnerKey(src.rootID, convID)
			owner, hasOwner := d.owners.Get(convKey)

			if !hasMarkers {
				// Always reject explicit owner conflicts in conversation_owners.json.
				if hasOwner && ownerConflicts(owner, sourceTargetKey, normHintEmail) {
					groupSkippedConflict[sourceTargetKey]++
					totalSkippedConflict++
					continue
				}

				isOwned := hasOwner && owner.VerifiedAt != ""
				if opts.OwnedOnly && !isOwned {
					groupSkippedOwnedOnly[sourceTargetKey]++
					totalSkippedOwnedOnly++
					continue
				}
			}

			res, err := parser.ParseUsageFileDetailed(filePath, parser.ParseUsageOptions{
				ClientApp:      src.clientApp,
				OS:             d.cfg.OS,
				RootID:         src.rootID,
				ConversationID: convID,
				Offset:         0,
				Since:          &sinceUTC,
				Until:          untilUTC,
			})
			if err != nil {
				continue
			}

			countedPreMarkerConflict := false
			countedPreMarkerOwnedOnly := false

			for i, ev := range res.Events {
				var evTarget *config.GroupBinding
				var evIsOwned bool

				if hasMarkers {
					var lineOff int64
					if i < len(res.EventOffsets) {
						lineOff = res.EventOffsets[i]
					}
					if m, ok := d.turnAccounts.Lookup(filePath, lineOff); ok {
						t, v := d.router.RouteVerified(src.clientApp, m.AccountHash, "", m.IsGcpTos)
						if t == nil || !v {
							continue
						}
						tk := d.keyForBinding(t)
						if groupFilter != "" && t.GroupID != groupFilter && tk != groupFilter {
							continue
						}
						evTarget = t
						evIsOwned = true
					} else {
						// Pre-marker historical line before plugin install: fall back to source-level ownership rules.
						if target == nil || !verified || !sourceMatchesGroupFilter {
							continue
						}
						if hasOwner && ownerConflicts(owner, sourceTargetKey, normHintEmail) {
							if !countedPreMarkerConflict {
								groupSkippedConflict[sourceTargetKey]++
								totalSkippedConflict++
								countedPreMarkerConflict = true
							}
							continue
						}
						isOwned := hasOwner && owner.VerifiedAt != ""
						if opts.OwnedOnly && !isOwned {
							if !countedPreMarkerOwnedOnly {
								groupSkippedOwnedOnly[sourceTargetKey]++
								totalSkippedOwnedOnly++
								countedPreMarkerOwnedOnly = true
							}
							continue
						}
						evTarget = target
						evIsOwned = isOwned
					}
				} else {
					evTarget = target
					evIsOwned = hasOwner && owner.VerifiedAt != ""
				}

				evTargetKey := d.keyForBinding(evTarget)
				groupDisplayID[evTargetKey] = evTarget.GroupID
				if seenIDs[evTargetKey] == nil {
					seenIDs[evTargetKey] = make(map[string]struct{})
				}
				if groupSourceStats[evTargetKey] == nil {
					groupSourceStats[evTargetKey] = make(map[string]*sourceAccum)
				}

				if _, dup := seenIDs[evTargetKey][ev.EventID]; dup {
					continue
				}
				seenIDs[evTargetKey][ev.EventID] = struct{}{}
				grouped[evTargetKey] = append(grouped[evTargetKey], ev)

				acc := groupSourceStats[evTargetKey][src.rootID]
				if acc == nil {
					acc = &sourceAccum{
						stats: SourceBackfillStats{
							RootID:    src.rootID,
							ClientApp: src.clientApp,
						},
						convs: make(map[string]struct{}),
					}
					groupSourceStats[evTargetKey][src.rootID] = acc
				}
				acc.stats.MatchedEvents++
				if evIsOwned {
					acc.stats.OwnedEvents++
				} else {
					acc.stats.UnownedEvents++
				}
				acc.convs[convID] = struct{}{}
				if acc.stats.EarliestTS == "" || ev.EventTS < acc.stats.EarliestTS {
					acc.stats.EarliestTS = ev.EventTS
				}
				if acc.stats.LatestTS == "" || ev.EventTS > acc.stats.LatestTS {
					acc.stats.LatestTS = ev.EventTS
				}
			}
		}
	}

	result := &BackfillResult{
		DryRun:                opts.DryRun,
		Since:                 sinceUTC,
		Until:                 untilUTC,
		Sources:               cleanSourceFilters,
		OwnedOnly:             opts.OwnedOnly,
		Groups:                make(map[string]*GroupBackfillResult),
		SkippedSources:        skippedSources,
		SkippedOwnedOnlyFiles: totalSkippedOwnedOnly,
		SkippedConflictFiles:  totalSkippedConflict,
	}

	groupKeys := make([]string, 0, len(grouped))
	for gid := range grouped {
		groupKeys = append(groupKeys, gid)
	}
	sort.Strings(groupKeys)

	for _, gid := range groupKeys {
		events := grouped[gid]
		sort.Slice(events, func(i, j int) bool {
			if events[i].EventTS == events[j].EventTS {
				return events[i].EventID < events[j].EventID
			}
			return events[i].EventTS < events[j].EventTS
		})

		srcStats := make([]SourceBackfillStats, 0, len(groupSourceStats[gid]))
		for _, acc := range groupSourceStats[gid] {
			st := acc.stats
			st.Conversations = len(acc.convs)
			srcStats = append(srcStats, st)
		}
		sort.Slice(srcStats, func(i, j int) bool {
			return srcStats[i].RootID < srcStats[j].RootID
		})

		earliestTS := ""
		latestTS := ""
		if len(events) > 0 {
			earliestTS = events[0].EventTS
			latestTS = events[len(events)-1].EventTS
		}

		displayGroupID := groupDisplayID[gid]
		if displayGroupID == "" {
			displayGroupID = gid
		}

		gres := &GroupBackfillResult{
			GroupID:               displayGroupID,
			StorageKey:            gid,
			MatchedEvents:         len(events),
			SkippedOwnedOnlyFiles: groupSkippedOwnedOnly[gid],
			SkippedConflictFiles:  groupSkippedConflict[gid],
			EarliestTS:            earliestTS,
			LatestTS:              latestTS,
			Sources:               srcStats,
		}
		result.Groups[gid] = gres

		if opts.DryRun || len(events) == 0 {
			continue
		}

		d.mu.Lock()
		gr := d.groups[gid]
		revoked := gr == nil || gr.revoked
		hubURL := ""
		token := ""
		confirmedWM := time.Unix(0, 0).UTC()
		if gr != nil {
			hubURL = gr.binding.HubURL
			token = gr.token
			confirmedWM = gr.lastConfirmedFlushedUntil
		}
		d.mu.Unlock()

		if revoked {
			gres.Revoked = true
			continue
		}
		if token == "" {
			return result, fmt.Errorf("missing device token for group %q", gid)
		}

		backfillID := newBackfillID(d.now())

		// P1-6: Backfill uploads send last confirmed live flush watermark (NEVER advance live watermark).
		summary, err := d.client.IngestEventsWithBackfillID(ctx, hubURL, token, events, confirmedWM, true, backfillID)
		if summary != nil {
			gres.UploadedEvents = summary.EventsSent
			gres.AcceptedCount = summary.AcceptedCount
			gres.DuplicateCount = summary.DuplicateCount
			gres.IgnoredCount = summary.IgnoredCount
			gres.RejectedCount = len(summary.Rejected)
			gres.BatchesSent = summary.BatchesSent
		}
		if err != nil {
			if errors.Is(err, ErrUnauthorized) {
				d.markGroupRevoked(gid)
				gres.Revoked = true
				continue
			}
			// If earlier chunks already inserted rows before a later chunk failed, preserve backfill_id so user can undo.
			if summary != nil && summary.AcceptedCount > 0 {
				gres.BackfillID = backfillID
				d.saveBackfillRecord(backfillID, displayGroupID, gid, hubURL, sinceUTC, untilUTC, cleanSourceFilters, opts.OwnedOnly, gres)
				return result, fmt.Errorf("backfill group %q partially uploaded (%d accepted, backfill_id=%s): %w", displayGroupID, summary.AcceptedCount, backfillID, err)
			}
			return result, fmt.Errorf("backfill group %q: %w", displayGroupID, err)
		}

		if summary.AcceptedCount > 0 {
			finalID := backfillID
			if summary.BackfillID != "" {
				finalID = summary.BackfillID
			}
			gres.BackfillID = finalID
			d.saveBackfillRecord(finalID, displayGroupID, gid, hubURL, sinceUTC, untilUTC, cleanSourceFilters, opts.OwnedOnly, gres)
		}
	}

	return result, nil
}

func (d *Daemon) saveBackfillRecord(
	backfillID, groupID, storageKey, hubURL string,
	sinceUTC time.Time,
	untilUTC *time.Time,
	sources []string,
	ownedOnly bool,
	gres *GroupBackfillResult,
) {
	if d.backfills == nil || backfillID == "" || gres == nil {
		return
	}
	untilStr := ""
	if untilUTC != nil && !untilUTC.IsZero() {
		untilStr = untilUTC.UTC().Format("2006-01-02T15:04:05Z")
	}
	rec := spool.BackfillRecord{
		BackfillID:     backfillID,
		GroupID:        groupID,
		BindingKey:     storageKey,
		HubURL:         hubURL,
		Since:          sinceUTC.UTC().Format("2006-01-02T15:04:05Z"),
		Until:          untilStr,
		Sources:        append([]string(nil), sources...),
		OwnedOnly:      ownedOnly,
		MatchedEvents:  gres.MatchedEvents,
		AcceptedCount:  gres.AcceptedCount,
		DuplicateCount: gres.DuplicateCount,
		IgnoredCount:   gres.IgnoredCount,
		RejectedCount:  gres.RejectedCount,
		CreatedAt:      d.now().Format("2006-01-02T15:04:05Z"),
	}
	if err := d.backfills.Record(rec); err != nil {
		d.logger.Printf("backfill history save error: %v", err)
	}
}

// ListBackfills returns locally recorded manual backfill runs (newest first), optionally filtered by groupID.
func (d *Daemon) ListBackfills(groupID string) []spool.BackfillRecord {
	if d.backfills == nil {
		return nil
	}
	return d.backfills.List(groupID)
}

// RollbackBackfill calls DELETE /v1/backfill/:backfill_id on the matching Hub and marks local history rolled back.
func (d *Daemon) RollbackBackfill(ctx context.Context, backfillID, groupID string) (*RollbackBackfillResult, error) {
	cleanID := strings.TrimSpace(backfillID)
	if !validBackfillIDRe.MatchString(cleanID) {
		return nil, fmt.Errorf("invalid backfill_id %q (expected bf_<...>)", backfillID)
	}

	storageKey, gr, err := d.resolveGroupForRollback(cleanID, strings.TrimSpace(groupID))
	if err != nil {
		return nil, err
	}

	d.mu.Lock()
	revoked := gr.revoked
	hubURL := gr.binding.HubURL
	token := gr.token
	displayGroupID := gr.binding.GroupID
	d.mu.Unlock()

	if revoked {
		return nil, fmt.Errorf("group %q is revoked (HTTP 401); cannot rollback", displayGroupID)
	}
	if token == "" {
		return nil, fmt.Errorf("missing device token for group %q", displayGroupID)
	}

	resp, err := d.client.RollbackBackfill(ctx, hubURL, token, cleanID)
	if err != nil {
		if errors.Is(err, ErrUnauthorized) {
			d.markGroupRevoked(storageKey)
		}
		return nil, fmt.Errorf("rollback %s on group %q: %w", cleanID, displayGroupID, err)
	}

	if d.backfills != nil {
		if _, saveErr := d.backfills.MarkRolledBack(cleanID, d.now(), resp.DeletedCount); saveErr != nil {
			d.logger.Printf("update backfill rollback history error: %v", saveErr)
		}
	}

	return &RollbackBackfillResult{
		BackfillID:    resp.BackfillID,
		GroupID:       displayGroupID,
		StorageKey:    storageKey,
		DeletedCount:  resp.DeletedCount,
		ServerTimeUTC: resp.ServerTimeUTC,
	}, nil
}

func (d *Daemon) resolveGroupForRollback(backfillID, groupFilter string) (string, *groupRuntime, error) {
	var localRec spool.BackfillRecord
	hasLocal := false
	if d.backfills != nil {
		localRec, hasLocal = d.backfills.Find(backfillID)
	}

	d.mu.Lock()
	defer d.mu.Unlock()

	if groupFilter != "" {
		if gr, ok := d.groups[groupFilter]; ok && gr != nil {
			return groupFilter, gr, nil
		}
		var matches []string
		for _, k := range d.groupOrder {
			if gr := d.groups[k]; gr != nil && gr.binding.GroupID == groupFilter {
				matches = append(matches, k)
			}
		}
		if len(matches) == 1 {
			return matches[0], d.groups[matches[0]], nil
		}
		if len(matches) > 1 {
			if hasLocal {
				for _, k := range matches {
					gr := d.groups[k]
					if k == localRec.BindingKey || config.NormalizeHubOrigin(gr.binding.HubURL) == config.NormalizeHubOrigin(localRec.HubURL) {
						return k, gr, nil
					}
				}
			}
			return "", nil, fmt.Errorf("ambiguous --group %q across multiple Hubs; specify binding key (%s)", groupFilter, strings.Join(matches, ", "))
		}
		return "", nil, fmt.Errorf("unknown group_id %q", groupFilter)
	}

	if hasLocal {
		if localRec.BindingKey != "" {
			if gr, ok := d.groups[localRec.BindingKey]; ok && gr != nil {
				return localRec.BindingKey, gr, nil
			}
		}
		for _, k := range d.groupOrder {
			gr := d.groups[k]
			if gr != nil && gr.binding.GroupID == localRec.GroupID &&
				(localRec.HubURL == "" || config.NormalizeHubOrigin(gr.binding.HubURL) == config.NormalizeHubOrigin(localRec.HubURL)) {
				return k, gr, nil
			}
		}
	}

	if len(d.groupOrder) == 1 {
		k := d.groupOrder[0]
		return k, d.groups[k], nil
	}
	if len(d.groupOrder) == 0 {
		return "", nil, errors.New("no enrolled groups configured")
	}
	return "", nil, fmt.Errorf("backfill_id %q not found in local history and multiple groups are configured; pass --group <id>", backfillID)
}

func (d *Daemon) hasGroupFilterMatch(groupFilter string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	if _, ok := d.groups[groupFilter]; ok {
		return true
	}
	for _, gr := range d.groups {
		if gr != nil && gr.binding.GroupID == groupFilter {
			return true
		}
	}
	return false
}

func filterBackfillSources(all []logSource, requested []string) ([]logSource, []string, error) {
	if len(requested) == 0 {
		return all, nil, nil
	}

	var clean []string
	seenFilter := make(map[string]struct{}, len(requested))
	for _, raw := range requested {
		s := strings.TrimSpace(raw)
		if s == "" {
			continue
		}
		low := strings.ToLower(s)
		if _, dup := seenFilter[low]; dup {
			continue
		}
		seenFilter[low] = struct{}{}
		clean = append(clean, s)
	}
	if len(clean) == 0 {
		return all, nil, nil
	}

	matchedFilter := make(map[string]bool, len(clean))
	var selected []logSource
	for _, src := range all {
		rLow := strings.ToLower(src.rootID)
		cLow := strings.ToLower(src.clientApp)
		keep := false
		for _, f := range clean {
			fLow := strings.ToLower(f)
			if fLow == rLow || fLow == cLow {
				keep = true
				matchedFilter[fLow] = true
			}
		}
		if keep {
			selected = append(selected, src)
		}
	}

	var unknown []string
	for _, f := range clean {
		if !matchedFilter[strings.ToLower(f)] {
			unknown = append(unknown, f)
		}
	}
	if len(unknown) > 0 {
		avail := make([]string, 0, len(all))
		for _, src := range all {
			avail = append(avail, fmt.Sprintf("%s (%s)", src.rootID, src.clientApp))
		}
		if len(avail) == 0 {
			return nil, nil, fmt.Errorf("unknown --source %q (no enabled sources found)", strings.Join(unknown, ","))
		}
		return nil, nil, fmt.Errorf("unknown --source %q (available: %s)", strings.Join(unknown, ","), strings.Join(avail, ", "))
	}

	return selected, clean, nil
}

type logSource struct {
	rootID         string
	clientApp      string
	rootPath       string
	t3InstanceID   string
	oauthTokenPath string
	accountEmail   string
	isGcpTos       bool
}

func (d *Daemon) collectLogSources() []logSource {
	var sources []logSource
	for _, wr := range d.cfg.WatchRoots {
		if !wr.Enabled || wr.Path == "" {
			continue
		}
		rootID := strings.TrimSpace(wr.SourceRootID)
		if rootID == "" {
			rootID = wr.ClientApp
		}
		sources = append(sources, logSource{
			rootID:    rootID,
			clientApp: wr.ClientApp,
			rootPath:  wr.Path,
		})
	}

	if d.cfg.T3AutoDiscovery.Enabled && d.cfg.T3AutoDiscovery.UserdataDir != "" {
		instances, err := parser.DiscoverT3Instances(
			d.cfg.T3AutoDiscovery.UserdataDir,
			d.cfg.T3AutoDiscovery.CachesDir,
			d.cfg.T3AutoDiscovery.SkipProxyAndAPIKeyInstances,
		)
		if err == nil {
			for _, inst := range instances {
				sources = append(sources, logSource{
					rootID:         "t3:" + inst.InstanceID,
					clientApp:      "t3-code",
					rootPath:       inst.BrainDir,
					t3InstanceID:   inst.InstanceID,
					oauthTokenPath: inst.OAuthTokenPath,
					accountEmail:   inst.AccountEmail,
					isGcpTos:       inst.IsGcpTos,
				})
			}
		}
	}
	return sources
}

// resolveIdentity strictly resolves each client's identity ONLY from its own configured profile
// (NEVER falling back IDE -> App/CLI OAuth, and preserving IsGcpTos across all resolvers).
func (d *Daemon) resolveIdentity(src logSource) IdentityHint {
	hint, _ := d.resolveIdentityDetailed(src)
	return hint
}

func (d *Daemon) resolveIdentityDetailed(src logSource) (IdentityHint, bool) {
	if d.identityResolver != nil {
		return d.identityResolver(src.clientApp, src.rootPath, src.t3InstanceID), false
	}

	hint := IdentityHint{T3InstanceID: src.t3InstanceID}

	switch src.clientApp {
	case "t3-code":
		hint.AccountEmail = src.accountEmail
		hint.IsGcpTos = src.isGcpTos
		if src.oauthTokenPath != "" {
			if h, err := parser.ReadOAuthTokenHint(src.oauthTokenPath); err == nil {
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
		for _, g := range d.cfg.Groups {
			if g.AccountFilter.AppStoragePath != nil && *g.AccountFilter.AppStoragePath != "" {
				h, err := parser.ReadAppStorageHint(*g.AccountFilter.AppStoragePath)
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
		}
		if !anyAppFileExists && !hadTransientErr {
			for _, g := range d.cfg.Groups {
				if g.AccountFilter.IDEVSCDBPath != nil && *g.AccountFilter.IDEVSCDBPath != "" {
					h, err := parser.ReadIDEVSCDBHint(*g.AccountFilter.IDEVSCDBPath)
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
		}
		return hint, hadTransientErr

	case "antigravity-ide":
		// Strictly read ide_vscdb_path ONLY; NEVER fall back to App or CLI OAuth!
		hadTransientErr := false
		for _, g := range d.cfg.Groups {
			if g.AccountFilter.IDEVSCDBPath != nil && *g.AccountFilter.IDEVSCDBPath != "" {
				h, err := parser.ReadIDEVSCDBHint(*g.AccountFilter.IDEVSCDBPath)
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

	case "antigravity-cli":
		// Strictly read cli_oauth_token_paths ONLY; no cli-*.log text scraping.
		hadTransientErr := false
		for _, g := range d.cfg.Groups {
			for _, p := range g.AccountFilter.CLIOAuthTokenPaths {
				h, err := parser.ReadOAuthTokenHint(p)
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
	if changed && d.watermarks != nil {
		if err := d.watermarks.Set(groupID, ts); err != nil {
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
	if d.revokedStore != nil && token != "" {
		if err := d.revokedStore.MarkRevoked(groupID, token, d.now()); err != nil {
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
