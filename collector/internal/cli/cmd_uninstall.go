package cli

import (
	"bufio"
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/lifecycle"
)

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
