package cli

import (
	"flag"
	"fmt"
	"io"
	"os"
	"runtime"
	"strings"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/i18n"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/lifecycle"
)

func cmdInstallPlugin(args []string, flagLang string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("install-plugin", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		pluginDirFlag string
		configFlag    string
	)
	fs.StringVar(&pluginDirFlag, "plugin-dir", "", "Target Antigravity plugin directory")
	fs.StringVar(&configFlag, "config", "", "Path to config.json")

	if err := fs.Parse(args); err != nil {
		return 2
	}
	lang := resolveLang(flagLang, configFlag)

	homeDir, err := os.UserHomeDir()
	if err != nil {
		homeDir = ""
	}
	pluginDir := strings.TrimSpace(pluginDirFlag)
	if pluginDir == "" {
		if homeDir == "" {
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyPluginErrNoHome))
			return 1
		}
		pluginDir = lifecycle.DefaultPluginDir(homeDir)
	}
	exePath, _ := os.Executable()

	customConfigPath := ""
	if strings.TrimSpace(configFlag) != "" {
		resolvedCfg, err := resolveConfigPath(configFlag)
		if err != nil {
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyPluginErrInstall, err))
			return 1
		}
		customConfigPath = resolvedCfg
	}

	res, err := lifecycle.InstallPlugin(lifecycle.PluginOptions{
		PluginDir:  pluginDir,
		BinaryPath: exePath,
		ConfigPath: customConfigPath,
		Version:    Version,
		GOOS:       runtime.GOOS,
	})
	if err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyPluginErrInstall, err))
		return 1
	}

	fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyPluginInstalled, res.PluginDir))
	fmt.Fprintf(stdout, "  plugin.json: %s\n", res.PluginJSONPath)
	fmt.Fprintf(stdout, "  hooks.json:  %s\n", res.HooksJSONPath)
	fmt.Fprintf(stdout, "  hook script: %s\n", res.HookScriptPath)
	return 0
}

func cmdUninstallPlugin(args []string, flagLang string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("uninstall-plugin", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		pluginDirFlag string
		configFlag    string
	)
	fs.StringVar(&pluginDirFlag, "plugin-dir", "", "Target Antigravity plugin directory")
	fs.StringVar(&configFlag, "config", "", "Path to config.json")

	if err := fs.Parse(args); err != nil {
		return 2
	}
	lang := resolveLang(flagLang, configFlag)

	pluginDir := strings.TrimSpace(pluginDirFlag)
	if pluginDir == "" {
		homeDir, err := os.UserHomeDir()
		if err != nil {
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyErrPrefix, err))
			return 1
		}
		pluginDir = lifecycle.DefaultPluginDir(homeDir)
	}

	removed, err := lifecycle.UninstallPlugin(pluginDir)
	if err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyPluginErrUninstall, err))
		return 1
	}

	if removed {
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyPluginUninstalled, pluginDir))
	} else {
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyPluginNotInstalled, pluginDir))
	}
	return 0
}
