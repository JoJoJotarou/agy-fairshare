package cli

import (
	"flag"
	"fmt"
	"io"
	"path/filepath"
	"strings"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
)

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

	var targetIdx int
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
