package cli

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/identity"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/lifecycle"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/parser"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/spool"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/syncer"
)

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

	resolver := identity.NewResolver()

	// Interactive TTY onboarding for T3 Code / Antigravity CLI single-account mode.
	if !nonInteractive && isInteractiveStdinFunc(stdin) {
		promptReader := bufio.NewReader(stdin)

		if cfg.T3AutoDiscovery.Enabled && cfg.T3AutoDiscovery.UserdataDir != "" {
			if instances, discErr := resolver.DiscoverT3Instances(
				cfg.T3AutoDiscovery.UserdataDir,
				cfg.T3AutoDiscovery.CachesDir,
				cfg.T3AutoDiscovery.SkipProxyAndAPIKeyInstances,
			); discErr == nil {
				for _, inst := range instances {
					if hasT3ReadableAccount(resolver, inst) {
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
			if !hasCLIReadableAccount(resolver, accountFilter.CLIOAuthTokenPaths) &&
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

	releaseLock()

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
	warnUnmatchedBindings(cfg, stderr)

	fmt.Fprintln(stdout, "\nNext steps:")
	fmt.Fprintln(stdout, "  1. agy-fairshare install-plugin    # Install PreInvocation hook for multi-account attribution & quota warnings")
	fmt.Fprintln(stdout, "  2. agy-fairshare service install   # Start background collector daemon")
	fmt.Fprintln(stdout, "  3. agy-fairshare doctor            # Verify local setup, accounts, and Hub connectivity")
	fmt.Fprintln(stdout, "  4. agy-fairshare backfill --since <RFC3339> --dry-run  # (Optional) Preview historical usage backfill")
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
	resolver := identity.NewResolver()
	seen := make(map[string]struct{})
	add := func(em string) {
		norm := strings.ToLower(strings.TrimSpace(em))
		if norm != "" && strings.Contains(norm, "@") {
			seen[norm] = struct{}{}
		}
	}

	if cfg.T3AutoDiscovery.Enabled && cfg.T3AutoDiscovery.UserdataDir != "" {
		if instances, err := resolver.DiscoverT3Instances(
			cfg.T3AutoDiscovery.UserdataDir,
			cfg.T3AutoDiscovery.CachesDir,
			cfg.T3AutoDiscovery.SkipProxyAndAPIKeyInstances,
		); err == nil {
			for _, inst := range instances {
				h, _ := resolver.Resolve(cfg, identity.Source{
					ClientApp:      "t3-code",
					T3InstanceID:   inst.InstanceID,
					OAuthTokenPath: inst.OAuthTokenPath,
					AccountEmail:   inst.AccountEmail,
					IsGcpTos:       inst.IsGcpTos,
				})
				add(h.AccountEmail)
			}
		}
	}

	for _, g := range cfg.Groups {
		af := g.AccountFilter
		if af.AppStoragePath != nil && *af.AppStoragePath != "" {
			if h, err := resolver.ReadAppStorageHint(*af.AppStoragePath); err == nil {
				add(h.Email)
			}
		}
		if af.IDEVSCDBPath != nil && *af.IDEVSCDBPath != "" {
			if h, err := resolver.ReadIDEVSCDBHint(*af.IDEVSCDBPath); err == nil {
				add(h.Email)
			}
		}
		for _, tokPath := range af.CLIOAuthTokenPaths {
			if h, err := resolver.ReadOAuthTokenHint(tokPath); err == nil && h.Email != "" {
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
	redactedDetected := make([]string, 0, len(detected))
	for _, em := range detected {
		detectedSet[em] = struct{}{}
		if r := lifecycle.RedactEmail(em); r != "" {
			redactedDetected = append(redactedDetected, r)
		}
	}
	for _, g := range cfg.Groups {
		if !g.AccountFilter.Enabled || len(g.AccountFilter.FamilyEmails) == 0 {
			continue
		}
		matched := false
		redactedFamily := make([]string, 0, len(g.AccountFilter.FamilyEmails))
		for _, want := range g.AccountFilter.FamilyEmails {
			if _, ok := detectedSet[strings.ToLower(strings.TrimSpace(want))]; ok {
				matched = true
			}
			if r := lifecycle.RedactEmail(want); r != "" {
				redactedFamily = append(redactedFamily, r)
			}
		}
		if !matched {
			fmt.Fprintf(
				stderr,
				"warning: bound Google email %v does not match locally logged-in account(s) %v; update the member's email in Web UI (next sync auto-updates) or log in with the matching account\n",
				redactedFamily,
				redactedDetected,
			)
		}
	}
}

func hasT3ReadableAccount(resolver *identity.Resolver, inst parser.T3Instance) bool {
	if strings.TrimSpace(inst.AccountEmail) != "" || inst.IsGcpTos {
		return true
	}
	if strings.TrimSpace(inst.OAuthTokenPath) != "" {
		if h, err := resolver.ReadOAuthTokenHint(inst.OAuthTokenPath); err == nil {
			if h.Email != "" || h.IsGcpTos {
				return true
			}
		}
	}
	return false
}

func hasCLIReadableAccount(resolver *identity.Resolver, paths []string) bool {
	for _, p := range paths {
		if h, err := resolver.ReadOAuthTokenHint(p); err == nil {
			if h.Email != "" || h.IsGcpTos {
				return true
			}
		}
	}
	return false
}
