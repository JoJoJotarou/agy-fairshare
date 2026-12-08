package syncer

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/parser"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/router"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/spool"
)

// IdentityHint represents the strictly in-memory local account identity for a watch source.
type IdentityHint struct {
	AccountEmail string
	T3InstanceID string
	IsGcpTos     bool
}

// IdentityResolver optionally overrides how local account hints are resolved (useful for testing).
type IdentityResolver func(clientApp, rootPath, t3InstanceID string) IdentityHint

// BackfillOptions controls manual historical backfill (`agy-fairshare backfill`).
type BackfillOptions struct {
	Since   time.Time
	GroupID string
	DryRun  bool
}

// GroupBackfillResult summarizes backfill results for one family group.
type GroupBackfillResult struct {
	GroupID        string
	MatchedEvents  int
	UploadedEvents int
	AcceptedCount  int
	DuplicateCount int
	IgnoredCount   int
	RejectedCount  int
	BatchesSent    int
	Revoked        bool
}

// BackfillResult aggregates manual backfill results across matched groups.
type BackfillResult struct {
	DryRun bool
	Since  time.Time
	Groups map[string]*GroupBackfillResult
}

type groupRuntime struct {
	binding          config.GroupBinding
	token            string
	revoked          bool
	etag             string
	lastStatePoll    time.Time
	lastAnchorSent   time.Time
	firstQueuedAt    time.Time
	lastQueuedAt     time.Time
	consecutiveFails int
	nextRetryAfter   time.Time
}

// Daemon coordinates multi-group log scanning, durable spooling, T3 cache anchor submission,
// ETag state caching, and strict 401 revocation isolation.
type Daemon struct {
	cfg              *config.DeviceConfig
	tokens           *config.TokenStore
	router           *router.Router
	spool            *spool.Spool
	checkpoints      *spool.CheckpointStore
	client           *Client
	logger           *log.Logger
	identityResolver IdentityResolver
	nowFunc          func() time.Time

	mu              sync.Mutex
	groups          map[string]*groupRuntime
	groupOrder      []string
	anchorCacheSeen map[string]time.Time // cachePath -> last modtime submitted
}

// DaemonOption customizes Daemon construction.
type DaemonOption func(*Daemon)

// WithClient overrides the HTTP Client used by Daemon.
func WithClient(c *Client) DaemonOption {
	return func(d *Daemon) { d.client = c }
}

// WithLogger overrides the diagnostic logger (never logs emails, tokens, prompts, or file paths).
func WithLogger(l *log.Logger) DaemonOption {
	return func(d *Daemon) { d.logger = l }
}

// WithIdentityResolver overrides local account identity resolution.
func WithIdentityResolver(fn IdentityResolver) DaemonOption {
	return func(d *Daemon) { d.identityResolver = fn }
}

// WithNowFunc overrides the clock for deterministic testing.
func WithNowFunc(fn func() time.Time) DaemonOption {
	return func(d *Daemon) { d.nowFunc = fn }
}

// NewDaemon initializes a multi-group collector daemon backed by durable spool and checkpoints under dataDir.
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

	d := &Daemon{
		cfg:             cfg,
		tokens:          tokens,
		router:          router.New(cfg.Groups),
		spool:           sp,
		checkpoints:     cp,
		client:          NewClient(model.DefaultAgentVersion),
		logger:          log.New(os.Stderr, "[agy-fairshare] ", log.LstdFlags),
		nowFunc:         func() time.Time { return time.Now().UTC() },
		groups:          make(map[string]*groupRuntime, len(cfg.Groups)),
		groupOrder:      make([]string, 0, len(cfg.Groups)),
		anchorCacheSeen: make(map[string]time.Time),
	}

	for _, g := range cfg.Groups {
		tok, _ := tokens.Get(g.GroupID)
		d.groups[g.GroupID] = &groupRuntime{
			binding: g,
			token:   tok,
		}
		d.groupOrder = append(d.groupOrder, g.GroupID)
	}

	for _, opt := range opts {
		if opt != nil {
			opt(d)
		}
	}
	return d, nil
}

func (d *Daemon) now() time.Time {
	if d.nowFunc != nil {
		return d.nowFunc().UTC()
	}
	return time.Now().UTC()
}

// IsGroupRevoked returns true if Hub returned HTTP 401 for groupID and polling was halted.
func (d *Daemon) IsGroupRevoked(groupID string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	gr, ok := d.groups[groupID]
	return ok && gr.revoked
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

// Run starts the lightweight multi-group collector loop with 2s debounce upload,
// periodic watch-root/T3 cache scanning, and ETag state polling until ctx is cancelled.
func (d *Daemon) Run(ctx context.Context) error {
	scanInterval := 1 * time.Second
	ticker := time.NewTicker(scanInterval)
	defer ticker.Stop()

	// Perform an immediate initial scan & state sync on startup.
	d.ScanLogs()
	d.FlushDueGroups(ctx, true)
	d.ScanAndSubmitT3Anchors(ctx, false)
	d.PollStates(ctx, true)

	for {
		select {
		case <-ctx.Done():
			// Best-effort checkpoint flush on shutdown.
			_ = d.checkpoints.Save()
			return ctx.Err()
		case <-ticker.C:
			if d.allGroupsRevoked() {
				return errors.New("all configured groups have been revoked (HTTP 401); halting daemon")
			}
			d.ScanLogs()
			d.FlushDueGroups(ctx, false)
			d.ScanAndSubmitT3Anchors(ctx, false)
			d.PollStates(ctx, false)
		}
	}
}

// RunOnce executes a single synchronous scan -> flush -> anchor -> state poll cycle across all active groups.
func (d *Daemon) RunOnce(ctx context.Context) error {
	d.ScanLogs()
	d.FlushDueGroups(ctx, true)
	d.ScanAndSubmitT3Anchors(ctx, true)
	d.PollStates(ctx, true)
	return nil
}

// ScanLogs incrementally reads all enabled watch roots and auto-discovered T3 instances,
// routes finalized events to their matching group's durable spool, and silently drops unmatched events.
func (d *Daemon) ScanLogs() int {
	sources := d.collectLogSources()
	totalEnqueued := 0
	checkpointsDirty := false
	now := d.now()

	for _, src := range sources {
		files, err := parser.DiscoverTranscriptFiles(src.rootPath)
		if err != nil || len(files) == 0 {
			continue
		}

		// Resolve local account identity strictly in memory and route to target group (or drop).
		hint := d.resolveIdentity(src.clientApp, src.rootPath, src.t3InstanceID, src.oauthTokenPath)
		target := d.router.Route(src.clientApp, hint.AccountEmail, hint.T3InstanceID, hint.IsGcpTos)

		for _, filePath := range files {
			st, err := os.Stat(filePath)
			if err != nil {
				continue
			}

			cp, hasCP := d.checkpoints.Get(filePath)
			if hasCP && cp.Offset == st.Size() && cp.Size == st.Size() && cp.ModTimeUnix == st.ModTime().UnixNano() {
				continue
			}

			startOffset := int64(0)
			if hasCP {
				startOffset = cp.Offset
			}

			// If account is unmatched (personal or GCP ToS), advance checkpoint to EOF and silently drop!
			if target == nil {
				d.checkpoints.Set(filePath, spool.FileCheckpoint{
					Offset:      st.Size(),
					Size:        st.Size(),
					ModTimeUnix: st.ModTime().UnixNano(),
				})
				checkpointsDirty = true
				continue
			}

			if d.IsGroupRevoked(target.GroupID) {
				continue
			}

			events, nextOffset, err := parser.ParseUsageFile(filePath, parser.ParseUsageOptions{
				ClientApp: src.clientApp,
				OS:        d.cfg.OS,
				Offset:    startOffset,
			})
			if err != nil {
				continue
			}

			if len(events) > 0 {
				if err := d.spool.Enqueue(target.GroupID, events); err != nil {
					d.logger.Printf("spool enqueue error for group %s: %v", target.GroupID, err)
					continue
				}
				totalEnqueued += len(events)
				d.markGroupQueued(target.GroupID, now)
			}

			lastTS := cp.LastEventTS
			if len(events) > 0 {
				lastTS = events[len(events)-1].EventTS
			}
			if !hasCP || nextOffset != cp.Offset || st.Size() != cp.Size {
				d.checkpoints.Set(filePath, spool.FileCheckpoint{
					Offset:      nextOffset,
					Size:        st.Size(),
					ModTimeUnix: st.ModTime().UnixNano(),
					LastEventTS: lastTS,
				})
				checkpointsDirty = true
			}
		}
	}

	if checkpointsDirty {
		if err := d.checkpoints.Save(); err != nil {
			d.logger.Printf("checkpoint save error: %v", err)
		}
	}
	return totalEnqueued
}

// FlushDueGroups uploads spooled events for groups whose debounce/max-batch window has elapsed (or all if force=true).
func (d *Daemon) FlushDueGroups(ctx context.Context, force bool) {
	now := d.now()
	debounce := time.Duration(d.cfg.Upload.DebounceSeconds) * time.Second
	if debounce <= 0 {
		debounce = 2 * time.Second
	}
	maxBatchWait := time.Duration(d.cfg.Upload.MaxBatchSeconds) * time.Second
	if maxBatchWait <= 0 {
		maxBatchWait = 15 * time.Second
	}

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
		d.mu.Unlock()

		pendingCount, err := d.spool.Len(groupID)
		if err != nil || pendingCount == 0 {
			continue
		}

		if !force && !lastQ.IsZero() {
			debounced := now.Sub(lastQ) >= debounce
			maxWaited := !firstQ.IsZero() && now.Sub(firstQ) >= maxBatchWait
			if !debounced && !maxWaited {
				continue
			}
		}

		flushedAny := false
		for {
			events, err := d.spool.Peek(groupID, MaxIngestBatchEvents, MaxIngestBatchBytes-1024)
			if err != nil || len(events) == 0 {
				break
			}

			summary, err := d.client.IngestEvents(ctx, hubURL, token, events, now, false)
			if err != nil {
				if errors.Is(err, ErrUnauthorized) {
					d.markGroupRevoked(groupID)
				} else {
					d.recordGroupFailure(groupID, now)
					d.logger.Printf("ingest error for group %s: %v", groupID, err)
				}
				break
			}

			if err := d.spool.Ack(groupID, len(events)); err != nil {
				d.logger.Printf("spool ack error for group %s: %v", groupID, err)
				break
			}
			flushedAny = true
			if len(summary.Rejected) > 0 {
				d.logger.Printf("group %s ingest partial rejected=%d accepted=%d dup=%d",
					groupID, len(summary.Rejected), summary.AcceptedCount, summary.DuplicateCount)
			}
			d.recordGroupSuccess(groupID)

			// If fewer than a full batch were peeked, check if more remain.
			rem, _ := d.spool.Len(groupID)
			if rem == 0 {
				d.clearGroupQueued(groupID)
				break
			}
		}

		// After a successful upload, proactively refresh /v1/state once.
		if flushedAny && !d.IsGroupRevoked(groupID) {
			d.pollGroupState(ctx, groupID)
		}
	}
}

// ScanAndSubmitT3Anchors reads ~/.t3/caches/*.json (zero-subprocess) and uploads verified
// quota snapshots to the matching group's POST /v1/anchor endpoint.
func (d *Daemon) ScanAndSubmitT3Anchors(ctx context.Context, force bool) {
	if !d.cfg.T3AutoDiscovery.Enabled || !d.cfg.T3AutoDiscovery.ReadT3LimitsCache {
		return
	}
	cachesDir := d.cfg.T3AutoDiscovery.CachesDir
	if cachesDir == "" {
		return
	}
	entries, err := os.ReadDir(cachesDir)
	if err != nil {
		return
	}

	minInterval := time.Duration(d.cfg.QuotaProbe.T3CacheMinIntervalSeconds) * time.Second
	if minInterval <= 0 {
		minInterval = 120 * time.Second
	}
	now := d.now()

	for _, e := range entries {
		if e.IsDir() || filepath.Ext(e.Name()) != ".json" {
			continue
		}
		cachePath := filepath.Join(cachesDir, e.Name())
		info, err := e.Info()
		if err != nil {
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

		// Enrich email hint from T3 instance oauth token if cache file didn't include email.
		emailHint := snap.AccountEmail
		if emailHint == "" && d.cfg.T3AutoDiscovery.UserdataDir != "" {
			if instances, err := parser.DiscoverT3Instances(
				d.cfg.T3AutoDiscovery.UserdataDir,
				cachesDir,
				d.cfg.T3AutoDiscovery.SkipProxyAndAPIKeyInstances,
			); err == nil {
				for _, inst := range instances {
					if inst.InstanceID == snap.InstanceID {
						if em, err := parser.ReadOAuthTokenEmail(inst.OAuthTokenPath); err == nil && em != "" {
							emailHint = em
						}
						break
					}
				}
			}
		}

		// Strict verification gate: anchors MUST ONLY be uploaded when verified == true!
		target, verified := d.router.RouteVerified("t3-code", emailHint, snap.InstanceID, snap.IsGcpTos)
		if target == nil || !verified {
			continue
		}

		d.mu.Lock()
		gr := d.groups[target.GroupID]
		if gr == nil || gr.revoked || gr.token == "" {
			d.mu.Unlock()
			continue
		}
		if !force && !gr.lastAnchorSent.IsZero() && now.Sub(gr.lastAnchorSent) < minInterval {
			d.mu.Unlock()
			continue
		}
		hubURL := gr.binding.HubURL
		token := gr.token
		d.mu.Unlock()

		batch, err := parser.BuildVerifiedAnchorBatch(snap, verified, now)
		if err != nil {
			continue
		}

		if _, err := d.client.Anchor(ctx, hubURL, token, *batch); err != nil {
			if errors.Is(err, ErrUnauthorized) {
				d.markGroupRevoked(target.GroupID)
			} else {
				d.logger.Printf("anchor submit error for group %s: %v", target.GroupID, err)
			}
			continue
		}

		d.mu.Lock()
		d.anchorCacheSeen[cachePath] = info.ModTime()
		if gr := d.groups[target.GroupID]; gr != nil {
			gr.lastAnchorSent = now
		}
		d.mu.Unlock()
	}
}

// PollStates fetches GET /v1/state for each active group whose state_poll_seconds interval has elapsed.
func (d *Daemon) PollStates(ctx context.Context, force bool) {
	pollEvery := time.Duration(d.cfg.Upload.StatePollSeconds) * time.Second
	if pollEvery <= 0 {
		pollEvery = 60 * time.Second
	}
	now := d.now()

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
		d.pollGroupState(ctx, groupID)
	}
}

func (d *Daemon) pollGroupState(ctx context.Context, groupID string) {
	d.mu.Lock()
	gr := d.groups[groupID]
	if gr == nil || gr.revoked || gr.token == "" {
		d.mu.Unlock()
		return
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
		return
	}

	if !res.NotModified && len(res.RawJSON) > 0 && statePath != "" {
		if err := WriteStateAtomic(statePath, res.RawJSON); err != nil {
			d.logger.Printf("write state cache error for group %s: %v", groupID, err)
		}
	}

	d.mu.Lock()
	if gr := d.groups[groupID]; gr != nil {
		gr.etag = res.ETag
		gr.lastStatePoll = now
		gr.consecutiveFails = 0
		gr.nextRetryAfter = time.Time{}
	}
	d.mu.Unlock()
}

// Backfill implements manual `agy-fairshare backfill --since <rfc3339> [--group <id>] [--dry-run]`.
// It scans local logs from offset 0 without altering live checkpoints, filters events >= opts.Since,
// and either previews counts (DryRun=true, zero HTTP calls) or uploads chunks with is_backfill=true.
func (d *Daemon) Backfill(ctx context.Context, opts BackfillOptions) (*BackfillResult, error) {
	if opts.Since.IsZero() {
		return nil, errors.New("backfill requires non-zero Since timestamp")
	}

	if opts.GroupID != "" {
		if d.cfg.FindGroup(opts.GroupID) == nil {
			return nil, fmt.Errorf("unknown group_id %q", opts.GroupID)
		}
	}

	sinceUTC := opts.Since.UTC()
	sources := d.collectLogSources()
	grouped := make(map[string][]model.UsageEvent)
	seenIDs := make(map[string]map[string]struct{})

	for _, src := range sources {
		files, err := parser.DiscoverTranscriptFiles(src.rootPath)
		if err != nil || len(files) == 0 {
			continue
		}

		hint := d.resolveIdentity(src.clientApp, src.rootPath, src.t3InstanceID, src.oauthTokenPath)
		target := d.router.Route(src.clientApp, hint.AccountEmail, hint.T3InstanceID, hint.IsGcpTos)
		if target == nil {
			continue
		}
		if opts.GroupID != "" && target.GroupID != opts.GroupID {
			continue
		}

		if seenIDs[target.GroupID] == nil {
			seenIDs[target.GroupID] = make(map[string]struct{})
		}

		for _, filePath := range files {
			events, _, err := parser.ParseUsageFile(filePath, parser.ParseUsageOptions{
				ClientApp: src.clientApp,
				OS:        d.cfg.OS,
				Offset:    0,
				Since:     &sinceUTC,
			})
			if err != nil {
				continue
			}
			for _, ev := range events {
				if _, dup := seenIDs[target.GroupID][ev.EventID]; dup {
					continue
				}
				seenIDs[target.GroupID][ev.EventID] = struct{}{}
				grouped[target.GroupID] = append(grouped[target.GroupID], ev)
			}
		}
	}

	result := &BackfillResult{
		DryRun: opts.DryRun,
		Since:  sinceUTC,
		Groups: make(map[string]*GroupBackfillResult),
	}

	groupIDs := make([]string, 0, len(grouped))
	for gid := range grouped {
		groupIDs = append(groupIDs, gid)
	}
	sort.Strings(groupIDs)

	for _, gid := range groupIDs {
		events := grouped[gid]
		sort.Slice(events, func(i, j int) bool {
			if events[i].EventTS == events[j].EventTS {
				return events[i].EventID < events[j].EventID
			}
			return events[i].EventTS < events[j].EventTS
		})

		gres := &GroupBackfillResult{
			GroupID:       gid,
			MatchedEvents: len(events),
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
		if gr != nil {
			hubURL = gr.binding.HubURL
			token = gr.token
		}
		d.mu.Unlock()

		if revoked {
			gres.Revoked = true
			continue
		}
		if token == "" {
			return result, fmt.Errorf("missing device token for group %q", gid)
		}

		summary, err := d.client.IngestEvents(ctx, hubURL, token, events, d.now(), true)
		if err != nil {
			if errors.Is(err, ErrUnauthorized) {
				d.markGroupRevoked(gid)
				gres.Revoked = true
				continue
			}
			return result, fmt.Errorf("backfill group %q: %w", gid, err)
		}

		gres.UploadedEvents = summary.EventsSent
		gres.AcceptedCount = summary.AcceptedCount
		gres.DuplicateCount = summary.DuplicateCount
		gres.IgnoredCount = summary.IgnoredCount
		gres.RejectedCount = len(summary.Rejected)
		gres.BatchesSent = summary.BatchesSent
	}

	return result, nil
}

type logSource struct {
	clientApp      string
	rootPath       string
	t3InstanceID   string
	oauthTokenPath string
}

func (d *Daemon) collectLogSources() []logSource {
	var sources []logSource
	for _, wr := range d.cfg.WatchRoots {
		if !wr.Enabled || wr.Path == "" {
			continue
		}
		sources = append(sources, logSource{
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
					clientApp:      "t3-code",
					rootPath:       inst.BrainDir,
					t3InstanceID:   inst.InstanceID,
					oauthTokenPath: inst.OAuthTokenPath,
				})
			}
		}
	}
	return sources
}

func (d *Daemon) resolveIdentity(clientApp, rootPath, t3InstanceID, oauthTokenPath string) IdentityHint {
	if d.identityResolver != nil {
		return d.identityResolver(clientApp, rootPath, t3InstanceID)
	}

	hint := IdentityHint{T3InstanceID: t3InstanceID}

	switch clientApp {
	case "t3-code":
		if oauthTokenPath != "" {
			if email, err := parser.ReadOAuthTokenEmail(oauthTokenPath); err == nil && email != "" {
				hint.AccountEmail = email
			}
		}
	case "antigravity-app":
		for _, g := range d.cfg.Groups {
			if g.AccountFilter.AppStoragePath != nil && *g.AccountFilter.AppStoragePath != "" {
				if h, err := parser.ReadAppStorageHint(*g.AccountFilter.AppStoragePath); err == nil && h.Email != "" {
					hint.AccountEmail = h.Email
					hint.IsGcpTos = h.IsGcpTos
					return hint
				}
			}
		}
	case "antigravity-cli":
		for _, g := range d.cfg.Groups {
			for _, p := range g.AccountFilter.CLIOAuthTokenPaths {
				if email, err := parser.ReadOAuthTokenEmail(p); err == nil && email != "" {
					hint.AccountEmail = email
					return hint
				}
			}
		}
	default:
		// Try app storage or OAuth token hints for IDE / other ACP clients.
		for _, g := range d.cfg.Groups {
			if g.AccountFilter.AppStoragePath != nil && *g.AccountFilter.AppStoragePath != "" {
				if h, err := parser.ReadAppStorageHint(*g.AccountFilter.AppStoragePath); err == nil && h.Email != "" {
					hint.AccountEmail = h.Email
					hint.IsGcpTos = h.IsGcpTos
					return hint
				}
			}
			for _, p := range g.AccountFilter.CLIOAuthTokenPaths {
				if email, err := parser.ReadOAuthTokenEmail(p); err == nil && email != "" {
					hint.AccountEmail = email
					return hint
				}
			}
		}
	}

	return hint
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
	defer d.mu.Unlock()
	if gr := d.groups[groupID]; gr != nil && !gr.revoked {
		gr.revoked = true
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
