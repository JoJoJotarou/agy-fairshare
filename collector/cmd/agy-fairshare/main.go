package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"syscall"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/parser"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/spool"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/syncer"
)

// Version can be overridden via -ldflags "-X main.Version=x.y.z".
var Version = model.DefaultAgentVersion

// newClientFunc constructs the Hub client (production strictly enforces https://;
// unit tests in package main may override this to attach a test TLS/loopback client).
var newClientFunc = func() *syncer.Client {
	return syncer.NewClient(Version)
}

func main() {
	os.Exit(runCLI(os.Args[1:], os.Stdout, os.Stderr))
}

func runCLI(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		printUsage(stderr)
		return 2
	}

	switch args[0] {
	case "enroll":
		return cmdEnroll(args[1:], stdout, stderr)
	case "run":
		return cmdRun(args[1:], stdout, stderr)
	case "status":
		return cmdStatus(args[1:], stdout, stderr)
	case "backfill":
		return cmdBackfill(args[1:], stdout, stderr)
	case "version", "-v", "--version":
		fmt.Fprintf(stdout, "agy-fairshare %s (%s/%s)\n", Version, config.NormalizeOS(runtime.GOOS), runtime.GOARCH)
		return 0
	case "help", "-h", "--help":
		printUsage(stdout)
		return 0
	default:
		fmt.Fprintf(stderr, "unknown subcommand %q\n\n", args[0])
		printUsage(stderr)
		return 2
	}
}

func printUsage(w io.Writer) {
	fmt.Fprintln(w, "agy-fairshare — Zero-CGO Antigravity Family Fairshare Collector & CLI")
	fmt.Fprintln(w, "")
	fmt.Fprintln(w, "Usage:")
	fmt.Fprintln(w, "  agy-fairshare enroll   --hub <url> --code <code> [--device-id <id>] [--config <path>]")
	fmt.Fprintln(w, "  agy-fairshare run      [--config <path>] [--once]")
	fmt.Fprintln(w, "  agy-fairshare status   [--config <path>] [--group <id>] [--json]")
	fmt.Fprintln(w, "  agy-fairshare backfill --since <RFC3339> [--group <id>] [--dry-run] [--config <path>]")
	fmt.Fprintln(w, "  agy-fairshare version")
}

func resolveConfigPath(flagVal string) (string, error) {
	if strings.TrimSpace(flagVal) != "" {
		return filepath.Abs(flagVal)
	}
	return config.DefaultConfigPath()
}

type csvFlag []string

func (c *csvFlag) String() string { return strings.Join(*c, ",") }

func (c *csvFlag) Set(val string) error {
	for _, part := range strings.Split(val, ",") {
		s := strings.TrimSpace(part)
		if s != "" {
			*c = append(*c, s)
		}
	}
	return nil
}

func cmdEnroll(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("enroll", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		hubURL      string
		enrollCode  string
		groupID     string
		deviceID    string
		configFlag  string
		emails      csvFlag
		t3Instances csvFlag
	)
	fs.StringVar(&hubURL, "hub", "", "Hub base URL (https://...)")
	fs.StringVar(&enrollCode, "code", "", "Single-use enroll code issued by group admin")
	fs.StringVar(&groupID, "group", "", "Optional explicit group_id")
	fs.StringVar(&deviceID, "device-id", "", "Unique device_id (defaults to sanitized hostname)")
	fs.Var(&emails, "email", "Local family email allowlist (comma-separated or repeated; never uploaded)")
	fs.Var(&t3Instances, "t3-instance", "Local T3 Code provider instance ID allowlist (comma-separated or repeated)")
	fs.StringVar(&configFlag, "config", "", "Path to device-config.json")

	if err := fs.Parse(args); err != nil {
		return 2
	}
	if strings.TrimSpace(hubURL) == "" || strings.TrimSpace(enrollCode) == "" {
		fmt.Fprintln(stderr, "error: --hub and --code are required")
		return 2
	}

	client := newClientFunc()
	if _, err := syncer.ValidateHubURL(hubURL, client.AllowInsecureLoopback); err != nil {
		fmt.Fprintf(stderr, "error: invalid --hub URL: %v\n", err)
		return 2
	}

	if strings.TrimSpace(deviceID) == "" {
		deviceID = defaultDeviceID()
	}

	cfgPath, err := resolveConfigPath(configFlag)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}

	configDir := filepath.Dir(cfgPath)
	// P0-3: Acquire cross-process exclusive lock before loading or mutating shared data dir.
	lock, err := fsutil.TryAcquireLock(fsutil.DataDirLockPath(configDir))
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	defer func() { _ = lock.Release() }()

	homeDir, err := os.UserHomeDir()
	if err != nil {
		homeDir = configDir
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	cleanHubURL := strings.TrimRight(strings.TrimSpace(hubURL), "/")
	resp, err := client.Enroll(ctx, cleanHubURL, model.EnrollRequest{
		GroupID:      strings.TrimSpace(groupID),
		EnrollCode:   strings.TrimSpace(enrollCode),
		DeviceID:     strings.TrimSpace(deviceID),
		OS:           config.NormalizeOS(runtime.GOOS),
		AgentVersion: Version,
	})
	if err != nil {
		fmt.Fprintf(stderr, "enroll failed: %v\n", err)
		return 1
	}

	// Load existing config or initialize cross-platform defaults.
	cfg, err := config.LoadConfig(cfgPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			def := config.DefaultConfig(homeDir, runtime.GOOS)
			cfg = &def
		} else {
			fmt.Fprintf(stderr, "load existing config failed: %v\n", err)
			return 1
		}
	}

	// Automatically include member's Google email returned by Hub (no manual --email needed!)
	if strings.TrimSpace(resp.GoogleEmail) != "" {
		emails = append(emails, strings.TrimSpace(resp.GoogleEmail))
	}

	// Reject binding the same Google account email to two different family groups / Hubs.
	for _, em := range emails {
		if conflict := cfg.FindEmailConflict(cleanHubURL, resp.GroupID, em); conflict != nil {
			fmt.Fprintf(
				stderr,
				"error: Google email %q is already bound to group %q (%s); a single Google account can only belong to one family group\n",
				strings.ToLower(strings.TrimSpace(em)),
				conflict.GroupID,
				conflict.HubURL,
			)
			return 1
		}
	}

	storageKey := config.BindingKey(cleanHubURL, resp.GroupID)

	// P1-14: Quarantine old spool if re-enrollment changes hub_url or user_id for this binding.
	var prevHubURL, prevUserID string
	if existing := cfg.FindGroupByHub(cleanHubURL, resp.GroupID); existing != nil {
		prevHubURL = existing.HubURL
		prevUserID = existing.UserID
	}
	sp, err := spool.NewSpool(configDir)
	if err != nil {
		fmt.Fprintf(stderr, "init spool failed: %v\n", err)
		return 1
	}
	if qPath, err := sp.QuarantineIfEnrollmentChanged(storageKey, prevHubURL, prevUserID, cleanHubURL, resp.UserID); err != nil {
		fmt.Fprintf(stderr, "quarantine old spool failed: %v\n", err)
		return 1
	} else if qPath != "" {
		fmt.Fprintf(stdout, "Quarantined previous spool for group %q to %s\n", resp.GroupID, qPath)
	}

	binding := config.GroupBinding{
		GroupID:        resp.GroupID,
		HubURL:         cleanHubURL,
		UserID:         resp.UserID,
		DeviceID:       resp.DeviceID,
		EnrolledAt:     resp.EnrolledAt,
		StateCachePath: config.DefaultStateCachePathForBinding(configDir, cleanHubURL, resp.GroupID),
		AccountFilter:  config.DefaultAccountFilter(homeDir, runtime.GOOS, emails, t3Instances),
	}
	cfg.UpsertGroup(binding)

	if err := config.SaveConfig(cfgPath, cfg); err != nil {
		fmt.Fprintf(stderr, "save config failed: %v\n", err)
		return 1
	}

	tokensPath := config.TokensPathForConfig(cfgPath)
	tokens, err := config.LoadTokens(tokensPath)
	if err != nil {
		fmt.Fprintf(stderr, "load tokens failed: %v\n", err)
		return 1
	}
	tokens.SetForBinding(cleanHubURL, resp.GroupID, resp.DeviceToken)
	if err := config.SaveTokens(tokensPath, tokens); err != nil {
		fmt.Fprintf(stderr, "save tokens failed: %v\n", err)
		return 1
	}

	// P1-17: Clear any prior persistent 401 revocation entry now that a new token is saved.
	if revStore, err := spool.NewRevocationStore(configDir); err == nil {
		_ = revStore.Clear(storageKey)
		_ = revStore.Clear(resp.GroupID)
	}

	groupLabel := resp.GroupID
	if strings.TrimSpace(resp.GroupName) != "" {
		groupLabel = fmt.Sprintf("%s (%s)", resp.GroupName, resp.GroupID)
	}
	fmt.Fprintf(stdout, "Enrolled device %q for user %q in group %s\n", resp.DeviceID, resp.UserID, groupLabel)
	if len(binding.AccountFilter.FamilyEmails) > 0 {
		fmt.Fprintf(stdout, "Matched Google email(s): %s\n", strings.Join(binding.AccountFilter.FamilyEmails, ", "))
	}
	fmt.Fprintf(stdout, "Config: %s\n", cfgPath)
	fmt.Fprintf(stdout, "State cache: %s\n", binding.StateCachePath)
	warnUnmatchedBindings(cfg, stderr)
	return 0
}

func cmdRun(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("run", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		configFlag string
		once       bool
	)
	fs.StringVar(&configFlag, "config", "", "Path to device-config.json")
	fs.BoolVar(&once, "once", false, "Run a single scan, flush, anchor, and state poll cycle then exit")

	if err := fs.Parse(args); err != nil {
		return 2
	}

	cfgPath, err := resolveConfigPath(configFlag)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}

	dataDir := filepath.Dir(cfgPath)
	// P0-3: Acquire cross-process exclusive lock before loading or mutating shared data dir.
	lock, err := fsutil.TryAcquireLock(fsutil.DataDirLockPath(dataDir))
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	defer func() { _ = lock.Release() }()

	cfg, err := config.LoadConfig(cfgPath)
	if err != nil {
		fmt.Fprintf(stderr, "load config failed: %v\n", err)
		return 1
	}
	if len(cfg.Groups) == 0 {
		fmt.Fprintln(stderr, "no enrolled groups found; run `agy-fairshare enroll` first")
		return 1
	}
	tokens, err := config.LoadTokens(config.TokensPathForConfig(cfgPath))
	if err != nil {
		fmt.Fprintf(stderr, "load tokens failed: %v\n", err)
		return 1
	}

	logger := log.New(stderr, "[agy-fairshare] ", log.LstdFlags)
	daemon, err := syncer.NewDaemon(cfg, tokens, dataDir,
		syncer.WithClient(newClientFunc()),
		syncer.WithLogger(logger),
		syncer.WithConfigPath(cfgPath),
	)
	if err != nil {
		fmt.Fprintf(stderr, "init daemon failed: %v\n", err)
		return 1
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if once {
		if err := daemon.RunOnce(ctx); err != nil {
			fmt.Fprintf(stderr, "run --once failed: %v\n", err)
			return 1
		}
		fmt.Fprintln(stdout, "Sync pass completed.")
		warnUnmatchedBindings(cfg, stderr)
		return 0
	}

	logger.Printf("starting collector daemon for %d group(s)", len(cfg.Groups))
	if err := daemon.Run(ctx); err != nil && !errors.Is(err, context.Canceled) {
		fmt.Fprintf(stderr, "daemon stopped: %v\n", err)
		return 1
	}
	return 0
}

func cmdStatus(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("status", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		configFlag string
		groupID    string
		jsonOut    bool
	)
	fs.StringVar(&configFlag, "config", "", "Path to device-config.json")
	fs.StringVar(&groupID, "group", "", "Filter to a specific group_id")
	fs.BoolVar(&jsonOut, "json", false, "Output raw JSON state cache (fast path for hooks)")

	if err := fs.Parse(args); err != nil {
		return 2
	}

	// Ultra-fast direct path when AGY_FAIRSHARE_STATE is set and no --group filter is requested.
	if envPath := strings.TrimSpace(os.Getenv("AGY_FAIRSHARE_STATE")); envPath != "" && groupID == "" && configFlag == "" {
		raw, err := os.ReadFile(envPath)
		if err != nil {
			fmt.Fprintf(stderr, "read state cache %q failed: %v\n", envPath, err)
			return 1
		}
		return renderStatusPayload([][]byte{raw}, jsonOut, stdout, stderr)
	}

	cfgPath, err := resolveConfigPath(configFlag)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	cfg, err := config.LoadConfig(cfgPath)
	if err != nil {
		fmt.Fprintf(stderr, "load config failed: %v\n", err)
		return 1
	}

	var targets []config.GroupBinding
	if groupID != "" {
		g := cfg.FindGroup(groupID)
		if g == nil {
			fmt.Fprintf(stderr, "group %q not found in config\n", groupID)
			return 1
		}
		targets = []config.GroupBinding{*g}
	} else {
		targets = cfg.Groups
	}

	if len(targets) == 0 {
		fmt.Fprintln(stderr, "no enrolled groups configured")
		return 1
	}

	raws := make([][]byte, 0, len(targets))
	for _, g := range targets {
		raw, err := os.ReadFile(g.StateCachePath)
		if err != nil {
			fmt.Fprintf(stderr, "group %q: state cache unavailable (%v)\n", g.GroupID, err)
			continue
		}
		raws = append(raws, raw)
	}
	if len(raws) == 0 {
		return 1
	}

	return renderStatusPayload(raws, jsonOut, stdout, stderr)
}

func renderStatusPayload(raws [][]byte, jsonOut bool, stdout, stderr io.Writer) int {
	if jsonOut {
		if len(raws) == 1 {
			trimmed := strings.TrimSpace(string(raws[0]))
			fmt.Fprintln(stdout, trimmed)
			return 0
		}
		items := make([]json.RawMessage, 0, len(raws))
		for _, r := range raws {
			items = append(items, json.RawMessage(strings.TrimSpace(string(r))))
		}
		enc := json.NewEncoder(stdout)
		enc.SetIndent("", "  ")
		if err := enc.Encode(items); err != nil {
			fmt.Fprintf(stderr, "encode json: %v\n", err)
			return 1
		}
		return 0
	}

	for i, raw := range raws {
		var st model.LocalStateCache
		if err := json.Unmarshal(raw, &st); err != nil {
			fmt.Fprintf(stderr, "parse state cache: %v\n", err)
			return 1
		}
		if i > 0 {
			fmt.Fprintln(stdout, "")
		}
		fmt.Fprintf(stdout, "Group: %s (%s) | User: %s | Status: %s\n", st.GroupName, st.GroupID, st.UserID, st.Status)
		if st.AdvisoryMarkdown != "" {
			fmt.Fprintf(stdout, "Advisory: %s\n", st.AdvisoryMarkdown)
		}
		printWindowLine(stdout, "Gemini 5h", st.Pools.Gemini.W5h)
		printWindowLine(stdout, "Gemini 7d", st.Pools.Gemini.W7d)
		printWindowLine(stdout, "3P     5h", st.Pools.ThirdP.W5h)
		printWindowLine(stdout, "3P     7d", st.Pools.ThirdP.W7d)
		fmt.Fprintf(stdout, "Synced: %s (v%d)\n", st.SyncedAt, st.StateVersion)
	}
	return 0
}

func printWindowLine(w io.Writer, label string, win model.WindowSnapshot) {
	prog := "n/a"
	if win.UserShareProgressPct != nil {
		prog = fmt.Sprintf("%.1f%%", *win.UserShareProgressPct)
	}
	offRem := "n/a"
	if win.OfficialRemainingPct != nil {
		offRem = fmt.Sprintf("%.1f%%", *win.OfficialRemainingPct)
	}
	reset := "idle"
	if win.ResetAt != nil {
		reset = *win.ResetAt
	}
	fmt.Fprintf(w, "  %s: %-11s share=%-6s rem=$%-6.2f pool_rem=%-6s reset=%s\n",
		label, win.Status, prog, win.UserRemainingQuotaUSD, offRem, reset)
}

func cmdBackfill(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("backfill", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		sinceStr       string
		groupID        string
		dryRun         bool
		includeUnowned bool
		configFlag     string
	)
	fs.StringVar(&sinceStr, "since", "", "Start timestamp in RFC3339 (e.g. 2026-12-07T10:00:00+08:00 or 2026-12-07T02:00:00Z)")
	fs.StringVar(&groupID, "group", "", "Optional target group_id")
	fs.BoolVar(&dryRun, "dry-run", false, "Preview matched events locally without uploading")
	fs.BoolVar(&includeUnowned, "include-unowned", false, "Also backfill pre-enrollment unowned App/IDE/CLI transcripts for the currently logged-in verified account")
	fs.StringVar(&configFlag, "config", "", "Path to device-config.json")

	if err := fs.Parse(args); err != nil {
		return 2
	}
	if strings.TrimSpace(sinceStr) == "" {
		fmt.Fprintln(stderr, "error: --since <RFC3339> is required")
		return 2
	}
	since, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(sinceStr))
	if err != nil {
		fmt.Fprintf(stderr, "invalid --since timestamp %q (expected RFC3339): %v\n", sinceStr, err)
		return 2
	}

	cfgPath, err := resolveConfigPath(configFlag)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}

	dataDir := filepath.Dir(cfgPath)
	// P0-3: Acquire cross-process exclusive lock before loading or mutating shared data dir.
	lock, err := fsutil.TryAcquireLock(fsutil.DataDirLockPath(dataDir))
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	defer func() { _ = lock.Release() }()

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

	daemon, err := syncer.NewDaemon(cfg, tokens, dataDir,
		syncer.WithClient(newClientFunc()),
		syncer.WithLogger(log.New(stderr, "[agy-fairshare] ", log.LstdFlags)),
	)
	if err != nil {
		fmt.Fprintf(stderr, "init daemon failed: %v\n", err)
		return 1
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()

	res, err := daemon.Backfill(ctx, syncer.BackfillOptions{
		Since:          since.UTC(),
		GroupID:        strings.TrimSpace(groupID),
		DryRun:         dryRun,
		IncludeUnowned: includeUnowned,
	})
	if err != nil {
		fmt.Fprintf(stderr, "backfill failed: %v\n", err)
		return 1
	}

	if dryRun {
		fmt.Fprintf(stdout, "[DRY RUN] Backfill since %s (no data uploaded)\n", res.Since.Format("2006-01-02T15:04:05Z"))
	} else {
		fmt.Fprintf(stdout, "Backfill complete since %s\n", res.Since.Format("2006-01-02T15:04:05Z"))
	}

	if len(res.Groups) == 0 {
		fmt.Fprintln(stdout, "  No matching events found.")
		return 0
	}

	gids := make([]string, 0, len(res.Groups))
	for gid := range res.Groups {
		gids = append(gids, gid)
	}
	sort.Strings(gids)

	for _, gid := range gids {
		g := res.Groups[gid]
		if dryRun {
			fmt.Fprintf(stdout, "  group=%s matched=%d\n", gid, g.MatchedEvents)
		} else if g.Revoked {
			fmt.Fprintf(stdout, "  group=%s matched=%d REVOKED (HTTP 401)\n", gid, g.MatchedEvents)
		} else {
			fmt.Fprintf(stdout, "  group=%s matched=%d uploaded=%d accepted=%d duplicate=%d rejected=%d batches=%d\n",
				gid, g.MatchedEvents, g.UploadedEvents, g.AcceptedCount, g.DuplicateCount, g.RejectedCount, g.BatchesSent)
		}
	}
	return 0
}

var deviceIDSanitizer = regexp.MustCompile(`[^a-z0-9_-]+`)

func defaultDeviceID() string {
	host, err := os.Hostname()
	if err != nil || strings.TrimSpace(host) == "" {
		return "device-1"
	}
	clean := strings.ToLower(strings.TrimSpace(host))
	clean = strings.Split(clean, ".")[0]
	clean = deviceIDSanitizer.ReplaceAllString(clean, "-")
	clean = strings.Trim(clean, "-_")
	if clean == "" {
		return "device-1"
	}
	if len(clean) > 64 {
		clean = clean[:64]
	}
	return clean
}

func detectLocalAccountEmails(cfg *config.DeviceConfig) []string {
	if cfg == nil {
		return nil
	}
	seen := make(map[string]struct{})
	add := func(em string) {
		norm := strings.ToLower(strings.TrimSpace(em))
		if norm != "" && strings.Contains(norm, "@") {
			seen[norm] = struct{}{}
		}
	}

	if cfg.T3AutoDiscovery.Enabled && cfg.T3AutoDiscovery.UserdataDir != "" {
		if instances, err := parser.DiscoverT3Instances(
			cfg.T3AutoDiscovery.UserdataDir,
			cfg.T3AutoDiscovery.CachesDir,
			cfg.T3AutoDiscovery.SkipProxyAndAPIKeyInstances,
		); err == nil {
			for _, inst := range instances {
				add(inst.AccountEmail)
				if inst.OAuthTokenPath != "" {
					if h, err := parser.ReadOAuthTokenHint(inst.OAuthTokenPath); err == nil {
						add(h.Email)
					}
				}
			}
		}
	}

	for _, g := range cfg.Groups {
		af := g.AccountFilter
		if af.AppStoragePath != nil && *af.AppStoragePath != "" {
			if h, err := parser.ReadAppStorageHint(*af.AppStoragePath); err == nil {
				add(h.Email)
			}
		}
		if af.IDEVSCDBPath != nil && *af.IDEVSCDBPath != "" {
			if h, err := parser.ReadIDEVSCDBHint(*af.IDEVSCDBPath); err == nil {
				add(h.Email)
			}
		}
		for _, tokPath := range af.CLIOAuthTokenPaths {
			if h, err := parser.ReadOAuthTokenHint(tokPath); err == nil {
				add(h.Email)
			}
		}
	}

	out := make([]string, 0, len(seen))
	for em := range seen {
		out = append(out, em)
	}
	sort.Strings(out)
	return out
}

func warnUnmatchedBindings(cfg *config.DeviceConfig, stderr io.Writer) {
	if cfg == nil || stderr == nil {
		return
	}
	detected := detectLocalAccountEmails(cfg)
	if len(detected) == 0 {
		return
	}
	detectedSet := make(map[string]struct{}, len(detected))
	for _, em := range detected {
		detectedSet[em] = struct{}{}
	}
	for _, g := range cfg.Groups {
		if !g.AccountFilter.Enabled || len(g.AccountFilter.FamilyEmails) == 0 {
			continue
		}
		matched := false
		for _, want := range g.AccountFilter.FamilyEmails {
			if _, ok := detectedSet[strings.ToLower(strings.TrimSpace(want))]; ok {
				matched = true
				break
			}
		}
		if !matched {
			fmt.Fprintf(
				stderr,
				"warning: bound Google email %v does not match locally logged-in account(s) %v; update the member's email in Web UI (next sync auto-updates) or log in with the matching account\n",
				g.AccountFilter.FamilyEmails,
				detected,
			)
		}
	}
}
