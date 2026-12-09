package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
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
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/lifecycle"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/parser"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/router"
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

// isInteractiveStdinFunc detects whether stdin is an interactive TTY (overridable in unit tests).
var isInteractiveStdinFunc = isTerminalStdin

// newServiceDepsFunc builds ServiceDeps for the given config path (overridable in unit tests).
var newServiceDepsFunc = defaultServiceDeps

func isTerminalStdin(r io.Reader) bool {
	f, ok := r.(*os.File)
	if !ok {
		return false
	}
	st, err := f.Stat()
	if err != nil {
		return false
	}
	return st.Mode()&os.ModeCharDevice != 0
}

func defaultServiceDeps(cfgPath string) lifecycle.ServiceDeps {
	homeDir, err := os.UserHomeDir()
	if err != nil {
		homeDir = filepath.Dir(cfgPath)
	}
	exePath, _ := os.Executable()
	return lifecycle.ServiceDeps{
		GOOS:       runtime.GOOS,
		HomeDir:    homeDir,
		DataDir:    filepath.Dir(cfgPath),
		ConfigPath: cfgPath,
		BinaryPath: exePath,
	}
}

func main() {
	os.Exit(runCLIWithStdin(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}

func runCLI(args []string, stdout, stderr io.Writer) int {
	return runCLIWithStdin(args, strings.NewReader(""), stdout, stderr)
}

func runCLIWithStdin(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		printUsage(stderr)
		return 2
	}

	switch args[0] {
	case "enroll":
		return cmdEnroll(args[1:], stdin, stdout, stderr)
	case "run":
		return cmdRun(args[1:], stdout, stderr)
	case "status":
		return cmdStatus(args[1:], stdout, stderr)
	case "backfill":
		return cmdBackfill(args[1:], stdout, stderr)
	case "hook":
		return cmdHook(args[1:], stdin, stdout, stderr)
	case "install-plugin":
		return cmdInstallPlugin(args[1:], stdout, stderr)
	case "uninstall-plugin":
		return cmdUninstallPlugin(args[1:], stdout, stderr)
	case "service":
		return cmdService(args[1:], stdout, stderr)
	case "doctor":
		return cmdDoctor(args[1:], stdout, stderr)
	case "trust":
		return cmdTrust(args[1:], stdout, stderr)
	case "uninstall":
		return cmdUninstall(args[1:], stdin, stdout, stderr)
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
	fmt.Fprintln(w, "  agy-fairshare enroll           --hub <url> --code <code> [--device-id <id>] [--non-interactive] [--trust-cli] [--install-plugin] [--install-service] [--config <path>]")
	fmt.Fprintln(w, "  agy-fairshare install-plugin   [--plugin-dir <dir>] [--config <path>]")
	fmt.Fprintln(w, "  agy-fairshare uninstall-plugin [--plugin-dir <dir>] [--config <path>]")
	fmt.Fprintln(w, "  agy-fairshare service          <install|uninstall|start|stop|restart|status|logs> [--config <path>] [-n <lines>]")
	fmt.Fprintln(w, "  agy-fairshare doctor           [--config <path>] [--verbose|-v] [--json]")
	fmt.Fprintln(w, "  agy-fairshare trust            [--group <id>] [--t3 <instance-id>] [--cli] [--untrust] [--config <path>]")
	fmt.Fprintln(w, "  agy-fairshare run              [--config <path>] [--once]")
	fmt.Fprintln(w, "  agy-fairshare status           [--config <path>] [--group <id>] [--json]")
	fmt.Fprintln(w, "  agy-fairshare backfill         --since <RFC3339> [--until <RFC3339>] [--source <s1,s2>] [--group <id>] [--owned-only] [--dry-run] [--config <path>]")
	fmt.Fprintln(w, "  agy-fairshare backfill         --list [--group <id>] [--config <path>]")
	fmt.Fprintln(w, "  agy-fairshare backfill         --rollback <backfill_id> [--group <id>] [--config <path>]")
	fmt.Fprintln(w, "  agy-fairshare hook             pre-invocation [--config <path>]")
	fmt.Fprintln(w, "  agy-fairshare uninstall        [--purge] [--yes] [--config <path>]")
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

func cmdEnroll(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("enroll", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		hubURL         string
		enrollCode     string
		groupID        string
		deviceID       string
		configFlag     string
		emails         csvFlag
		t3Instances    csvFlag
		nonInteractive bool
		trustCLI       bool
		installPlugin  bool
		installService bool
	)
	fs.StringVar(&hubURL, "hub", "", "Hub base URL (https://...)")
	fs.StringVar(&enrollCode, "code", "", "Single-use enroll code issued by group admin")
	fs.StringVar(&groupID, "group", "", "Optional explicit group_id")
	fs.StringVar(&deviceID, "device-id", "", "Unique device_id (defaults to sanitized hostname)")
	fs.Var(&emails, "email", "Local family email allowlist (comma-separated or repeated; never uploaded)")
	fs.Var(&t3Instances, "t3-instance", "Local T3 Code provider instance ID allowlist (comma-separated or repeated)")
	fs.StringVar(&configFlag, "config", "", "Path to device-config.json")
	fs.BoolVar(&nonInteractive, "non-interactive", false, "Skip interactive TTY prompts for T3/CLI single-account trust")
	fs.BoolVar(&trustCLI, "trust-cli", false, "Trust antigravity-cli in single-account mode for this group")
	fs.BoolVar(&installPlugin, "install-plugin", false, "Install native Antigravity PreInvocation plugin after enrollment")
	fs.BoolVar(&installService, "install-service", false, "Install and start background collector service after enrollment")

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
	lockReleased := false
	releaseLock := func() {
		if !lockReleased {
			_ = lock.Release()
			lockReleased = true
		}
	}
	defer releaseLock()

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

	// Check single-account trust conflicts against other existing groups.
	if trustCLI {
		if conflict := findTrustedClientConflict(cfg, cleanHubURL, resp.GroupID, "antigravity-cli"); conflict != nil {
			fmt.Fprintf(stderr, "error: antigravity-cli is already trusted by group %q (%s)\n", conflict.GroupID, conflict.HubURL)
			return 1
		}
	}
	for _, instID := range t3Instances {
		if conflict := findT3InstanceConflict(cfg, cleanHubURL, resp.GroupID, instID); conflict != nil {
			fmt.Fprintf(stderr, "error: T3 instance %q is already trusted by group %q (%s)\n", instID, conflict.GroupID, conflict.HubURL)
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

	accountFilter := config.DefaultAccountFilter(homeDir, runtime.GOOS, emails, t3Instances)
	if trustCLI {
		accountFilter.TrustedClients = appendUniqueString(accountFilter.TrustedClients, "antigravity-cli", true)
	}

	// Interactive TTY onboarding for T3 Code / Antigravity CLI single-account mode.
	if !nonInteractive && isInteractiveStdinFunc(stdin) {
		promptReader := bufio.NewReader(stdin)

		if cfg.T3AutoDiscovery.Enabled && cfg.T3AutoDiscovery.UserdataDir != "" {
			if instances, discErr := parser.DiscoverT3Instances(
				cfg.T3AutoDiscovery.UserdataDir,
				cfg.T3AutoDiscovery.CachesDir,
				cfg.T3AutoDiscovery.SkipProxyAndAPIKeyInstances,
			); discErr == nil {
				for _, inst := range instances {
					if hasT3ReadableAccount(inst) {
						continue
					}
					if sliceContainsExact(accountFilter.T3Instances, inst.InstanceID) {
						continue
					}
					if findT3InstanceConflict(cfg, cleanHubURL, resp.GroupID, inst.InstanceID) != nil {
						continue
					}
					fmt.Fprintf(stdout, "Discovered T3 Code instance %s (%s) without an OAuth email file.\nDo you ONLY use this family group's account in %s? [y/N]: ",
						inst.DisplayName, inst.InstanceID, inst.DisplayName)
					if readYesNo(promptReader) {
						accountFilter.T3Instances = appendUniqueString(accountFilter.T3Instances, inst.InstanceID, false)
					}
				}
			}
		}

		cliBrainDir := filepath.Join(homeDir, ".gemini", "antigravity-cli", "brain")
		if st, statErr := os.Stat(cliBrainDir); statErr == nil && st.IsDir() {
			if !hasCLIReadableAccount(accountFilter.CLIOAuthTokenPaths) &&
				!sliceContainsFold(accountFilter.TrustedClients, "antigravity-cli") &&
				findTrustedClientConflict(cfg, cleanHubURL, resp.GroupID, "antigravity-cli") == nil {
				fmt.Fprint(stdout, "Detected Antigravity CLI (~/.gemini/antigravity-cli/brain) without an OAuth email file.\nDo you ONLY use this family group's account in Antigravity CLI? [y/N]: ")
				if readYesNo(promptReader) {
					accountFilter.TrustedClients = appendUniqueString(accountFilter.TrustedClients, "antigravity-cli", true)
				}
			}
		}
	}

	binding := config.GroupBinding{
		GroupID:        resp.GroupID,
		HubURL:         cleanHubURL,
		UserID:         resp.UserID,
		DeviceID:       resp.DeviceID,
		EnrolledAt:     resp.EnrolledAt,
		StateCachePath: config.DefaultStateCachePathForBinding(configDir, cleanHubURL, resp.GroupID),
		AccountFilter:  accountFilter,
	}
	cfg.UpsertGroup(binding)

	if installPlugin {
		exePath, _ := os.Executable()
		if _, pErr := lifecycle.InstallPlugin(lifecycle.PluginOptions{
			PluginDir:  lifecycle.DefaultPluginDir(homeDir),
			BinaryPath: exePath,
			Version:    Version,
			GOOS:       runtime.GOOS,
		}); pErr != nil {
			fmt.Fprintf(stderr, "install plugin failed: %v\n", pErr)
			return 1
		}
		cfg.PluginHooksInstalled = true
	}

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

	// Release exclusive data dir lock BEFORE starting the background service so it won't contend.
	releaseLock()

	var serviceRes *lifecycle.ServiceInstallResult
	if installService {
		mgr := lifecycle.NewServiceManager(newServiceDepsFunc(cfgPath))
		res, sErr := mgr.Install(ctx)
		if sErr != nil {
			fmt.Fprintf(stderr, "install service failed: %v\n", sErr)
			return 1
		}
		serviceRes = &res
	}

	groupLabel := resp.GroupID
	if strings.TrimSpace(resp.GroupName) != "" {
		groupLabel = fmt.Sprintf("%s (%s)", resp.GroupName, resp.GroupID)
	}
	fmt.Fprintf(stdout, "Enrolled device %q for user %q in group %s\n", resp.DeviceID, resp.UserID, groupLabel)
	if len(binding.AccountFilter.FamilyEmails) > 0 {
		fmt.Fprintf(stdout, "Matched Google email(s): %s\n", strings.Join(binding.AccountFilter.FamilyEmails, ", "))
	}
	if len(binding.AccountFilter.T3Instances) > 0 {
		fmt.Fprintf(stdout, "Trusted T3 instance(s): %s\n", strings.Join(binding.AccountFilter.T3Instances, ", "))
	}
	if len(binding.AccountFilter.TrustedClients) > 0 {
		fmt.Fprintf(stdout, "Trusted client(s): %s\n", strings.Join(binding.AccountFilter.TrustedClients, ", "))
	}
	fmt.Fprintf(stdout, "Config: %s\n", cfgPath)
	fmt.Fprintf(stdout, "State cache: %s\n", binding.StateCachePath)
	if installPlugin {
		fmt.Fprintf(stdout, "Plugin installed: %s\n", lifecycle.DefaultPluginDir(homeDir))
	}
	if serviceRes != nil {
		fmt.Fprintf(stdout, "Service installed (%s): %s\n", serviceRes.ServiceName, serviceRes.UnitPath)
		if serviceRes.LingerHint != "" {
			fmt.Fprintf(stdout, "Note: %s\n", serviceRes.LingerHint)
		}
	}
	warnUnmatchedBindings(cfg, stderr)

	fmt.Fprintln(stdout, "\nNext steps:")
	if !installPlugin {
		fmt.Fprintln(stdout, "  1. agy-fairshare install-plugin    # Install PreInvocation hook for multi-account attribution & quota warnings")
	}
	if !installService {
		fmt.Fprintln(stdout, "  2. agy-fairshare service install   # Start background collector daemon")
	}
	fmt.Fprintln(stdout, "  3. agy-fairshare doctor            # Verify local setup, accounts, and Hub connectivity")
	fmt.Fprintln(stdout, "  4. agy-fairshare backfill --since <RFC3339> --dry-run  # (Optional) Preview historical usage backfill")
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

	// Read-only path: device-config.json and state-cache-*.json are updated atomically
	// via temp-file rename, so status MUST NOT acquire the exclusive daemon write lock.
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
			if h, err := parser.ReadOAuthTokenHint(tokPath); err == nil && h.Email != "" {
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

type preInvocationHookInput struct {
	ConversationID  string `json:"conversationId"`
	TranscriptPath  string `json:"transcriptPath"`
	InitialNumSteps int    `json:"initialNumSteps"`
	HookEventName   string `json:"hookEventName"`
}

type hookInjectOutput struct {
	InjectSteps []hookInjectStep `json:"injectSteps"`
}

// NOTE: Use `errorMessage` (without `terminationBehavior: "terminate"`) rather than
// `systemMessage.metadata.user_markdown` or bare `systemMessage`:
//   - `metadata.user_markdown` triggers an upstream panic in Antigravity 2.38.0
//     (`utils.ScrubInternalFields`: "type mismatch: cannot convert string to message").
//   - Bare `systemMessage` is collapsed behind an opaque "Hook Json PreInvocation >" row.
//   - `errorMessage` (non-terminating) renders expanded directly to the user with 0 model tokens
//     and allows the turn to proceed normally. It is skipped for antigravity-cli so non-interactive
//     `agy -p` runs never receive a non-zero exit code.
type hookInjectStep struct {
	ErrorMessage *hookErrorMessage `json:"errorMessage,omitempty"`
}

type hookErrorMessage struct {
	UserMessage string `json:"userMessage"`
}

func writeEmptyHookResponse(stdout io.Writer) int {
	_, _ = fmt.Fprintln(stdout, "{}")
	return 0
}

func cmdHook(args []string, stdin io.Reader, stdout, _ io.Writer) int {
	if len(args) == 0 || args[0] != "pre-invocation" {
		return writeEmptyHookResponse(stdout)
	}
	return cmdHookPreInvocation(args[1:], stdin, stdout)
}

func cmdHookPreInvocation(args []string, stdin io.Reader, stdout io.Writer) int {
	fs := flag.NewFlagSet("hook pre-invocation", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var configFlag string
	fs.StringVar(&configFlag, "config", "", "Path to device-config.json")
	if err := fs.Parse(args); err != nil {
		return writeEmptyHookResponse(stdout)
	}

	var input preInvocationHookInput
	hasInput := false
	if stdin != nil {
		rawStdin, err := io.ReadAll(io.LimitReader(stdin, 1<<20))
		if err != nil {
			return writeEmptyHookResponse(stdout)
		}
		trimmedStdin := bytes.TrimSpace(rawStdin)
		if len(trimmedStdin) > 0 {
			if err := json.Unmarshal(trimmedStdin, &input); err != nil {
				return writeEmptyHookResponse(stdout)
			}
			hasInput = true
		}
	}

	statePath := ""
	dataDir := ""
	hookClientApp := ""
	if hasInput {
		if cfgPath, err := resolveConfigPath(configFlag); err == nil {
			dataDir = filepath.Dir(cfgPath)
			if cfg, err := config.LoadConfig(cfgPath); err == nil {
				clientApp, hint, t3InstID, isT3, transientErr := resolveHookIdentity(cfg, input.TranscriptPath)
				hookClientApp = clientApp

				// Never record empty-account markers (prevents poisoning conversations on unreadable/logged-out state).
				if !isT3 && strings.TrimSpace(input.TranscriptPath) != "" && !transientErr && (hint.Email != "" || hint.IsGcpTos) {
					offset := int64(0)
					if st, err := os.Stat(input.TranscriptPath); err == nil && !st.IsDir() {
						offset = st.Size()
					}
					if turnStore, err := spool.NewTurnAccountStore(dataDir); err == nil {
						_, _ = turnStore.RecordIfChanged(spool.TurnAccountMarker{
							Path:     input.TranscriptPath,
							Offset:   offset,
							Step:     input.InitialNumSteps,
							Account:  hint.Email,
							IsGcpTos: hint.IsGcpTos,
							TS:       time.Now().UTC().Format("2006-01-02T15:04:05Z"),
						})
					}
				}

				if clientApp != "" {
					if target, _ := router.New(cfg.Groups).RouteVerified(clientApp, hint.Email, t3InstID, hint.IsGcpTos); target != nil {
						statePath = strings.TrimSpace(target.StateCachePath)
					}
				}
			}
		}
	}
	if statePath == "" {
		statePath = strings.TrimSpace(os.Getenv("AGY_FAIRSHARE_STATE"))
	}
	if statePath == "" {
		return writeEmptyHookResponse(stdout)
	}

	rawState, err := os.ReadFile(statePath)
	if err != nil {
		return writeEmptyHookResponse(stdout)
	}
	var st model.LocalStateCache
	if err := json.Unmarshal(rawState, &st); err != nil {
		return writeEmptyHookResponse(stdout)
	}

	// Skip injecting errorMessage for Antigravity CLI so non-interactive `agy -p`
	// never exits with a non-zero status code; CLI users can use `/statusline`.
	if hookClientApp == "antigravity-cli" {
		return writeEmptyHookResponse(stdout)
	}

	groupKey := strings.TrimSpace(st.GroupID)
	if groupKey == "" {
		groupKey = statePath
	}

	switch st.Status {
	case "WARN_80", "WARN_95":
		if st.AdvisoryMarkdown == "" {
			return writeEmptyHookResponse(stdout)
		}
		// Deduplicate WARN_80 / WARN_95: show once per tier per window reset cycle.
		if dataDir != "" && !claimHookWarnOnce(dataDir, groupKey, st) {
			return writeEmptyHookResponse(stdout)
		}
		return writeHookAdvisory(stdout, formatHookAdvisoryMessage(st))

	case "OVER_100", "OVER_REPEAT":
		if st.AdvisoryMarkdown == "" {
			return writeEmptyHookResponse(stdout)
		}
		// OVER_100 / OVER_REPEAT: show on every turn so over-quota spend stays visible.
		return writeHookAdvisory(stdout, formatHookAdvisoryMessage(st))

	default:
		// Clear seen marker once back to OK so a future WARN_80 in a new cycle fires cleanly.
		if dataDir != "" {
			clearHookWarnSeen(dataDir, groupKey)
		}
	}
	return writeEmptyHookResponse(stdout)
}

type hookAdvisorySeenEntry struct {
	Status   string `json:"status"`
	CycleKey string `json:"cycle_key"`
	SeenAt   string `json:"seen_at"`
}

func hookAdvisorySeenPath(dataDir string) string {
	return filepath.Join(dataDir, "hook-advisory-seen.json")
}

func hookAdvisoryCycleKey(st model.LocalStateCache) string {
	type winEntry struct {
		label string
		win   model.WindowSnapshot
	}
	all := []winEntry{
		{"g5h", st.Pools.Gemini.W5h},
		{"g7d", st.Pools.Gemini.W7d},
		{"3p5h", st.Pools.ThirdP.W5h},
		{"3p7d", st.Pools.ThirdP.W7d},
	}

	var matched []string
	var fallback []string
	for _, item := range all {
		reset := "none"
		if item.win.ResetAt != nil && strings.TrimSpace(*item.win.ResetAt) != "" {
			reset = strings.TrimSpace(*item.win.ResetAt)
		}
		if item.win.Status == st.Status {
			matched = append(matched, item.label+":"+reset)
		}
		if reset != "none" {
			fallback = append(fallback, item.label+":"+reset)
		}
	}
	if len(matched) > 0 {
		return strings.Join(matched, "|")
	}
	if len(fallback) > 0 {
		return "all|" + strings.Join(fallback, "|")
	}
	return "static"
}

func claimHookWarnOnce(dataDir, groupKey string, st model.LocalStateCache) bool {
	seenPath := hookAdvisorySeenPath(dataDir)
	seen := make(map[string]hookAdvisorySeenEntry)
	if raw, err := os.ReadFile(seenPath); err == nil {
		_ = json.Unmarshal(raw, &seen)
	}
	cycleKey := hookAdvisoryCycleKey(st)
	if prev, ok := seen[groupKey]; ok && prev.Status == st.Status && prev.CycleKey == cycleKey {
		return false
	}
	seen[groupKey] = hookAdvisorySeenEntry{
		Status:   st.Status,
		CycleKey: cycleKey,
		SeenAt:   time.Now().UTC().Format("2006-01-02T15:04:05Z"),
	}
	if raw, err := json.Marshal(seen); err == nil {
		_ = fsutil.WriteFileAtomic(seenPath, append(raw, '\n'), 0o600)
	}
	return true
}

func clearHookWarnSeen(dataDir, groupKey string) {
	seenPath := hookAdvisorySeenPath(dataDir)
	raw, err := os.ReadFile(seenPath)
	if err != nil {
		return
	}
	seen := make(map[string]hookAdvisorySeenEntry)
	if err := json.Unmarshal(raw, &seen); err != nil {
		return
	}
	if _, ok := seen[groupKey]; !ok {
		return
	}
	delete(seen, groupKey)
	if out, err := json.Marshal(seen); err == nil {
		_ = fsutil.WriteFileAtomic(seenPath, append(out, '\n'), 0o600)
	}
}

func formatHookAdvisoryMessage(st model.LocalStateCache) string {
	msg := strings.TrimSpace(st.AdvisoryMarkdown)
	if msg == "" {
		return ""
	}
	switch st.Status {
	case "WARN_80", "WARN_95":
		if strings.HasPrefix(msg, "🟠") {
			return msg
		}
		return "🟠 " + msg
	case "OVER_100", "OVER_REPEAT":
		if strings.HasPrefix(msg, "🔴") {
			return msg
		}
		return "🔴 " + msg
	default:
		return msg
	}
}

func writeHookAdvisory(stdout io.Writer, msg string) int {
	out := hookInjectOutput{
		InjectSteps: []hookInjectStep{{
			ErrorMessage: &hookErrorMessage{
				UserMessage: msg,
			},
		}},
	}
	rawOut, err := json.Marshal(out)
	if err != nil {
		return writeEmptyHookResponse(stdout)
	}
	_, _ = fmt.Fprintln(stdout, string(rawOut))
	return 0
}

func resolveHookIdentity(cfg *config.DeviceConfig, transcriptPath string) (clientApp string, hint parser.LocalAccountHint, t3InstanceID string, isT3 bool, transientErr bool) {
	trimmedPath := strings.TrimSpace(transcriptPath)
	if trimmedPath == "" || cfg == nil {
		return "", parser.LocalAccountHint{}, "", false, false
	}

	slashedLower := strings.ToLower(filepath.ToSlash(filepath.Clean(trimmedPath)))
	switch {
	case strings.Contains(slashedLower, "/.t3/userdata/"):
		h, instID := resolveT3HookIdentity(cfg, trimmedPath)
		return "t3-code", h, instID, true, false

	case strings.Contains(slashedLower, "/antigravity-cli/"):
		h, tErr := resolveCLIHookHint(cfg)
		return "antigravity-cli", h, "", false, tErr

	case strings.Contains(slashedLower, "/antigravity-ide/"):
		h, _, tErr := resolveIDEVSCDBHintFromGroups(cfg.Groups)
		return "antigravity-ide", h, "", false, tErr

	case strings.Contains(slashedLower, "/antigravity/"):
		isVSCode := os.Getenv("VSCODE_IPC_HOOK") != "" ||
			os.Getenv("VSCODE_PID") != "" ||
			strings.EqualFold(os.Getenv("TERM_PROGRAM"), "vscode")
		if isVSCode {
			// Strictly read ide_vscdb_path ONLY for IDE sessions; never borrow App credentials.
			h, _, tErr := resolveIDEVSCDBHintFromGroups(cfg.Groups)
			return "antigravity-ide", h, "", false, tErr
		}
		h, appExists, tErr := resolveAppStorageHintFromGroups(cfg.Groups)
		if !appExists && !tErr {
			h, _, tErr = resolveIDEVSCDBHintFromGroups(cfg.Groups)
		}
		return "antigravity-app", h, "", false, tErr
	}

	// Fallback: match against configured WatchRoots if non-standard path layout is used.
	cleanTx := filepath.Clean(trimmedPath)
	for _, wr := range cfg.WatchRoots {
		if !wr.Enabled || strings.TrimSpace(wr.Path) == "" {
			continue
		}
		cleanRoot := filepath.Clean(wr.Path)
		if cleanTx == cleanRoot || strings.HasPrefix(cleanTx, cleanRoot+string(filepath.Separator)) {
			switch wr.ClientApp {
			case "antigravity-cli":
				h, tErr := resolveCLIHookHint(cfg)
				return "antigravity-cli", h, "", false, tErr
			case "antigravity-ide":
				h, _, tErr := resolveIDEVSCDBHintFromGroups(cfg.Groups)
				return "antigravity-ide", h, "", false, tErr
			case "antigravity-app":
				h, appExists, tErr := resolveAppStorageHintFromGroups(cfg.Groups)
				if !appExists && !tErr {
					h, _, tErr = resolveIDEVSCDBHintFromGroups(cfg.Groups)
				}
				return "antigravity-app", h, "", false, tErr
			}
		}
	}

	return "", parser.LocalAccountHint{}, "", false, false
}

func resolveAppStorageHintFromGroups(groups []config.GroupBinding) (parser.LocalAccountHint, bool, bool) {
	fileExists := false
	transientErr := false
	for _, g := range groups {
		if g.AccountFilter.AppStoragePath == nil || *g.AccountFilter.AppStoragePath == "" {
			continue
		}
		h, err := parser.ReadAppStorageHint(*g.AccountFilter.AppStoragePath)
		if err == nil {
			fileExists = true
			if h.Email != "" || h.IsGcpTos {
				return h, true, false
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			transientErr = true
			fileExists = true
		}
	}
	return parser.LocalAccountHint{}, fileExists, transientErr
}

func resolveIDEVSCDBHintFromGroups(groups []config.GroupBinding) (parser.LocalAccountHint, bool, bool) {
	fileExists := false
	transientErr := false
	for _, g := range groups {
		if g.AccountFilter.IDEVSCDBPath == nil || *g.AccountFilter.IDEVSCDBPath == "" {
			continue
		}
		h, err := parser.ReadIDEVSCDBHint(*g.AccountFilter.IDEVSCDBPath)
		if err == nil {
			fileExists = true
			if h.Email != "" || h.IsGcpTos {
				return h, true, false
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			transientErr = true
			fileExists = true
		}
	}
	return parser.LocalAccountHint{}, fileExists, transientErr
}

func resolveCLIHookHint(cfg *config.DeviceConfig) (parser.LocalAccountHint, bool) {
	transientErr := false
	for _, g := range cfg.Groups {
		for _, p := range g.AccountFilter.CLIOAuthTokenPaths {
			h, err := parser.ReadOAuthTokenHint(p)
			if err == nil {
				if h.Email != "" || h.IsGcpTos {
					return h, false
				}
			} else if !errors.Is(err, os.ErrNotExist) {
				transientErr = true
			}
		}
	}
	return parser.LocalAccountHint{}, transientErr
}

func resolveT3HookIdentity(cfg *config.DeviceConfig, transcriptPath string) (parser.LocalAccountHint, string) {
	if cfg == nil || !cfg.T3AutoDiscovery.Enabled || cfg.T3AutoDiscovery.UserdataDir == "" {
		return parser.LocalAccountHint{}, ""
	}
	instances, err := parser.DiscoverT3Instances(
		cfg.T3AutoDiscovery.UserdataDir,
		cfg.T3AutoDiscovery.CachesDir,
		cfg.T3AutoDiscovery.SkipProxyAndAPIKeyInstances,
	)
	if err != nil {
		return parser.LocalAccountHint{}, ""
	}
	cleanTx := filepath.Clean(transcriptPath)
	for _, inst := range instances {
		cleanBrain := filepath.Clean(inst.BrainDir)
		if cleanTx == cleanBrain || strings.HasPrefix(cleanTx, cleanBrain+string(filepath.Separator)) {
			h := parser.LocalAccountHint{
				Email:    inst.AccountEmail,
				IsGcpTos: inst.IsGcpTos,
			}
			if inst.OAuthTokenPath != "" {
				if tokH, err := parser.ReadOAuthTokenHint(inst.OAuthTokenPath); err == nil {
					if tokH.Email != "" {
						h.Email = tokH.Email
					}
					if tokH.IsGcpTos {
						h.IsGcpTos = true
					}
				}
			}
			return h, inst.InstanceID
		}
	}
	return parser.LocalAccountHint{}, ""
}


func cmdInstallPlugin(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("install-plugin", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		pluginDirFlag string
		configFlag    string
	)
	fs.StringVar(&pluginDirFlag, "plugin-dir", "", "Target Antigravity plugin directory")
	fs.StringVar(&configFlag, "config", "", "Path to device-config.json")

	if err := fs.Parse(args); err != nil {
		return 2
	}

	homeDir, err := os.UserHomeDir()
	if err != nil {
		homeDir = ""
	}
	pluginDir := strings.TrimSpace(pluginDirFlag)
	if pluginDir == "" {
		if homeDir == "" {
			fmt.Fprintln(stderr, "error: cannot resolve user home directory; specify --plugin-dir")
			return 1
		}
		pluginDir = lifecycle.DefaultPluginDir(homeDir)
	}
	exePath, _ := os.Executable()

	res, err := lifecycle.InstallPlugin(lifecycle.PluginOptions{
		PluginDir:  pluginDir,
		BinaryPath: exePath,
		Version:    Version,
		GOOS:       runtime.GOOS,
	})
	if err != nil {
		fmt.Fprintf(stderr, "install-plugin failed: %v\n", err)
		return 1
	}

	if cfgPath, err := resolveConfigPath(configFlag); err == nil {
		if lock, lockErr := fsutil.TryAcquireLock(fsutil.DataDirLockPath(filepath.Dir(cfgPath))); lockErr == nil {
			defer func() { _ = lock.Release() }()
			if cfg, loadErr := config.LoadConfig(cfgPath); loadErr == nil {
				if !cfg.PluginHooksInstalled {
					cfg.PluginHooksInstalled = true
					if saveErr := config.SaveConfig(cfgPath, cfg); saveErr != nil {
						fmt.Fprintf(stderr, "warning: plugin installed, but failed to update %s: %v\n", cfgPath, saveErr)
					}
				}
			} else if !errors.Is(loadErr, os.ErrNotExist) {
				fmt.Fprintf(stderr, "warning: plugin installed, but failed to load %s: %v\n", cfgPath, loadErr)
			}
		}
	}

	fmt.Fprintf(stdout, "Installed Antigravity Fairshare plugin to %s\n", res.PluginDir)
	fmt.Fprintf(stdout, "  plugin.json: %s\n", res.PluginJSONPath)
	fmt.Fprintf(stdout, "  hooks.json:  %s\n", res.HooksJSONPath)
	fmt.Fprintf(stdout, "  hook script: %s\n", res.HookScriptPath)
	return 0
}

func cmdUninstallPlugin(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("uninstall-plugin", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		pluginDirFlag string
		configFlag    string
	)
	fs.StringVar(&pluginDirFlag, "plugin-dir", "", "Target Antigravity plugin directory")
	fs.StringVar(&configFlag, "config", "", "Path to device-config.json")

	if err := fs.Parse(args); err != nil {
		return 2
	}

	pluginDir := strings.TrimSpace(pluginDirFlag)
	if pluginDir == "" {
		homeDir, err := os.UserHomeDir()
		if err != nil {
			fmt.Fprintf(stderr, "error: resolve user home dir: %v\n", err)
			return 1
		}
		pluginDir = lifecycle.DefaultPluginDir(homeDir)
	}

	removed, err := lifecycle.UninstallPlugin(pluginDir)
	if err != nil {
		fmt.Fprintf(stderr, "uninstall-plugin failed: %v\n", err)
		return 1
	}

	if cfgPath, err := resolveConfigPath(configFlag); err == nil {
		if lock, lockErr := fsutil.TryAcquireLock(fsutil.DataDirLockPath(filepath.Dir(cfgPath))); lockErr == nil {
			defer func() { _ = lock.Release() }()
			if cfg, loadErr := config.LoadConfig(cfgPath); loadErr == nil {
				if cfg.PluginHooksInstalled {
					cfg.PluginHooksInstalled = false
					if saveErr := config.SaveConfig(cfgPath, cfg); saveErr != nil {
						fmt.Fprintf(stderr, "warning: plugin removed, but failed to update %s: %v\n", cfgPath, saveErr)
					}
				}
			}
		}
	}

	if removed {
		fmt.Fprintf(stdout, "Uninstalled Antigravity Fairshare plugin from %s\n", pluginDir)
	} else {
		fmt.Fprintf(stdout, "Plugin not installed at %s\n", pluginDir)
	}
	return 0
}

func cmdService(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprintln(stderr, "error: service subcommand required (install|uninstall|start|stop|restart|status|logs)")
		return 2
	}
	if args[0] == "help" || args[0] == "-h" || args[0] == "--help" {
		fmt.Fprintln(stdout, "Usage: agy-fairshare service <install|uninstall|start|stop|restart|status|logs> [--config <path>] [-n <lines>]")
		return 0
	}

	fs := flag.NewFlagSet("service", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		configFlag string
		lines      int
	)
	fs.StringVar(&configFlag, "config", "", "Path to device-config.json")
	fs.IntVar(&lines, "n", 100, "Number of log lines to display for `service logs`")

	action := ""
	parseArgs := args
	if !strings.HasPrefix(args[0], "-") {
		action = args[0]
		parseArgs = args[1:]
	}
	if err := fs.Parse(parseArgs); err != nil {
		return 2
	}
	if action == "" {
		if fs.NArg() == 0 {
			fmt.Fprintln(stderr, "error: service subcommand required (install|uninstall|start|stop|restart|status|logs)")
			return 2
		}
		action = fs.Arg(0)
	}

	cfgPath, err := resolveConfigPath(configFlag)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}

	mgr := lifecycle.NewServiceManager(newServiceDepsFunc(cfgPath))
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	switch action {
	case "install":
		res, err := mgr.Install(ctx)
		if err != nil {
			fmt.Fprintf(stderr, "service install failed: %v\n", err)
			return 1
		}
		fmt.Fprintf(stdout, "Installed and started %s service (%s)\n", res.ServiceName, res.OS)
		fmt.Fprintf(stdout, "  Unit: %s\n", res.UnitPath)
		fmt.Fprintf(stdout, "  Log:  %s\n", res.LogPath)
		if res.LingerHint != "" {
			fmt.Fprintf(stdout, "  Hint: %s\n", res.LingerHint)
		}
		return 0
	case "uninstall":
		if err := mgr.Uninstall(ctx); err != nil {
			fmt.Fprintf(stderr, "service uninstall failed: %v\n", err)
			return 1
		}
		fmt.Fprintf(stdout, "Uninstalled %s service\n", mgr.ServiceName())
		return 0
	case "start":
		if err := mgr.Start(ctx); err != nil {
			fmt.Fprintf(stderr, "service start failed: %v\n", err)
			return 1
		}
		fmt.Fprintf(stdout, "Started %s service\n", mgr.ServiceName())
		return 0
	case "stop":
		if err := mgr.Stop(ctx); err != nil {
			fmt.Fprintf(stderr, "service stop failed: %v\n", err)
			return 1
		}
		fmt.Fprintf(stdout, "Stopped %s service\n", mgr.ServiceName())
		return 0
	case "restart":
		if err := mgr.Restart(ctx); err != nil {
			fmt.Fprintf(stderr, "service restart failed: %v\n", err)
			return 1
		}
		fmt.Fprintf(stdout, "Restarted %s service\n", mgr.ServiceName())
		return 0
	case "status":
		st := mgr.Status(ctx)
		fmt.Fprintf(stdout, "Service:   %s (%s)\n", st.ServiceName, st.OS)
		fmt.Fprintf(stdout, "Installed: %v\n", st.Installed)
		fmt.Fprintf(stdout, "Running:   %v\n", st.Running)
		if st.PID > 0 {
			fmt.Fprintf(stdout, "PID:       %d\n", st.PID)
		}
		fmt.Fprintf(stdout, "Unit:      %s\n", st.UnitPath)
		fmt.Fprintf(stdout, "Log:       %s\n", st.LogPath)
		if st.Detail != "" {
			fmt.Fprintf(stdout, "Detail:    %s\n", st.Detail)
		}
		if st.LingerHint != "" {
			fmt.Fprintf(stdout, "Hint:      %s\n", st.LingerHint)
		}
		return 0
	case "logs":
		out, err := mgr.ReadLogs(lines)
		if err != nil {
			fmt.Fprintf(stderr, "service logs failed: %v\n", err)
			return 1
		}
		if out == "" {
			fmt.Fprintf(stdout, "No logs found at %s\n", mgr.LogPath())
			return 0
		}
		fmt.Fprint(stdout, out)
		return 0
	default:
		fmt.Fprintf(stderr, "unknown service action %q (expected install|uninstall|start|stop|restart|status|logs)\n", action)
		return 2
	}
}

func cmdDoctor(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("doctor", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		configFlag string
		jsonOut    bool
		verbose    bool
	)
	fs.StringVar(&configFlag, "config", "", "Path to device-config.json")
	fs.BoolVar(&jsonOut, "json", false, "Output diagnostic report as JSON")
	fs.BoolVar(&verbose, "verbose", false, "Show full file paths and raw diagnostic details")
	fs.BoolVar(&verbose, "v", false, "Alias for --verbose")

	if err := fs.Parse(args); err != nil {
		return 2
	}

	cfgPath, err := resolveConfigPath(configFlag)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}

	homeDir, err := os.UserHomeDir()
	if err != nil {
		homeDir = filepath.Dir(cfgPath)
	}

	var httpClient *http.Client
	if c := newClientFunc(); c != nil && c.HTTPClient != nil {
		cloned := *c.HTTPClient
		cloned.Timeout = 8 * time.Second
		httpClient = &cloned
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	report := lifecycle.RunDoctor(ctx, lifecycle.DoctorOptions{
		ConfigPath:  cfgPath,
		DataDir:     filepath.Dir(cfgPath),
		HomeDir:     homeDir,
		GOOS:        runtime.GOOS,
		PluginDir:   lifecycle.DefaultPluginDir(homeDir),
		ServiceDeps: newServiceDepsFunc(cfgPath),
		HTTPClient:  httpClient,
	})

	if jsonOut {
		enc := json.NewEncoder(stdout)
		enc.SetIndent("", "  ")
		if err := enc.Encode(report); err != nil {
			fmt.Fprintf(stderr, "encode doctor json: %v\n", err)
			return 1
		}
	} else {
		report.RenderTextVerbose(stdout, verbose)
	}

	if report.OverallStatus == "fail" {
		return 1
	}
	return 0
}

func cmdTrust(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("trust", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		groupFlag  string
		t3Flag     string
		cliFlag    bool
		untrust    bool
		configFlag string
	)
	fs.StringVar(&groupFlag, "group", "", "Target group_id (or binding key; optional when only 1 group is configured)")
	fs.StringVar(&t3Flag, "t3", "", "T3 Code provider instance ID to trust/untrust")
	fs.BoolVar(&cliFlag, "cli", false, "Trust/untrust antigravity-cli in single-account mode")
	fs.BoolVar(&untrust, "untrust", false, "Remove the specified trust entry instead of adding it")
	fs.StringVar(&configFlag, "config", "", "Path to device-config.json")

	if err := fs.Parse(args); err != nil {
		return 2
	}

	t3ID := strings.TrimSpace(t3Flag)
	groupQuery := strings.TrimSpace(groupFlag)
	if t3ID == "" && !cliFlag {
		fmt.Fprintln(stderr, "error: specify --t3 <instance-id> and/or --cli")
		return 2
	}

	cfgPath, err := resolveConfigPath(configFlag)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	lock, err := fsutil.TryAcquireLock(fsutil.DataDirLockPath(filepath.Dir(cfgPath)))
	if err != nil {
		fmt.Fprintf(stderr, "error: %v (if the collector service is running, stop it first via `agy-fairshare service stop`)\n", err)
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

	targetIdx := -1
	if groupQuery == "" {
		if len(cfg.Groups) == 1 {
			targetIdx = 0
		} else {
			fmt.Fprintln(stderr, "error: multiple groups configured; specify --group <id>")
			return 2
		}
	} else {
		matches := make([]int, 0, 1)
		for i := range cfg.Groups {
			g := &cfg.Groups[i]
			if g.GroupID == groupQuery || config.BindingKey(g.HubURL, g.GroupID) == groupQuery {
				matches = append(matches, i)
			}
		}
		if len(matches) == 0 {
			fmt.Fprintf(stderr, "error: group %q not found in config\n", groupQuery)
			return 1
		}
		if len(matches) > 1 {
			fmt.Fprintf(stderr, "error: multiple Hubs share group_id %q; specify binding key (e.g. %s)\n",
				groupQuery, config.BindingKey(cfg.Groups[matches[0]].HubURL, cfg.Groups[matches[0]].GroupID))
			return 1
		}
		targetIdx = matches[0]
	}

	target := &cfg.Groups[targetIdx]
	if !untrust {
		if cliFlag {
			if conflict := findTrustedClientConflict(cfg, target.HubURL, target.GroupID, "antigravity-cli"); conflict != nil {
				fmt.Fprintf(stderr, "error: antigravity-cli is already trusted by group %q (%s)\n", conflict.GroupID, conflict.HubURL)
				return 1
			}
			target.AccountFilter.TrustedClients = appendUniqueString(target.AccountFilter.TrustedClients, "antigravity-cli", true)
		}
		if t3ID != "" {
			if conflict := findT3InstanceConflict(cfg, target.HubURL, target.GroupID, t3ID); conflict != nil {
				fmt.Fprintf(stderr, "error: T3 instance %q is already trusted by group %q (%s)\n", t3ID, conflict.GroupID, conflict.HubURL)
				return 1
			}
			target.AccountFilter.T3Instances = appendUniqueString(target.AccountFilter.T3Instances, t3ID, false)
		}
	} else {
		if cliFlag {
			target.AccountFilter.TrustedClients = removeString(target.AccountFilter.TrustedClients, "antigravity-cli", true)
		}
		if t3ID != "" {
			target.AccountFilter.T3Instances = removeString(target.AccountFilter.T3Instances, t3ID, false)
		}
	}

	if err := config.SaveConfig(cfgPath, cfg); err != nil {
		fmt.Fprintf(stderr, "save config failed: %v\n", err)
		return 1
	}

	verb := "Updated trust"
	if untrust {
		verb = "Removed trust"
	}
	fmt.Fprintf(stdout, "%s for group %s (%s)\n", verb, target.GroupID, target.HubURL)
	fmt.Fprintf(stdout, "  t3_instances:    %v\n", target.AccountFilter.T3Instances)
	fmt.Fprintf(stdout, "  trusted_clients: %v\n", target.AccountFilter.TrustedClients)
	return 0
}

func cmdUninstall(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("uninstall", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		purge      bool
		yes        bool
		configFlag string
	)
	fs.BoolVar(&purge, "purge", false, "Also delete local config, tokens, and spool directory")
	fs.BoolVar(&yes, "yes", false, "Confirm destructive --purge without interactive prompt")
	fs.StringVar(&configFlag, "config", "", "Path to device-config.json")

	if err := fs.Parse(args); err != nil {
		return 2
	}

	cfgPath, err := resolveConfigPath(configFlag)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	configDir := filepath.Dir(cfgPath)

	homeDir, err := os.UserHomeDir()
	if err != nil {
		homeDir = configDir
	}
	pluginDir := lifecycle.DefaultPluginDir(homeDir)

	var purgeDir string
	if purge {
		purgeDir, err = lifecycle.ValidateSafePurgeDir(cfgPath)
		if err != nil {
			fmt.Fprintf(stderr, "error: %v\n", err)
			return 2
		}
		if !yes {
			if !isInteractiveStdinFunc(stdin) {
				fmt.Fprintf(stderr, "error: refusing to purge %s non-interactively without --yes\n", purgeDir)
				return 2
			}
			fmt.Fprintf(stdout, "Remove all local config, tokens, and spool data in %s? [y/N]: ", purgeDir)
			reader := bufio.NewReader(stdin)
			if !readYesNo(reader) {
				fmt.Fprintln(stdout, "Aborted purge (no files removed).")
				return 0
			}
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	mgr := lifecycle.NewServiceManager(newServiceDepsFunc(cfgPath))
	_ = mgr.Stop(ctx)
	if err := mgr.Uninstall(ctx); err != nil {
		fmt.Fprintf(stderr, "warning: service uninstall: %v\n", err)
	} else {
		fmt.Fprintf(stdout, "Removed background service (%s)\n", mgr.ServiceName())
	}

	if removed, err := lifecycle.UninstallPlugin(pluginDir); err != nil {
		fmt.Fprintf(stderr, "warning: plugin uninstall: %v\n", err)
	} else if removed {
		fmt.Fprintf(stdout, "Removed native plugin (%s)\n", pluginDir)
	}

	if purge {
		// Wait briefly for any stopping background collector daemon to release its
		// data-dir lock (graceful shutdown flush) so it cannot recreate state files
		// after os.RemoveAll finishes.
		deadline := time.Now().Add(5 * time.Second)
		for {
			lock, lockErr := fsutil.TryAcquireLock(fsutil.DataDirLockPath(purgeDir))
			if lockErr == nil {
				_ = lock.Release()
				break
			}
			if time.Now().After(deadline) {
				break
			}
			time.Sleep(100 * time.Millisecond)
		}
		if err := os.RemoveAll(purgeDir); err != nil {
			fmt.Fprintf(stderr, "purge %s failed: %v\n", purgeDir, err)
			return 1
		}
		fmt.Fprintf(stdout, "Purged local data directory %s\n", purgeDir)
	}

	binPath, err := os.Executable()
	if err != nil || strings.TrimSpace(binPath) == "" {
		binPath = "agy-fairshare"
	}
	fmt.Fprintln(stdout, "\nNext steps:")
	fmt.Fprintf(stdout, "  1. Delete the binary if desired: rm %s\n", binPath)
	fmt.Fprintln(stdout, "  2. Revoke this device in your family group's Web UI if you are permanently leaving")
	return 0
}

func findTrustedClientConflict(cfg *config.DeviceConfig, hubURL, groupID, clientName string) *config.GroupBinding {
	if cfg == nil {
		return nil
	}
	wantOrigin := config.NormalizeHubOrigin(hubURL)
	wantClient := strings.ToLower(strings.TrimSpace(clientName))
	for i := range cfg.Groups {
		g := &cfg.Groups[i]
		if g.GroupID == groupID && config.NormalizeHubOrigin(g.HubURL) == wantOrigin {
			continue
		}
		if sliceContainsFold(g.AccountFilter.TrustedClients, wantClient) {
			return g
		}
	}
	return nil
}

func findT3InstanceConflict(cfg *config.DeviceConfig, hubURL, groupID, instanceID string) *config.GroupBinding {
	if cfg == nil {
		return nil
	}
	wantOrigin := config.NormalizeHubOrigin(hubURL)
	wantInst := strings.TrimSpace(instanceID)
	for i := range cfg.Groups {
		g := &cfg.Groups[i]
		if g.GroupID == groupID && config.NormalizeHubOrigin(g.HubURL) == wantOrigin {
			continue
		}
		if sliceContainsExact(g.AccountFilter.T3Instances, wantInst) {
			return g
		}
	}
	return nil
}

func hasT3ReadableAccount(inst parser.T3Instance) bool {
	if strings.TrimSpace(inst.AccountEmail) != "" || inst.IsGcpTos {
		return true
	}
	if strings.TrimSpace(inst.OAuthTokenPath) != "" {
		if h, err := parser.ReadOAuthTokenHint(inst.OAuthTokenPath); err == nil {
			if h.Email != "" || h.IsGcpTos {
				return true
			}
		}
	}
	return false
}

func hasCLIReadableAccount(paths []string) bool {
	for _, p := range paths {
		if h, err := parser.ReadOAuthTokenHint(p); err == nil {
			if h.Email != "" || h.IsGcpTos {
				return true
			}
		}
	}
	return false
}

func readYesNo(r *bufio.Reader) bool {
	if r == nil {
		return false
	}
	line, err := r.ReadString('\n')
	if err != nil && len(line) == 0 {
		return false
	}
	ans := strings.ToLower(strings.TrimSpace(line))
	return ans == "y" || ans == "yes"
}

func appendUniqueString(slice []string, val string, lower bool) []string {
	clean := strings.TrimSpace(val)
	if lower {
		clean = strings.ToLower(clean)
	}
	if clean == "" {
		return slice
	}
	for _, existing := range slice {
		if lower && strings.EqualFold(existing, clean) {
			return slice
		}
		if !lower && existing == clean {
			return slice
		}
	}
	return append(slice, clean)
}

func removeString(slice []string, val string, lower bool) []string {
	clean := strings.TrimSpace(val)
	if lower {
		clean = strings.ToLower(clean)
	}
	if len(slice) == 0 || clean == "" {
		return slice
	}
	out := make([]string, 0, len(slice))
	for _, existing := range slice {
		if lower && strings.EqualFold(existing, clean) {
			continue
		}
		if !lower && existing == clean {
			continue
		}
		out = append(out, existing)
	}
	return out
}

func sliceContainsExact(slice []string, val string) bool {
	for _, s := range slice {
		if s == val {
			return true
		}
	}
	return false
}

func sliceContainsFold(slice []string, val string) bool {
	for _, s := range slice {
		if strings.EqualFold(strings.TrimSpace(s), strings.TrimSpace(val)) {
			return true
		}
	}
	return false
}
