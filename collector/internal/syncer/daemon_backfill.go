package syncer

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/parser"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/spool"
)

var validBackfillIDRe = regexp.MustCompile(`^bf_[A-Za-z0-9_-]{8,48}$`)

// BackfillStage identifies the current execution phase of Daemon.Backfill.
type BackfillStage string

const (
	BackfillStageDiscover BackfillStage = "discover"
	BackfillStageParse    BackfillStage = "parse"
	BackfillStageUpload   BackfillStage = "upload"
)

// BackfillProgress reports real-time progress across Backfill stages.
type BackfillProgress struct {
	Stage          BackfillStage
	SourcesDone    int
	SourcesTotal   int
	FilesDone      int
	FilesTotal     int
	FilesSkipped   int
	EventsMatched  int
	GroupID        string
	BatchesDone    int
	BatchesTotal   int
	EventsUploaded int
	EventsTotal    int
}

// BackfillOptions controls manual historical backfill (`agy-fairshare backfill`).
type BackfillOptions struct {
	Since      time.Time
	Until      *time.Time
	Sources    []string
	GroupID    string
	DryRun     bool
	OwnedOnly  bool
	OnProgress func(BackfillProgress)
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

func newBackfillID(now time.Time) string {
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	return fmt.Sprintf("bf_%s_%s", now.UTC().Format("20060102T150405Z"), hex.EncodeToString(rnd[:]))
}

// Backfill implements manual `agy-fairshare backfill --since <rfc3339> [--until <rfc3339>] [--source <s1,s2>] [--group <id>] [--owned-only] [--dry-run]`.
// It scans local logs from offset 0 without altering live checkpoints or live logs_flushed_until,
// includes unowned pre-enrollment conversations by default (unless opts.OwnedOnly is true) while
// always blocking explicit state/scan.json owner conflicts, filters events in [Since, Until),
// and either previews detailed breakdowns (DryRun=true, zero HTTP calls) or uploads chunks tagged
// with a shared backfill_id and is_backfill=true.
func (d *Daemon) Backfill(ctx context.Context, opts BackfillOptions) (*BackfillResult, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
	}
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

	rt := d.currentRouter()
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
	seenIdxByID := make(map[string]map[string]int)
	groupSourceStats := make(map[string]map[string]*sourceAccum)
	groupSkippedOwnedOnly := make(map[string]int)
	groupSkippedConflict := make(map[string]int)
	var skippedSources []SkippedSourceInfo
	totalSkippedOwnedOnly := 0
	totalSkippedConflict := 0

	emitProgress := func(p BackfillProgress) {
		if opts.OnProgress != nil {
			opts.OnProgress(p)
		}
	}

	type discoveredSource struct {
		src                      logSource
		normHintEmail            string
		target                   *config.GroupBinding
		verified                 bool
		sourceTargetKey          string
		sourceMatchesGroupFilter bool
		files                    []string
	}

	sourcesTotal := len(selectedSources)
	activeSources := make([]discoveredSource, 0, sourcesTotal)
	filesTotal := 0

	if sourcesTotal > 0 {
		emitProgress(BackfillProgress{
			Stage:        BackfillStageDiscover,
			SourcesDone:  0,
			SourcesTotal: sourcesTotal,
			FilesTotal:   0,
		})
	}

	// Stage 1: Discover transcript files across all selected sources upfront so FilesTotal is known before parsing.
	for idx, src := range selectedSources {
		if ctx != nil {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
		}
		hint := d.resolveIdentity(src)
		target, verified := rt.RouteVerified(src.clientApp, hint.AccountEmail, hint.T3InstanceID, hint.IsGcpTos)

		files, discoverErr := parser.DiscoverTranscriptFiles(src.rootPath)
		anyFileHasMarkers := false
		if discoverErr == nil && src.clientApp != "t3-code" && d.turnAccounts != nil {
			for _, f := range files {
				if ctx != nil {
					if err := ctx.Err(); err != nil {
						return nil, err
					}
				}
				if d.turnAccounts.HasMarkers(f) {
					anyFileHasMarkers = true
					break
				}
			}
		}

		skipSource := false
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
			skipSource = true
		}

		var sourceTargetKey string
		sourceMatchesGroupFilter := false
		if !skipSource && target != nil && verified {
			sourceTargetKey = d.keyForBinding(target)
			groupDisplayID[sourceTargetKey] = target.GroupID
			sourceMatchesGroupFilter = groupFilter == "" || target.GroupID == groupFilter || sourceTargetKey == groupFilter
			if !sourceMatchesGroupFilter && !anyFileHasMarkers {
				skippedSources = append(skippedSources, SkippedSourceInfo{
					RootID:    src.rootID,
					ClientApp: src.clientApp,
					Reason:    "group_filtered",
				})
				skipSource = true
			}
		}

		if !skipSource && (discoverErr != nil || len(files) == 0) {
			skippedSources = append(skippedSources, SkippedSourceInfo{
				RootID:    src.rootID,
				ClientApp: src.clientApp,
				Reason:    "no_transcripts",
			})
			skipSource = true
		}

		if !skipSource {
			filesTotal += len(files)
			activeSources = append(activeSources, discoveredSource{
				src:                      src,
				normHintEmail:            strings.ToLower(strings.TrimSpace(hint.AccountEmail)),
				target:                   target,
				verified:                 verified,
				sourceTargetKey:          sourceTargetKey,
				sourceMatchesGroupFilter: sourceMatchesGroupFilter,
				files:                    files,
			})
		}

		emitProgress(BackfillProgress{
			Stage:        BackfillStageDiscover,
			SourcesDone:  idx + 1,
			SourcesTotal: sourcesTotal,
			FilesTotal:   filesTotal,
		})
	}

	// Stage 2: Parse discovered transcript files (always honor record timestamps rather than file mtime).
	filesDone := 0
	filesSkipped := 0
	eventsMatched := 0

	emitParseProgress := func() {
		emitProgress(BackfillProgress{
			Stage:         BackfillStageParse,
			SourcesDone:   sourcesTotal,
			SourcesTotal:  sourcesTotal,
			FilesDone:     filesDone,
			FilesTotal:    filesTotal,
			FilesSkipped:  filesSkipped,
			EventsMatched: eventsMatched,
		})
	}

	if filesTotal > 0 {
		emitParseProgress()
	}

	for _, ds := range activeSources {
		src := ds.src
		for _, filePath := range ds.files {
			if ctx != nil {
				if err := ctx.Err(); err != nil {
					return nil, err
				}
			}
			hasMarkers := src.clientApp != "t3-code" && d.turnAccounts != nil && d.turnAccounts.HasMarkers(filePath)
			if !hasMarkers && (ds.target == nil || !ds.verified || !ds.sourceMatchesGroupFilter) {
				filesDone++
				filesSkipped++
				emitParseProgress()
				continue
			}

			convID := parser.ExtractConversationID(filePath)
			convKey := conversationOwnerKey(src.rootID, convID)
			owner, hasOwner := d.scan.GetOwner(convKey)

			if !hasMarkers {
				// Always reject explicit owner conflicts in state/scan.json.
				if hasOwner && ownerConflicts(owner, ds.sourceTargetKey, ds.normHintEmail) {
					groupSkippedConflict[ds.sourceTargetKey]++
					totalSkippedConflict++
					filesDone++
					filesSkipped++
					emitParseProgress()
					continue
				}

				isOwned := hasOwner && owner.VerifiedAt != ""
				if opts.OwnedOnly && !isOwned {
					groupSkippedOwnedOnly[ds.sourceTargetKey]++
					totalSkippedOwnedOnly++
					filesDone++
					filesSkipped++
					emitParseProgress()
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
				filesDone++
				filesSkipped++
				emitParseProgress()
				continue
			}

			turnCtx := turnOwnerContext{
				rt:               rt,
				clientApp:        src.clientApp,
				filePath:         filePath,
				hasMarkers:       hasMarkers,
				transientErr:     false,
				normHintEmail:    ds.normHintEmail,
				fallbackTarget:   ds.target,
				fallbackVerified: ds.verified && ds.sourceMatchesGroupFilter,
				fallbackKey:      ds.sourceTargetKey,
				owner:            owner,
				hasOwner:         hasOwner,
				requireVerified:  true,
			}

			countedPreMarkerConflict := false
			countedPreMarkerOwnedOnly := false

			for i, ev := range res.Events {
				var lineOff int64
				if i < len(res.EventOffsets) {
					lineOff = res.EventOffsets[i]
				}
				tr := d.resolveTurnOwner(turnCtx, lineOff, opts.OwnedOnly)
				switch tr.outcome {
				case turnOwnerConflict:
					if !countedPreMarkerConflict {
						groupSkippedConflict[ds.sourceTargetKey]++
						totalSkippedConflict++
						countedPreMarkerConflict = true
					}
					continue
				case turnOwnerUnownedSkipped:
					if !countedPreMarkerOwnedOnly {
						groupSkippedOwnedOnly[ds.sourceTargetKey]++
						totalSkippedOwnedOnly++
						countedPreMarkerOwnedOnly = true
					}
					continue
				case turnOwnerMatched:
				default:
					continue
				}
				evTarget := tr.target
				if evTarget == nil {
					continue
				}
				evTargetKey := d.keyForBinding(evTarget)
				if groupFilter != "" && evTarget.GroupID != groupFilter && evTargetKey != groupFilter {
					continue
				}
				if tr.clientApp != "" {
					ev.ClientApp = tr.clientApp
				}

				groupDisplayID[evTargetKey] = evTarget.GroupID
				if seenIdxByID[evTargetKey] == nil {
					seenIdxByID[evTargetKey] = make(map[string]int)
				}
				if groupSourceStats[evTargetKey] == nil {
					groupSourceStats[evTargetKey] = make(map[string]*sourceAccum)
				}

				if existingIdx, dup := seenIdxByID[evTargetKey][ev.EventID]; dup {
					grouped[evTargetKey][existingIdx] = ev
					continue
				}
				seenIdxByID[evTargetKey][ev.EventID] = len(grouped[evTargetKey])
				grouped[evTargetKey] = append(grouped[evTargetKey], ev)
				eventsMatched++

				acc := groupSourceStats[evTargetKey][src.rootID]
				if acc == nil {
					acc = &sourceAccum{
						stats: SourceBackfillStats{
							RootID:    src.rootID,
							ClientApp: ev.ClientApp,
						},
						convs: make(map[string]struct{}),
					}
					groupSourceStats[evTargetKey][src.rootID] = acc
				}
				acc.stats.MatchedEvents++
				if tr.isOwned {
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

			filesDone++
			emitParseProgress()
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
		if ctx != nil {
			if err := ctx.Err(); err != nil {
				return result, err
			}
		}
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

		// Persist backfill_id BEFORE sending the first HTTP ingest batch so `--rollback` can undo
		// partial uploads even if a later batch fails or state/backfills.json is unwritable.
		if saveErr := d.saveBackfillRecord(backfillID, displayGroupID, gid, hubURL, sinceUTC, untilUTC, cleanSourceFilters, opts.OwnedOnly, gres); saveErr != nil {
			return result, fmt.Errorf("persist backfill_id %s for group %q before upload: %w", backfillID, displayGroupID, saveErr)
		}

		// P1-6: Backfill uploads send last confirmed live flush watermark (NEVER advance live watermark).
		d.syncClientProxy()
		summary, err := d.client.IngestEventsWithBackfillIDProgress(ctx, hubURL, token, events, confirmedWM, true, backfillID,
			func(done, total, eventsSent, eventsTotal int) {
				emitProgress(BackfillProgress{
					Stage:          BackfillStageUpload,
					SourcesDone:    sourcesTotal,
					SourcesTotal:   sourcesTotal,
					FilesDone:      filesTotal,
					FilesTotal:     filesTotal,
					FilesSkipped:   filesSkipped,
					EventsMatched:  eventsMatched,
					GroupID:        displayGroupID,
					BatchesDone:    done,
					BatchesTotal:   total,
					EventsUploaded: eventsSent,
					EventsTotal:    eventsTotal,
				})
			},
		)
		if summary != nil {
			gres.UploadedEvents = summary.EventsSent
			gres.AcceptedCount = summary.AcceptedCount
			gres.DuplicateCount = summary.DuplicateCount
			gres.IgnoredCount = summary.IgnoredCount
			gres.RejectedCount = len(summary.Rejected)
			gres.BatchesSent = summary.BatchesSent
		}
		if err != nil {
			finalID := backfillID
			if summary != nil && summary.BackfillID != "" {
				finalID = summary.BackfillID
			}
			if summary != nil && summary.AcceptedCount > 0 {
				gres.BackfillID = finalID
			}
			if saveErr := d.saveBackfillRecord(finalID, displayGroupID, gid, hubURL, sinceUTC, untilUTC, cleanSourceFilters, opts.OwnedOnly, gres); saveErr != nil {
				return result, fmt.Errorf("backfill group %q failed (backfill_id=%s, save error: %v): %w", displayGroupID, finalID, saveErr, err)
			}
			if errors.Is(err, ErrUnauthorized) {
				d.markGroupRevoked(gid)
				gres.Revoked = true
				if gres.BackfillID != "" {
					return result, fmt.Errorf("backfill group %q unauthorized after partial upload (%d accepted, backfill_id=%s): %w", displayGroupID, summary.AcceptedCount, gres.BackfillID, err)
				}
				return result, fmt.Errorf("backfill group %q unauthorized: %w", displayGroupID, err)
			}
			if gres.BackfillID != "" {
				return result, fmt.Errorf("backfill group %q partially uploaded (%d accepted, backfill_id=%s): %w", displayGroupID, summary.AcceptedCount, gres.BackfillID, err)
			}
			return result, fmt.Errorf("backfill group %q (backfill_id=%s): %w", displayGroupID, finalID, err)
		}

		finalID := backfillID
		if summary != nil && summary.BackfillID != "" {
			finalID = summary.BackfillID
		}
		if summary != nil && summary.AcceptedCount > 0 {
			gres.BackfillID = finalID
		}
		if saveErr := d.saveBackfillRecord(finalID, displayGroupID, gid, hubURL, sinceUTC, untilUTC, cleanSourceFilters, opts.OwnedOnly, gres); saveErr != nil {
			return result, fmt.Errorf("update backfill history for backfill_id=%s: %w", finalID, saveErr)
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
) error {
	if d.backfills == nil || backfillID == "" || gres == nil {
		return nil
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
		return err
	}
	return nil
}

// ListBackfills returns locally recorded manual backfill runs (newest first), optionally filtered by groupID.
func (d *Daemon) ListBackfills(groupID string) []spool.BackfillRecord {
	if d.backfills == nil {
		return nil
	}
	return d.backfills.List(groupID)
}

// RollbackBackfill calls DELETE /v1/backfill/:backfill_id on the matching Hub in a loop until
// has_more == false (each rollback page commits atomically via DB.batch()) and marks local history rolled back.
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

	const maxRollbackPaginationIterations = 100
	totalDeleted := 0
	var lastResp *model.BackfillRollbackResponse
	for iter := 0; iter < maxRollbackPaginationIterations; iter++ {
		if ctx != nil {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
		}
		d.syncClientProxy()
		resp, err := d.client.RollbackBackfill(ctx, hubURL, token, cleanID)
		if err != nil {
			if errors.Is(err, ErrUnauthorized) {
				d.markGroupRevoked(storageKey)
			}
			return nil, fmt.Errorf("rollback %s on group %q: %w", cleanID, displayGroupID, err)
		}
		lastResp = resp
		totalDeleted += resp.DeletedCount
		if !resp.HasMore {
			break
		}
	}
	if lastResp != nil && lastResp.HasMore {
		return nil, fmt.Errorf("rollback %s on group %q exceeded max pagination iterations (%d) after deleting %d events; retry rollback to finish",
			cleanID, displayGroupID, maxRollbackPaginationIterations, totalDeleted)
	}

	if d.backfills != nil {
		if _, saveErr := d.backfills.MarkRolledBack(cleanID, d.now(), totalDeleted); saveErr != nil {
			d.logger.Printf("update backfill rollback history error: %v", saveErr)
		}
	}

	respID := cleanID
	serverTime := ""
	if lastResp != nil {
		if lastResp.BackfillID != "" {
			respID = lastResp.BackfillID
		}
		serverTime = lastResp.ServerTimeUTC
	}

	return &RollbackBackfillResult{
		BackfillID:    respID,
		GroupID:       displayGroupID,
		StorageKey:    storageKey,
		DeletedCount:  totalDeleted,
		ServerTimeUTC: serverTime,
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
