package syncer

import (
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"strings"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/parser"
)

const (
	cliProbeTimeout            = 15 * time.Second
	anchorRemainingEpsilon     = 0.01
	anchorResetTolerance       = 60 * time.Second
	anchorHeartbeatInterval    = 15 * time.Minute
	postExpiryRefreshWindow    = 15 * time.Minute
	postExpiryT3MinInterval    = 15 * time.Second
	postExpiryCLIProbeInterval = 60 * time.Second
)

// ScanAndSubmitT3Anchors reads cache JSONs belonging strictly to eligible T3 instances returned
// by DiscoverT3Instances (never blindly scanning caches_dir) and uploads verified quota snapshots
// using each group's last confirmed live logs_flushed_until watermark.
func (d *Daemon) ScanAndSubmitT3Anchors(ctx context.Context, force bool) error {
	cfgSnap := d.snapshotConfig()
	if !cfgSnap.T3AutoDiscovery.Enabled || !cfgSnap.T3AutoDiscovery.ReadT3LimitsCache {
		return nil
	}
	homes := cfgSnap.T3AutoDiscovery.ResolveHomes(os.Getenv("T3CODE_HOME"))
	if len(homes) == 0 {
		return nil
	}

	// P1-12: Strictly enumerate eligible instances from settings.json (cached by mtime/size);
	// NEVER blindly scan caches_dir!
	var instances []parser.T3Instance
	for _, home := range homes {
		discovered, err := d.identity.DiscoverT3Instances(
			home.UserdataDir,
			home.CachesDir,
			cfgSnap.T3AutoDiscovery.SkipProxyAndAPIKeyInstances,
		)
		if err != nil || len(discovered) == 0 {
			continue
		}
		instances = append(instances, discovered...)
	}
	if len(instances) == 0 {
		return nil
	}

	minInterval := time.Duration(cfgSnap.QuotaProbe.T3CacheMinIntervalSeconds) * time.Second
	if minInterval <= 0 {
		minInterval = 120 * time.Second
	}
	now := d.now()
	rt := d.currentRouter()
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
			if h, err := d.identity.ReadOAuthTokenHint(inst.OAuthTokenPath); err == nil {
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
		target, verified := rt.RouteVerified("t3-code", emailHint, inst.InstanceID, isGcpTos)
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
		effectiveMinInterval := minInterval
		if hasPostExpiryPendingWindowLocked(gr, now) && postExpiryT3MinInterval < effectiveMinInterval {
			effectiveMinInterval = postExpiryT3MinInterval
		}
		if !force && !gr.lastAnchorSent.IsZero() && now.Sub(gr.lastAnchorSent) < effectiveMinInterval {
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

		if !force {
			d.mu.Lock()
			gr := d.groups[targetKey]
			shouldSend := shouldSendAnchorBatchLocked(gr, batch.Anchors, now)
			if !shouldSend {
				// Do NOT mark d.anchorCacheSeen[cachePath] when skipped solely by the local 15m throttle,
				// so once the 15-minute cooldown expires this unchanged file is re-evaluated and uploaded.
				if gr != nil {
					if snap.ObservedAt.After(gr.lastObservedAt) {
						gr.lastObservedAt = snap.ObservedAt
					}
					updateMinRemainingPctLocked(gr, batch.Anchors)
				}
				d.mu.Unlock()
				continue
			}
			d.mu.Unlock()
		}

		d.syncClientProxy()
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
			recordSentAnchorsLocked(gr, batch.Anchors, now)
		}
		d.mu.Unlock()
	}

	return errors.Join(errs...)
}

// ProbeCLIQuotaAnchors executes the `agy usage --json` subprocess fallback (15s timeout)
// when no fresh T3 cache anchor or recent group observation arrived within group_skip_minutes,
// honoring normal_poll_minutes vs low_pool_poll_minutes (<= 20% remaining) and strict account verification.
// Regardless of success or failure (non-zero exit, malformed JSON, account mismatch, etc.),
// gr.lastCLIProbe is always updated so failed probes never trigger a per-tick fork storm.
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
	rt := d.currentRouter()
	target, verified := rt.RouteVerified("antigravity-cli", hint.AccountEmail, "", hint.IsGcpTos)
	if target == nil || !verified {
		return nil
	}

	now := d.now()
	cfgSnap := d.snapshotConfig()
	normalPoll := time.Duration(cfgSnap.QuotaProbe.NormalPollMinutes) * time.Minute
	if normalPoll <= 0 {
		normalPoll = 15 * time.Minute
	}
	lowPoolPoll := time.Duration(cfgSnap.QuotaProbe.LowPoolPollMinutes) * time.Minute
	if lowPoolPoll <= 0 {
		lowPoolPoll = 5 * time.Minute
	}
	groupSkip := time.Duration(cfgSnap.QuotaProbe.GroupSkipMinutes) * time.Minute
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
	if !force && (now.Before(gr.nextRetryAfter) || now.Before(gr.nextCLIProbeAfter)) {
		d.mu.Unlock()
		return nil
	}

	postExpiryPending := hasPostExpiryPendingWindowLocked(gr, now)

	// Respect group_skip_minutes unless a tracked window just expired and still awaits a new anchor.
	mostRecentObs := gr.lastAnchorSent
	if gr.lastObservedAt.After(mostRecentObs) {
		mostRecentObs = gr.lastObservedAt
	}
	if !force && !postExpiryPending && !mostRecentObs.IsZero() && now.Sub(mostRecentObs) < groupSkip {
		d.mu.Unlock()
		return nil
	}

	// Respect low_pool_poll_minutes when latest known remaining % <= 20%, else normal_poll_minutes.
	// During the bounded post-expiry refresh window, allow a faster 60s probe cooldown while
	// keeping normal pollInterval as the failure exponential backoff base.
	pollInterval := normalPoll
	if gr.latestMinRemainingPct != nil && *gr.latestMinRemainingPct <= 20.0 {
		pollInterval = lowPoolPoll
	}
	effectivePollInterval := pollInterval
	if postExpiryPending && postExpiryCLIProbeInterval < effectivePollInterval {
		effectivePollInterval = postExpiryCLIProbeInterval
	}
	if !force && !gr.lastCLIProbe.IsZero() && now.Sub(gr.lastCLIProbe) < effectivePollInterval {
		d.mu.Unlock()
		return nil
	}

	// Stamp lastCLIProbe BEFORE spawning the subprocess so every outcome (error, bad JSON,
	// account mismatch, batch error, network error) respects cooldown and never fork-storms!
	gr.lastCLIProbe = now
	hubURL := gr.binding.HubURL
	token := gr.token
	confirmedWM := gr.lastConfirmedFlushedUntil
	d.mu.Unlock()

	probeCtx, cancel := context.WithTimeout(ctx, cliProbeTimeout)
	defer cancel()

	out, err := d.cmdRunner(probeCtx, binPath, "usage", "--json")
	if err != nil {
		d.recordCLIProbeFailure(targetKey, now, pollInterval)
		d.logger.Printf("agy usage fallback probe error for group %s: %v", targetKey, err)
		return fmt.Errorf("agy usage probe %s: %w", targetKey, err)
	}

	snap, err := parser.ParseAgyUsageJSON(out, now)
	if err != nil {
		d.recordCLIProbeFailure(targetKey, now, pollInterval)
		d.logger.Printf("agy usage fallback parse error for group %s: %v", targetKey, err)
		return fmt.Errorf("parse agy usage %s: %w", targetKey, err)
	}

	// Re-verify account identity using both local CLI credential hint and probe output.
	if hint.AccountEmail != "" && snap.AccountEmail != "" && !strings.EqualFold(hint.AccountEmail, snap.AccountEmail) {
		d.recordCLIProbeFailure(targetKey, now, pollInterval)
		return nil
	}
	finalEmail := hint.AccountEmail
	if finalEmail == "" {
		finalEmail = snap.AccountEmail
	}
	finalGcpTos := hint.IsGcpTos || snap.IsGcpTos
	finalTarget, finalVerified := d.currentRouter().RouteVerified("antigravity-cli", finalEmail, "", finalGcpTos)
	if finalTarget == nil || !finalVerified || d.keyForBinding(finalTarget) != targetKey {
		d.recordCLIProbeFailure(targetKey, now, pollInterval)
		return nil
	}

	// P1-6: Anchor-only upload carries last confirmed live flush watermark.
	batch, err := parser.BuildVerifiedAnchorBatch(snap, finalVerified, confirmedWM)
	if err != nil {
		d.recordCLIProbeFailure(targetKey, now, pollInterval)
		return nil
	}

	if !force {
		d.mu.Lock()
		gr := d.groups[targetKey]
		shouldSend := shouldSendAnchorBatchLocked(gr, batch.Anchors, now)
		if !shouldSend {
			if gr != nil {
				gr.lastCLIProbe = now
				gr.cliProbeFails = 0
				gr.nextCLIProbeAfter = time.Time{}
				if snap.ObservedAt.After(gr.lastObservedAt) {
					gr.lastObservedAt = snap.ObservedAt
				}
				updateMinRemainingPctLocked(gr, batch.Anchors)
			}
			d.mu.Unlock()
			return nil
		}
		d.mu.Unlock()
	}

	d.syncClientProxy()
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
		gr.cliProbeFails = 0
		gr.nextCLIProbeAfter = time.Time{}
		gr.lastAnchorSent = now
		if snap.ObservedAt.After(gr.lastObservedAt) {
			gr.lastObservedAt = snap.ObservedAt
		}
		updateMinRemainingPctLocked(gr, batch.Anchors)
		recordSentAnchorsLocked(gr, batch.Anchors, now)
	}
	d.mu.Unlock()
	return nil
}

func (d *Daemon) recordCLIProbeFailure(groupID string, now time.Time, baseInterval time.Duration) {
	d.mu.Lock()
	defer d.mu.Unlock()
	gr := d.groups[groupID]
	if gr == nil {
		return
	}
	gr.lastCLIProbe = now
	gr.cliProbeFails++
	backoff := baseInterval
	if backoff <= 0 {
		backoff = 5 * time.Minute
	}
	// Cap repeated CLI probe failures at 1 hour so broken binaries don't waste CPU.
	shift := gr.cliProbeFails - 1
	if shift > 2 {
		shift = 2
	}
	backoff = backoff * time.Duration(1<<shift)
	if backoff > time.Hour {
		backoff = time.Hour
	}
	gr.nextCLIProbeAfter = now.Add(backoff)
}

func (d *Daemon) findAgyBinaryRoot() (binPath, rootPath string) {
	cfgSnap := d.snapshotConfig()
	for _, wr := range cfgSnap.WatchRoots {
		if !wr.Enabled || wr.AgyBinaryPath == nil {
			continue
		}
		p := strings.TrimSpace(*wr.AgyBinaryPath)
		if p != "" && wr.ClientApp == "antigravity-cli" {
			return p, wr.Path
		}
	}
	for _, wr := range cfgSnap.WatchRoots {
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

func updateStateObservationsLocked(gr *groupRuntime, st *model.LocalStateCache, now time.Time) {
	if gr == nil || st == nil {
		return
	}
	if gr.windowResetAt == nil {
		gr.windowResetAt = make(map[string]time.Time)
	}
	if gr.windowAwaitingSince == nil {
		gr.windowAwaitingSince = make(map[string]time.Time)
	}
	windows := []struct {
		key string
		w   model.WindowSnapshot
	}{
		{key: "gemini:5h", w: st.Pools.Gemini.W5h},
		{key: "gemini:7d", w: st.Pools.Gemini.W7d},
		{key: "3p:5h", w: st.Pools.ThirdP.W5h},
		{key: "3p:7d", w: st.Pools.ThirdP.W7d},
	}
	var minPct *float64
	for _, entry := range windows {
		w := entry.w
		if w.OfficialRemainingPct != nil {
			v := *w.OfficialRemainingPct
			if minPct == nil || v < *minPct {
				copyV := v
				minPct = &copyV
			}
		}
		var obsAt time.Time
		if w.ObservedAt != nil && *w.ObservedAt != "" {
			if ts, err := time.Parse(time.RFC3339Nano, *w.ObservedAt); err == nil {
				obsAt = ts.UTC()
				if obsAt.After(gr.lastObservedAt) {
					gr.lastObservedAt = obsAt
				}
			}
		}
		if w.ResetAt != nil && strings.TrimSpace(*w.ResetAt) != "" {
			if rt, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(*w.ResetAt)); err == nil {
				gr.windowResetAt[entry.key] = rt.UTC()
				if rt.UTC().After(now) {
					delete(gr.windowAwaitingSince, entry.key)
				}
			}
		} else if w.AwaitingNewCycle {
			if _, exists := gr.windowAwaitingSince[entry.key]; !exists {
				gr.windowAwaitingSince[entry.key] = now
			}
		} else {
			delete(gr.windowAwaitingSince, entry.key)
			if w.Idle && !obsAt.IsZero() {
				if prevReset, hasPrev := gr.windowResetAt[entry.key]; hasPrev && !obsAt.Before(prevReset) {
					delete(gr.windowResetAt, entry.key)
				}
			}
		}
	}
	if minPct != nil {
		gr.latestMinRemainingPct = minPct
	}
}

func hasPostExpiryPendingWindowLocked(gr *groupRuntime, now time.Time) bool {
	if gr == nil {
		return false
	}
	for _, resetAt := range gr.windowResetAt {
		if !resetAt.IsZero() && !now.Before(resetAt) && now.Sub(resetAt) <= postExpiryRefreshWindow {
			return true
		}
	}
	for _, since := range gr.windowAwaitingSince {
		if !since.IsZero() && !now.Before(since) && now.Sub(since) <= postExpiryRefreshWindow {
			return true
		}
	}
	return false
}

func shouldSendAnchorBatchLocked(gr *groupRuntime, anchors []model.QuotaAnchorItem, now time.Time) bool {
	if gr == nil || len(anchors) == 0 {
		return false
	}
	if len(gr.lastSentAnchors) == 0 {
		return true
	}
	for _, a := range anchors {
		key := a.PoolID + ":" + a.WindowType
		prev, ok := gr.lastSentAnchors[key]
		if !ok {
			return true
		}
		if a.Source != prev.source {
			return true
		}
		if math.Abs(a.RemainingPct-prev.remainingPct) >= anchorRemainingEpsilon {
			return true
		}
		if !resetAtUnchanged(prev.resetAt, a.ResetAt) {
			return true
		}
		if now.Sub(prev.sentAt) >= anchorHeartbeatInterval {
			return true
		}
	}
	return false
}

func recordSentAnchorsLocked(gr *groupRuntime, anchors []model.QuotaAnchorItem, now time.Time) {
	if gr == nil || len(anchors) == 0 {
		return
	}
	if gr.lastSentAnchors == nil {
		gr.lastSentAnchors = make(map[string]sentAnchorSnapshot, len(anchors))
	}
	if gr.windowResetAt == nil {
		gr.windowResetAt = make(map[string]time.Time, len(anchors))
	}
	if gr.windowAwaitingSince == nil {
		gr.windowAwaitingSince = make(map[string]time.Time)
	}
	for _, a := range anchors {
		var resetCopy *string
		if a.ResetAt != nil {
			s := *a.ResetAt
			resetCopy = &s
		}
		key := a.PoolID + ":" + a.WindowType
		gr.lastSentAnchors[key] = sentAnchorSnapshot{
			remainingPct: a.RemainingPct,
			resetAt:      resetCopy,
			source:       a.Source,
			sentAt:       now,
		}
		obsAt, obsErr := time.Parse(time.RFC3339Nano, strings.TrimSpace(a.ObservedAt))
		if a.ResetAt != nil && strings.TrimSpace(*a.ResetAt) != "" {
			if rt, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(*a.ResetAt)); err == nil {
				gr.windowResetAt[key] = rt.UTC()
				if rt.UTC().After(now) {
					delete(gr.windowAwaitingSince, key)
				}
			}
		} else if prevReset, hasPrev := gr.windowResetAt[key]; hasPrev {
			if obsErr == nil && !obsAt.UTC().Before(prevReset) {
				delete(gr.windowResetAt, key)
				delete(gr.windowAwaitingSince, key)
			}
		}
	}
}

func resetAtUnchanged(prev, curr *string) bool {
	if prev == nil && curr == nil {
		return true
	}
	if prev == nil || curr == nil {
		return false
	}
	p := strings.TrimSpace(*prev)
	c := strings.TrimSpace(*curr)
	if p == c {
		return true
	}
	pt, err1 := time.Parse(time.RFC3339Nano, p)
	ct, err2 := time.Parse(time.RFC3339Nano, c)
	if err1 == nil && err2 == nil {
		diff := ct.Sub(pt)
		if diff < 0 {
			diff = -diff
		}
		return diff <= anchorResetTolerance
	}
	return false
}
