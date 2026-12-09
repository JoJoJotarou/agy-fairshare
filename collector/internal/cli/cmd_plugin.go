package cli

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/lifecycle"
)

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
