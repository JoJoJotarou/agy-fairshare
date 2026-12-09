package cli

import (
	"context"
	"flag"
	"fmt"
	"io"
	"log"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/syncer"
)

func cmdBackfill(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("backfill", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		sinceStr   string
		untilStr   string
		sources    csvFlag
		groupID    string
		dryRun     bool
		ownedOnly  bool
		listMode   bool
		rollbackID string
		configFlag string
	)
	fs.StringVar(&sinceStr, "since", "", "Start timestamp in RFC3339 inclusive (e.g. 2026-12-07T10:00:00+08:00 or 2026-12-07T02:00:00Z)")
	fs.StringVar(&untilStr, "until", "", "Optional end timestamp in RFC3339 exclusive (omit for no upper bound)")
	fs.Var(&sources, "source", "Optional source filter by source_root_id or client_app (comma-separated or repeated; omit for all)")
	fs.StringVar(&groupID, "group", "", "Optional target group_id (or binding key)")
	fs.BoolVar(&dryRun, "dry-run", false, "Preview matched events and per-source breakdown locally without uploading")
	fs.BoolVar(&ownedOnly, "owned-only", false, "Only backfill events verified by turn markers or conversation_owners.json")
	fs.BoolVar(&listMode, "list", false, "List local backfill history (IDs, ranges, counts, rollback status)")
	fs.StringVar(&rollbackID, "rollback", "", "Rollback a previous backfill by backfill_id via Hub DELETE /v1/backfill/:id")
	fs.StringVar(&configFlag, "config", "", "Path to device-config.json")

	if err := fs.Parse(args); err != nil {
		return 2
	}

	rollbackID = strings.TrimSpace(rollbackID)
	groupID = strings.TrimSpace(groupID)
	sinceStr = strings.TrimSpace(sinceStr)
	untilStr = strings.TrimSpace(untilStr)

	if listMode && rollbackID != "" {
		fmt.Fprintln(stderr, "error: --list and --rollback cannot be used together")
		return 2
	}
	if (listMode || rollbackID != "") && (sinceStr != "" || untilStr != "" || len(sources) > 0 || dryRun || ownedOnly) {
		fmt.Fprintln(stderr, "error: --list/--rollback cannot be combined with --since, --until, --source, --owned-only, or --dry-run")
		return 2
	}

	var (
		since time.Time
		until *time.Time
		err   error
	)
	if !listMode && rollbackID == "" {
		if sinceStr == "" {
			fmt.Fprintln(stderr, "error: --since <RFC3339> is required (or use --list / --rollback <backfill_id>)")
			return 2
		}
		since, err = time.Parse(time.RFC3339Nano, sinceStr)
		if err != nil {
			fmt.Fprintf(stderr, "invalid --since timestamp %q (expected RFC3339): %v\n", sinceStr, err)
			return 2
		}
		if untilStr != "" {
			parsedUntil, parseErr := time.Parse(time.RFC3339Nano, untilStr)
			if parseErr != nil {
				fmt.Fprintf(stderr, "invalid --until timestamp %q (expected RFC3339): %v\n", untilStr, parseErr)
				return 2
			}
			uUTC := parsedUntil.UTC()
			if !uUTC.After(since.UTC()) {
				fmt.Fprintln(stderr, "error: --until must be after --since")
				return 2
			}
			until = &uUTC
		}
	}

	cfgPath, err := resolveConfigPath(configFlag)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}

	dataDir := filepath.Dir(cfgPath)
	cfg, err := config.LoadConfig(cfgPath)
	if err != nil {
		fmt.Fprintf(stderr, "load config failed: %v\n", err)
		return 1
	}
	tokens, err := config.LoadTokens(config.TokensPathForConfig(cfgPath))
	if err != nil {
		fmt.Fprintf(stderr, "load tokens failed: %v\n", err)
		return 1
	}

	// Backfill/list/rollback never mutate live checkpoints, spool, or watermarks, so run
	// in backfill-only mode without contending with a background `agy-fairshare run` lock.
	daemon, err := syncer.NewDaemon(cfg, tokens, dataDir,
		syncer.WithClient(newClientFunc()),
		syncer.WithLogger(log.New(stderr, "[agy-fairshare] ", log.LstdFlags)),
		syncer.WithBackfillOnly(),
	)
	if err != nil {
		fmt.Fprintf(stderr, "init daemon failed: %v\n", err)
		return 1
	}

	if listMode {
		records := daemon.ListBackfills(groupID)
		if len(records) == 0 {
			fmt.Fprintln(stdout, "No local backfill history found.")
			return 0
		}
		fmt.Fprintf(stdout, "Local backfill history (%d record(s)):\n", len(records))
		for _, rec := range records {
			win := "since " + rec.Since
			if rec.Until != "" {
				win = fmt.Sprintf("[%s, %s)", rec.Since, rec.Until)
			}
			srcLabel := "all"
			if len(rec.Sources) > 0 {
				srcLabel = strings.Join(rec.Sources, ",")
			}
			status := "active"
			if rec.RolledBackAt != "" {
				status = fmt.Sprintf("rolled_back(%s, deleted=%d)", rec.RolledBackAt, rec.DeletedCount)
			}
			fmt.Fprintf(stdout, "  %s  group=%s  %s  sources=%s  accepted=%d duplicate=%d ignored=%d  created=%s  status=%s\n",
				rec.BackfillID, rec.GroupID, win, srcLabel, rec.AcceptedCount, rec.DuplicateCount, rec.IgnoredCount, rec.CreatedAt, status)
		}
		return 0
	}

	if rollbackID != "" {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		rb, err := daemon.RollbackBackfill(ctx, rollbackID, groupID)
		if err != nil {
			fmt.Fprintf(stderr, "rollback failed: %v\n", err)
			return 1
		}
		fmt.Fprintf(stdout, "Rolled back backfill %s for group %s (deleted=%d, server_time=%s)\n",
			rb.BackfillID, rb.GroupID, rb.DeletedCount, rb.ServerTimeUTC)
		return 0
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()

	res, err := daemon.Backfill(ctx, syncer.BackfillOptions{
		Since:     since.UTC(),
		Until:     until,
		Sources:   sources,
		GroupID:   groupID,
		DryRun:    dryRun,
		OwnedOnly: ownedOnly,
	})
	if err != nil {
		fmt.Fprintf(stderr, "backfill failed: %v\n", err)
		return 1
	}

	rangeLabel := "since " + res.Since.Format("2006-01-02T15:04:05Z")
	if res.Until != nil {
		rangeLabel = fmt.Sprintf("[%s, %s)", res.Since.Format("2006-01-02T15:04:05Z"), res.Until.Format("2006-01-02T15:04:05Z"))
	}
	if dryRun {
		fmt.Fprintf(stdout, "[DRY RUN] Backfill %s (no data uploaded)\n", rangeLabel)
	} else {
		fmt.Fprintf(stdout, "Backfill complete %s\n", rangeLabel)
	}

	if len(res.Groups) == 0 {
		fmt.Fprintln(stdout, "  No matching events found.")
		printBackfillDiagnostics(stdout, res)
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
			fmt.Fprintf(stdout, "  group=%s matched=%d range=%s..%s\n", label, g.MatchedEvents, g.EarliestTS, g.LatestTS)
		} else if g.Revoked {
			fmt.Fprintf(stdout, "  group=%s matched=%d REVOKED (HTTP 401)\n", label, g.MatchedEvents)
		} else {
			fmt.Fprintf(stdout, "  group=%s matched=%d uploaded=%d accepted=%d duplicate=%d ignored=%d rejected=%d batches=%d\n",
				label, g.MatchedEvents, g.UploadedEvents, g.AcceptedCount, g.DuplicateCount, g.IgnoredCount, g.RejectedCount, g.BatchesSent)
			if g.BackfillID != "" {
				fmt.Fprintf(stdout, "    backfill_id=%s\n", g.BackfillID)
				fmt.Fprintf(stdout, "    undo: agy-fairshare backfill --rollback %s\n", g.BackfillID)
			}
		}
		if len(g.Sources) > 0 {
			parts := make([]string, 0, len(g.Sources))
			for _, s := range g.Sources {
				parts = append(parts, fmt.Sprintf("%s=%d (owned=%d, unowned=%d, convs=%d, range=%s..%s)",
					s.RootID, s.MatchedEvents, s.OwnedEvents, s.UnownedEvents, s.Conversations, s.EarliestTS, s.LatestTS))
			}
			fmt.Fprintf(stdout, "    sources: %s\n", strings.Join(parts, "; "))
		}
		if g.SkippedConflictFiles > 0 || g.SkippedOwnedOnlyFiles > 0 {
			fmt.Fprintf(stdout, "    skipped_files: conflict=%d owned_only=%d\n", g.SkippedConflictFiles, g.SkippedOwnedOnlyFiles)
		}
	}
	if len(res.SkippedSources) > 0 {
		printSkippedSources(stdout, res.SkippedSources)
	}
	return 0
}

func printBackfillDiagnostics(w io.Writer, res *syncer.BackfillResult) {
	if res == nil {
		return
	}
	if res.SkippedConflictFiles > 0 || res.SkippedOwnedOnlyFiles > 0 {
		fmt.Fprintf(w, "  skipped_files: conflict=%d owned_only=%d\n", res.SkippedConflictFiles, res.SkippedOwnedOnlyFiles)
	}
	if len(res.SkippedSources) > 0 {
		printSkippedSources(w, res.SkippedSources)
	}
}

func printSkippedSources(w io.Writer, skipped []syncer.SkippedSourceInfo) {
	parts := make([]string, 0, len(skipped))
	for _, s := range skipped {
		parts = append(parts, fmt.Sprintf("%s:%s", s.RootID, s.Reason))
	}
	fmt.Fprintf(w, "  skipped_sources: %s\n", strings.Join(parts, ", "))
}
