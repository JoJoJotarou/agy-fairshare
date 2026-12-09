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
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/i18n"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/lifecycle"
)

var uninstallLockWaitTimeout = 5 * time.Second

func cmdUninstall(args []string, flagLang string, stdin io.Reader, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("uninstall", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		purge      bool
		yes        bool
		configFlag string
	)
	fs.BoolVar(&purge, "purge", false, "Also delete local config, tokens, and spool directory")
	fs.BoolVar(&yes, "yes", false, "Confirm destructive --purge without interactive prompt")
	fs.StringVar(&configFlag, "config", "", "Path to config.json")

	if err := fs.Parse(args); err != nil {
		return 2
	}
	lang := resolveLang(flagLang, configFlag)

	cfgPath, err := resolveConfigPath(configFlag)
	if err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyErrPrefix, err))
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
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyErrPrefix, err))
			return 2
		}
		if !yes {
			if !isInteractiveStdinFunc(stdin) {
				fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyUninstallErrNonTTY, purgeDir))
				return 2
			}
			fmt.Fprint(stdout, i18n.T(lang, i18n.KeyUninstallPromptPurge, purgeDir))
			reader := bufio.NewReader(stdin)
			if !readYesNo(reader) {
				fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyUninstallAborted))
				return 0
			}
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	mgr := lifecycle.NewServiceManager(newServiceDepsFunc(cfgPath))
	_ = mgr.Stop(ctx)
	if err := mgr.Uninstall(ctx); err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyUninstallWarnService, err))
	} else {
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyUninstallRemovedSvc, mgr.ServiceName()))
	}

	if removed, err := lifecycle.UninstallPlugin(pluginDir); err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyUninstallWarnPlugin, err))
	} else if removed {
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyUninstallRemovedPlugin, pluginDir))
	}

	if purge {
		// Wait briefly for any stopping background collector daemon to release its
		// data-dir lock, then HOLD the lock while deleting collector files so no
		// concurrent daemon can start mid-purge.
		var heldLock *fsutil.FileLock
		if _, statErr := os.Stat(purgeDir); statErr == nil {
			deadline := time.Now().Add(uninstallLockWaitTimeout)
			var lockErr error
			for {
				heldLock, lockErr = fsutil.TryAcquireLock(fsutil.DataDirLockPath(purgeDir))
				if lockErr == nil {
					break
				}
				if time.Now().After(deadline) {
					break
				}
				time.Sleep(50 * time.Millisecond)
			}
			if lockErr != nil {
				fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyUninstallErrPurge, purgeDir, lockErr))
				return 1
			}
		}
		if err := purgeDataDirHoldingLock(purgeDir, heldLock); err != nil {
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyUninstallErrPurge, purgeDir, err))
			return 1
		}
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyUninstallPurged, purgeDir))
	}

	binPath, err := os.Executable()
	if err != nil || strings.TrimSpace(binPath) == "" {
		binPath = "agy-fairshare"
	}
	fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyUninstallNextTitle))
	fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyUninstallNextStep1, binPath))
	fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyUninstallNextStep2))
	return 0
}

// purgeDataDirHoldingLock deletes all collector files while keeping the daemon lock held,
// releasing the lock only at the very end to remove the empty lock/state/data directories.
func purgeDataDirHoldingLock(purgeDir string, lock *fsutil.FileLock) error {
	if lock != nil {
		defer func() {
			if lock != nil {
				_ = lock.Release()
			}
		}()
	}
	entries, err := os.ReadDir(purgeDir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	for _, entry := range entries {
		if entry.Name() == "state" {
			stateDir := filepath.Join(purgeDir, "state")
			stateEntries, sErr := os.ReadDir(stateDir)
			if sErr != nil && !os.IsNotExist(sErr) {
				return sErr
			}
			for _, se := range stateEntries {
				if se.Name() == ".locks" {
					continue
				}
				if err := os.RemoveAll(filepath.Join(stateDir, se.Name())); err != nil {
					return err
				}
			}
			continue
		}
		if err := os.RemoveAll(filepath.Join(purgeDir, entry.Name())); err != nil {
			return err
		}
	}
	if lock != nil {
		_ = lock.Release()
		lock = nil
	}
	return os.RemoveAll(purgeDir)
}
