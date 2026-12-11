package cli

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/i18n"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/spool"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/syncer"
)

func cmdBackfill(args []string, flagLang string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("backfill", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		sinceStr   string
		days       int
		untilStr   string
		sources    csvFlag
		groupID    string
		dryRun     bool
		ownedOnly  bool
		listMode   bool
		rollbackID string
		jsonOut    bool
		configFlag string
	)
	fs.StringVar(&sinceStr, "since", "", "Start timestamp in RFC3339 inclusive (e.g. 2026-12-07T10:00:00+08:00 or 2026-12-07T02:00:00Z)")
	fs.IntVar(&days, "days", 0, "Backfill the last N days from now (mutually exclusive with --since)")
	fs.StringVar(&untilStr, "until", "", "Optional end timestamp in RFC3339 exclusive (omit for no upper bound)")
	fs.Var(&sources, "source", "Optional source filter by source_root_id or client_app (comma-separated or repeated; omit for all)")
	fs.StringVar(&groupID, "group", "", "Optional target group_id (or binding key)")
	fs.BoolVar(&dryRun, "dry-run", false, "Preview matched events and per-source breakdown locally without uploading")
	fs.BoolVar(&ownedOnly, "owned-only", false, "Only backfill events verified by turn markers or conversation_owners.json")
	fs.BoolVar(&listMode, "list", false, "List local backfill history (IDs, ranges, counts, rollback status)")
	fs.StringVar(&rollbackID, "rollback", "", "Rollback a previous backfill by backfill_id via Hub DELETE /v1/backfill/:id")
	fs.BoolVar(&jsonOut, "json", false, "Output backfill result as JSON")
	fs.StringVar(&configFlag, "config", "", "Path to config.json")

	if err := fs.Parse(args); err != nil {
		return 2
	}

	lang := resolveLang(flagLang, configFlag)

	rollbackID = strings.TrimSpace(rollbackID)
	groupID = strings.TrimSpace(groupID)
	sinceStr = strings.TrimSpace(sinceStr)
	untilStr = strings.TrimSpace(untilStr)

	daysSet := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "days" {
			daysSet = true
		}
	})

	if listMode && rollbackID != "" {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyBackfillErrListAndRb))
		return 2
	}
	if (listMode || rollbackID != "") && (sinceStr != "" || daysSet || untilStr != "" || len(sources) > 0 || dryRun || ownedOnly) {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyBackfillErrCombo))
		return 2
	}

	var (
		since time.Time
		until *time.Time
		err   error
	)
	if !listMode && rollbackID == "" {
		if sinceStr != "" && daysSet {
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyBackfillErrSinceAndDays))
			return 2
		}
		if sinceStr == "" && !daysSet {
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyBackfillErrSinceReq))
			return 2
		}
		if daysSet {
			if days < 1 || days > 3650 {
				fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyBackfillErrInvalidDays))
				return 2
			}
			since = nowFunc().UTC().Add(-time.Duration(days) * 24 * time.Hour)
		} else {
			since, err = time.Parse(time.RFC3339Nano, sinceStr)
			if err != nil {
				fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyBackfillErrInvalidSince, sinceStr, err))
				return 2
			}
		}
		if untilStr != "" {
			parsedUntil, parseErr := time.Parse(time.RFC3339Nano, untilStr)
			if parseErr != nil {
				fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyBackfillErrInvalidUntil, untilStr, parseErr))
				return 2
			}
			uUTC := parsedUntil.UTC()
			if !uUTC.After(since.UTC()) {
				fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyBackfillErrUntilAfterSince))
				return 2
			}
			until = &uUTC
		}
	}

	cfgPath, err := resolveConfigPath(configFlag)
	if err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyErrPrefix, err))
		return 1
	}

	dataDir := filepath.Dir(cfgPath)
	cfg, err := config.LoadConfig(cfgPath)
	if err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyErrLoadConfig, err))
		return 1
	}
	lang = resolveLangWithConfig(flagLang, cfg)

	tokens, err := config.LoadTokens(config.TokensPathForConfig(cfgPath))
	if err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyErrLoadTokens, err))
		return 1
	}

	client := newClientFunc()
	client.SetConfigProxy(cfg.ProxyURL)

	// Backfill/list/rollback never mutate live checkpoints, spool, or watermarks, so run
	// in backfill-only mode without contending with a background `agy-fairshare run` lock.
	daemon, err := syncer.NewDaemon(cfg, tokens, dataDir,
		syncer.WithClient(client),
		syncer.WithLogger(log.New(stderr, "[agy-fairshare] ", log.LstdFlags)),
		syncer.WithBackfillOnly(),
	)
	if err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyBackfillErrInitDaemon, err))
		return 1
	}

	if listMode {
		records := daemon.ListBackfills(groupID)
		if jsonOut {
			if records == nil {
				records = []spool.BackfillRecord{}
			}
			return writeJSON(stdout, stderr, lang, records)
		}
		if len(records) == 0 {
			fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyBackfillListEmpty))
			return 0
		}
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyBackfillListHeader, len(records)))
		for _, rec := range records {
			win := i18n.T(lang, i18n.KeyBackfillRangeSince, rec.Since)
			if rec.Until != "" {
				win = fmt.Sprintf("[%s, %s)", rec.Since, rec.Until)
			}
			srcLabel := i18n.T(lang, i18n.KeyBackfillSourceAll)
			if len(rec.Sources) > 0 {
				srcLabel = strings.Join(rec.Sources, ",")
			}
			status := i18n.T(lang, i18n.KeyBackfillListStatusActive)
			if rec.RolledBackAt != "" {
				status = i18n.T(lang, i18n.KeyBackfillListStatusRolled, rec.RolledBackAt, rec.DeletedCount)
			}
			fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyBackfillListItem,
				rec.BackfillID, rec.GroupID, win, srcLabel, rec.AcceptedCount, rec.DuplicateCount, rec.IgnoredCount, rec.CreatedAt, status))
		}
		return 0
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if rollbackID != "" {
		rb, err := daemon.RollbackBackfill(ctx, rollbackID, groupID)
		if err != nil {
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyBackfillErrRollback, err))
			return 1
		}
		if jsonOut {
			return writeJSON(stdout, stderr, lang, rb)
		}
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyBackfillRollbackDone,
			rb.BackfillID, rb.GroupID, rb.DeletedCount, rb.ServerTimeUTC))
		return 0
	}

	var onProgress func(syncer.BackfillProgress)
	var progressRenderer *backfillProgressRenderer
	if !jsonOut {
		progressRenderer = newBackfillProgressRenderer(stderr, lang, dryRun, isTerminalWriterFunc(stderr))
		onProgress = progressRenderer.OnProgress
	}

	res, err := daemon.Backfill(ctx, syncer.BackfillOptions{
		Since:      since.UTC(),
		Until:      until,
		Sources:    sources,
		GroupID:    groupID,
		DryRun:     dryRun,
		OwnedOnly:  ownedOnly,
		OnProgress: onProgress,
	})
	if progressRenderer != nil {
		progressRenderer.Finish()
	}
	if err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyBackfillErrRun, err))
		return 1
	}

	if jsonOut {
		return writeJSON(stdout, stderr, lang, res)
	}

	rangeLabel := i18n.T(lang, i18n.KeyBackfillRangeSince, res.Since.Format("2006-01-02T15:04:05Z"))
	if res.Until != nil {
		rangeLabel = fmt.Sprintf("[%s, %s)", res.Since.Format("2006-01-02T15:04:05Z"), res.Until.Format("2006-01-02T15:04:05Z"))
	}
	if dryRun {
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyBackfillDryRunHeader, rangeLabel))
	} else {
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyBackfillDoneHeader, rangeLabel))
	}

	if len(res.Groups) == 0 {
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyBackfillNoEvents))
		printBackfillDiagnostics(stdout, lang, res)
		return 0
	}

	gids := make([]string, 0, len(res.Groups))
	for gid := range res.Groups {
		gids = append(gids, gid)
	}
	sort.Strings(gids)

	for _, gid := range gids {
		g := res.Groups[gid]
		label := g.GroupID
		if label == "" {
			label = gid
		}
		if dryRun {
			fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyBackfillDryRunGroup, label, g.MatchedEvents, g.EarliestTS, g.LatestTS))
		} else if g.Revoked {
			fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyBackfillRevokedGroup, label, g.MatchedEvents))
		} else {
			summary := i18n.T(lang, i18n.KeyBackfillGroupSummary, label, g.MatchedEvents, g.AcceptedCount, g.DuplicateCount)
			if g.IgnoredCount > 0 || g.RejectedCount > 0 {
				summary += i18n.T(lang, i18n.KeyBackfillGroupExtraCounts, g.IgnoredCount, g.RejectedCount)
			}
			fmt.Fprintln(stdout, summary)
			if g.BackfillID != "" {
				fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyBackfillUndoHint, g.BackfillID))
			}
		}
		if len(g.Sources) > 0 {
			parts := make([]string, 0, len(g.Sources))
			for _, s := range g.Sources {
				parts = append(parts, i18n.T(lang, i18n.KeyBackfillSourceItem,
					s.RootID, s.MatchedEvents, s.Conversations, s.OwnedEvents, s.UnownedEvents))
			}
			fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyBackfillSourcesLine, strings.Join(parts, "; ")))
		}
		if g.SkippedConflictFiles > 0 || g.SkippedOwnedOnlyFiles > 0 {
			fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyBackfillSkippedFiles, g.SkippedConflictFiles, g.SkippedOwnedOnlyFiles))
		}
	}
	if len(res.SkippedSources) > 0 {
		printSkippedSources(stdout, lang, res.SkippedSources)
	}
	return 0
}

func writeJSON(stdout, stderr io.Writer, lang i18n.Lang, v any) int {
	enc := json.NewEncoder(stdout)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyBackfillErrEncodeJSON, err))
		return 1
	}
	return 0
}

func printBackfillDiagnostics(w io.Writer, lang i18n.Lang, res *syncer.BackfillResult) {
	if res == nil {
		return
	}
	if res.SkippedConflictFiles > 0 || res.SkippedOwnedOnlyFiles > 0 {
		fmt.Fprintln(w, i18n.T(lang, i18n.KeyBackfillSkippedFiles, res.SkippedConflictFiles, res.SkippedOwnedOnlyFiles))
	}
	if len(res.SkippedSources) > 0 {
		printSkippedSources(w, lang, res.SkippedSources)
	}
}

func printSkippedSources(w io.Writer, lang i18n.Lang, skipped []syncer.SkippedSourceInfo) {
	parts := make([]string, 0, len(skipped))
	for _, s := range skipped {
		parts = append(parts, fmt.Sprintf("%s:%s", s.RootID, localizeSkippedReason(lang, s.Reason)))
	}
	fmt.Fprintln(w, i18n.T(lang, i18n.KeyBackfillSkippedSources, strings.Join(parts, ", ")))
}

func localizeSkippedReason(lang i18n.Lang, reason string) string {
	switch reason {
	case "account_unmatched":
		return i18n.T(lang, i18n.KeyBackfillReasonUnmatched)
	case "gcp_tos_ignored":
		return i18n.T(lang, i18n.KeyBackfillReasonGcpTos)
	case "cli_token_missing":
		return i18n.T(lang, i18n.KeyBackfillReasonCLIToken)
	case "t3_token_missing":
		return i18n.T(lang, i18n.KeyBackfillReasonT3Token)
	case "not_logged_in":
		return i18n.T(lang, i18n.KeyBackfillReasonNotLoggedIn)
	case "group_filtered":
		return i18n.T(lang, i18n.KeyBackfillReasonGroupFilter)
	case "no_transcripts":
		return i18n.T(lang, i18n.KeyBackfillReasonNoTranscript)
	default:
		return reason
	}
}

const backfillProgressThrottle = 80 * time.Millisecond

var isTerminalWriterFunc = isTerminalWriter

func isTerminalWriter(w io.Writer) bool {
	f, ok := w.(*os.File)
	if !ok {
		return false
	}
	st, err := f.Stat()
	if err != nil {
		return false
	}
	return st.Mode()&os.ModeCharDevice != 0
}

type backfillProgressRenderer struct {
	mu           sync.Mutex
	w            io.Writer
	lang         i18n.Lang
	totalStages  int
	isTTY        bool
	now          func() time.Time
	lastStage    syncer.BackfillStage
	lastGroupID  string
	lastEmitAt   time.Time
	lastLine     string
	hasActiveTTY bool
}

func newBackfillProgressRenderer(w io.Writer, lang i18n.Lang, dryRun, isTTY bool) *backfillProgressRenderer {
	totalStages := 3
	if dryRun {
		totalStages = 2
	}
	return &backfillProgressRenderer{
		w:           w,
		lang:        lang,
		totalStages: totalStages,
		isTTY:       isTTY,
		now:         nowFunc,
	}
}

func (r *backfillProgressRenderer) OnProgress(p syncer.BackfillProgress) {
	if r == nil || r.w == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()

	msg := formatBackfillProgress(r.lang, r.totalStages, p)
	if msg == "" {
		return
	}

	stageChanged := p.Stage != r.lastStage || (p.Stage == syncer.BackfillStageUpload && p.GroupID != r.lastGroupID)
	final := isBackfillStageFinal(p)

	if r.isTTY {
		now := r.now()
		if !stageChanged && !final && !r.lastEmitAt.IsZero() && now.Sub(r.lastEmitAt) < backfillProgressThrottle {
			return
		}
		fmt.Fprintf(r.w, "\r\x1b[2K%s", msg)
		r.hasActiveTTY = true
		r.lastEmitAt = now
		r.lastStage = p.Stage
		r.lastGroupID = p.GroupID
		return
	}

	if !stageChanged && !final {
		return
	}
	r.lastStage = p.Stage
	r.lastGroupID = p.GroupID
	if msg == r.lastLine {
		return
	}
	r.lastLine = msg
	fmt.Fprintln(r.w, msg)
}

func (r *backfillProgressRenderer) Finish() {
	if r == nil || r.w == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.isTTY && r.hasActiveTTY {
		fmt.Fprint(r.w, "\r\x1b[2K")
		r.hasActiveTTY = false
	}
}

func isBackfillStageFinal(p syncer.BackfillProgress) bool {
	switch p.Stage {
	case syncer.BackfillStageDiscover:
		return p.SourcesTotal > 0 && p.SourcesDone >= p.SourcesTotal
	case syncer.BackfillStageParse:
		return p.FilesTotal > 0 && p.FilesDone >= p.FilesTotal
	case syncer.BackfillStageUpload:
		return p.BatchesTotal > 0 && p.BatchesDone >= p.BatchesTotal
	default:
		return false
	}
}

func formatBackfillProgress(lang i18n.Lang, totalStages int, p syncer.BackfillProgress) string {
	switch p.Stage {
	case syncer.BackfillStageDiscover:
		return i18n.T(lang, i18n.KeyBackfillProgressDiscover, 1, totalStages, p.SourcesDone, p.SourcesTotal, p.FilesTotal)
	case syncer.BackfillStageParse:
		if p.FilesSkipped > 0 {
			return i18n.T(lang, i18n.KeyBackfillProgressParseSkipped, 2, totalStages, p.FilesDone, p.FilesTotal, p.FilesSkipped, p.EventsMatched)
		}
		return i18n.T(lang, i18n.KeyBackfillProgressParse, 2, totalStages, p.FilesDone, p.FilesTotal, p.EventsMatched)
	case syncer.BackfillStageUpload:
		return i18n.T(lang, i18n.KeyBackfillProgressUpload, 3, totalStages, p.BatchesDone, p.BatchesTotal, p.EventsUploaded, p.EventsTotal)
	default:
		return ""
	}
}
