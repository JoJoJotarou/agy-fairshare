package lifecycle

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
)

const pluginDescription = "Antigravity Fairshare PreInvocation plugin for per-turn account attribution and <50ms fail-open local quota advisories."

// PluginOptions configures native Antigravity PreInvocation plugin installation.
type PluginOptions struct {
	PluginDir  string
	BinaryPath string
	ConfigPath string
	Version    string
	GOOS       string
}

// PluginInstallResult describes the files written by InstallPlugin.
type PluginInstallResult struct {
	PluginDir      string `json:"plugin_dir"`
	PluginJSONPath string `json:"plugin_json_path"`
	HooksJSONPath  string `json:"hooks_json_path"`
	HookScriptPath string `json:"hook_script_path"`
	GOOS           string `json:"goos"`
}

// PluginStatus reports the inspection state of the native Antigravity plugin directory.
type PluginStatus struct {
	Installed            bool     `json:"installed"`
	PluginDir            string   `json:"plugin_dir"`
	PluginJSONExists     bool     `json:"plugin_json_exists"`
	HooksJSONExists      bool     `json:"hooks_json_exists"`
	HookScriptExists     bool     `json:"hook_script_exists"`
	HookScriptExecutable bool     `json:"hook_script_executable"`
	HookScriptPath       string   `json:"hook_script_path"`
	Version              string   `json:"version,omitempty"`
	Issues               []string `json:"issues,omitempty"`
}

type pluginManifest struct {
	Name        string `json:"name"`
	Version     string `json:"version"`
	Description string `json:"description"`
}

type hooksManifest struct {
	AgyFairshare hooksGroupSpec `json:"agy-fairshare"`
}

type hooksGroupSpec struct {
	PreInvocation []preInvocationHandler `json:"PreInvocation"`
}

type preInvocationHandler struct {
	Type    string `json:"type"`
	Command string `json:"command"`
	Timeout int    `json:"timeout"`
}

// DefaultPluginDir returns ~/.gemini/config/plugins/agy-fairshare.
func DefaultPluginDir(homeDir string) string {
	return filepath.Join(homeDir, ".gemini", "config", "plugins", "agy-fairshare")
}

// InstallPlugin writes plugin.json, hooks.json, and the OS-specific PreInvocation hook script.
func InstallPlugin(opts PluginOptions) (PluginInstallResult, error) {
	goos := normalizeGOOS(opts.GOOS)
	pluginDir := strings.TrimSpace(opts.PluginDir)
	if pluginDir == "" {
		homeDir, err := os.UserHomeDir()
		if err != nil {
			return PluginInstallResult{}, fmt.Errorf("resolve home dir: %w", err)
		}
		pluginDir = DefaultPluginDir(homeDir)
	}
	version := strings.TrimSpace(opts.Version)
	if version == "" {
		version = model.DefaultAgentVersion
	}

	hooksDir := filepath.Join(pluginDir, "hooks")
	if err := os.MkdirAll(hooksDir, 0o755); err != nil {
		return PluginInstallResult{}, fmt.Errorf("create plugin hooks dir %q: %w", hooksDir, err)
	}

	pluginJSONPath := filepath.Join(pluginDir, "plugin.json")
	pjBytes, err := json.MarshalIndent(pluginManifest{
		Name:        "agy-fairshare",
		Version:     version,
		Description: pluginDescription,
	}, "", "  ")
	if err != nil {
		return PluginInstallResult{}, fmt.Errorf("marshal plugin.json: %w", err)
	}
	pjBytes = append(pjBytes, '\n')
	if err := fsutil.WriteFileAtomic(pluginJSONPath, pjBytes, 0o644); err != nil {
		return PluginInstallResult{}, fmt.Errorf("write %q: %w", pluginJSONPath, err)
	}

	var hookRelCmd string
	var hookScriptPath string
	var scriptContent []byte
	var scriptMode os.FileMode = 0o755

	if goos == "windows" {
		hookRelCmd = "./hooks/pre-invocation.cmd"
		hookScriptPath = filepath.Join(hooksDir, "pre-invocation.cmd")
		scriptContent = []byte(buildWindowsHookScript(opts.BinaryPath, opts.ConfigPath))
	} else {
		hookRelCmd = "./hooks/pre-invocation.sh"
		hookScriptPath = filepath.Join(hooksDir, "pre-invocation.sh")
		scriptContent = []byte(buildUnixHookScript(opts.BinaryPath, opts.ConfigPath))
	}

	hooksJSONPath := filepath.Join(pluginDir, "hooks.json")
	hjBytes, err := json.MarshalIndent(hooksManifest{
		AgyFairshare: hooksGroupSpec{
			PreInvocation: []preInvocationHandler{{
				Type:    "command",
				Command: hookRelCmd,
				Timeout: 5,
			}},
		},
	}, "", "  ")
	if err != nil {
		return PluginInstallResult{}, fmt.Errorf("marshal hooks.json: %w", err)
	}
	hjBytes = append(hjBytes, '\n')
	if err := fsutil.WriteFileAtomic(hooksJSONPath, hjBytes, 0o644); err != nil {
		return PluginInstallResult{}, fmt.Errorf("write %q: %w", hooksJSONPath, err)
	}

	if err := fsutil.WriteFileAtomic(hookScriptPath, scriptContent, scriptMode); err != nil {
		return PluginInstallResult{}, fmt.Errorf("write %q: %w", hookScriptPath, err)
	}

	return PluginInstallResult{
		PluginDir:      pluginDir,
		PluginJSONPath: pluginJSONPath,
		HooksJSONPath:  hooksJSONPath,
		HookScriptPath: hookScriptPath,
		GOOS:           goos,
	}, nil
}

// ValidateSafePurgeDir verifies that cfgPath points to a genuine, non-symlink agy-fairshare
// data directory (never /, $HOME, shallow system directories, or unrelated folders) before
// recursive deletion via `uninstall --purge`.
func ValidateSafePurgeDir(cfgPath string) (string, error) {
	trimmed := strings.TrimSpace(cfgPath)
	if trimmed == "" {
		return "", errors.New("config path is required")
	}
	absCfg, err := filepath.Abs(trimmed)
	if err != nil {
		return "", fmt.Errorf("resolve config path: %w", err)
	}
	if filepath.Base(absCfg) != config.DefaultConfigFilename {
		return "", fmt.Errorf("refusing to purge: config filename must be %q (got %q)", config.DefaultConfigFilename, filepath.Base(absCfg))
	}
	if st, err := os.Lstat(absCfg); err == nil && st.Mode()&os.ModeSymlink != 0 {
		return "", fmt.Errorf("refusing to purge symlinked config path %q", absCfg)
	}

	dir := filepath.Clean(filepath.Dir(absCfg))
	if err := validateNotDangerousRootOrHome(dir); err != nil {
		return "", fmt.Errorf("refusing to purge %q: %w", dir, err)
	}

	dirInfo, err := os.Lstat(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return dir, nil
		}
		return "", fmt.Errorf("stat data dir %q: %w", dir, err)
	}
	if dirInfo.Mode()&os.ModeSymlink != 0 {
		return "", fmt.Errorf("refusing to purge symlinked directory %q", dir)
	}
	if !dirInfo.IsDir() {
		return "", fmt.Errorf("refusing to purge non-directory %q", dir)
	}

	// Prove this directory actually belongs to agy-fairshare before RemoveAll by validating
	// collector-specific structure inside config.json (never accept an arbitrary config.json).
	cfgSt, err := os.Lstat(absCfg)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", fmt.Errorf("refusing to purge %q: missing %s", dir, config.DefaultConfigFilename)
		}
		return "", fmt.Errorf("stat %q: %w", absCfg, err)
	}
	if !cfgSt.Mode().IsRegular() {
		return "", fmt.Errorf("refusing to purge %q: %s is not a regular file", dir, config.DefaultConfigFilename)
	}
	rawCfg, err := os.ReadFile(absCfg)
	if err != nil {
		return "", fmt.Errorf("refusing to purge %q: read %s: %w", dir, config.DefaultConfigFilename, err)
	}
	if err := validateCollectorConfigJSON(rawCfg); err != nil {
		return "", fmt.Errorf("refusing to purge %q: %w", dir, err)
	}
	return dir, nil
}

func validateCollectorConfigJSON(raw []byte) error {
	var obj map[string]any
	if err := json.Unmarshal(raw, &obj); err != nil || obj == nil {
		return errors.New("config.json is not a valid JSON object")
	}

	hasNonEmptyStr := func(m map[string]any, key string) bool {
		v, ok := m[key]
		if !ok || v == nil {
			return false
		}
		s, ok := v.(string)
		return ok && strings.TrimSpace(s) != ""
	}

	// Accept flat/legacy collector layout ONLY when BOTH device_id and hub_url are non-empty.
	if hasNonEmptyStr(obj, "device_id") && hasNonEmptyStr(obj, "hub_url") {
		return nil
	}

	// Accept standard DeviceConfig layout: at least one group binding containing non-empty
	// device_id AND non-empty hub_url (never accept bare device_id + schema_version).
	for _, listKey := range []string{"groups", "bindings"} {
		rawList, ok := obj[listKey].([]any)
		if !ok {
			continue
		}
		for _, item := range rawList {
			entry, ok := item.(map[string]any)
			if !ok || entry == nil {
				continue
			}
			if hasNonEmptyStr(entry, "device_id") && hasNonEmptyStr(entry, "hub_url") {
				return nil
			}
		}
	}

	return errors.New("config.json does not contain agy-fairshare collector ownership fields (device_id + hub_url/bindings/schema_version)")
}

// ValidateSafePluginDir verifies that pluginDir is a genuine, non-symlink agy-fairshare plugin
// directory before recursive deletion.
func ValidateSafePluginDir(pluginDir string) error {
	trimmed := strings.TrimSpace(pluginDir)
	if trimmed == "" {
		return errors.New("plugin directory is required")
	}
	absDir, err := filepath.Abs(trimmed)
	if err != nil {
		return fmt.Errorf("resolve plugin dir: %w", err)
	}
	dir := filepath.Clean(absDir)
	if err := validateNotDangerousRootOrHome(dir); err != nil {
		return fmt.Errorf("refusing to remove plugin dir %q: %w", dir, err)
	}

	info, err := os.Lstat(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("stat plugin dir %q: %w", dir, err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("refusing to remove symlinked plugin dir %q", dir)
	}
	if !info.IsDir() {
		return fmt.Errorf("refusing to remove non-directory %q", dir)
	}

	raw, err := os.ReadFile(filepath.Join(dir, "plugin.json"))
	if err != nil {
		return fmt.Errorf("refusing to remove %q: missing readable plugin.json", dir)
	}
	var pm pluginManifest
	if err := json.Unmarshal(raw, &pm); err != nil || strings.TrimSpace(pm.Name) != "agy-fairshare" {
		return fmt.Errorf("refusing to remove %q: plugin.json name is not \"agy-fairshare\"", dir)
	}
	return nil
}

func validateNotDangerousRootOrHome(dir string) error {
	clean := filepath.Clean(dir)
	vol := filepath.VolumeName(clean)
	rel := strings.TrimPrefix(clean, vol)
	rel = strings.Trim(filepath.ToSlash(rel), "/")
	if rel == "" {
		return errors.New("cannot target filesystem root")
	}
	parts := strings.Split(rel, "/")
	if len(parts) < 2 {
		return errors.New("target path is too shallow (must have at least 2 components below root)")
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		cleanHome := filepath.Clean(home)
		if sameNormalizedPath(clean, cleanHome) {
			return errors.New("cannot target user home directory")
		}
		if resolvedDir, err1 := filepath.EvalSymlinks(clean); err1 == nil {
			if resolvedHome, err2 := filepath.EvalSymlinks(cleanHome); err2 == nil {
				if sameNormalizedPath(resolvedDir, resolvedHome) {
					return errors.New("cannot target user home directory")
				}
			}
		}
	}
	return nil
}

func sameNormalizedPath(a, b string) bool {
	ca := filepath.ToSlash(filepath.Clean(a))
	cb := filepath.ToSlash(filepath.Clean(b))
	if runtime.GOOS == "darwin" || runtime.GOOS == "windows" {
		return strings.EqualFold(ca, cb)
	}
	return ca == cb
}

// UninstallPlugin safely validates and removes pluginDir if present, returning (removed, error).
func UninstallPlugin(pluginDir string) (bool, error) {
	trimmed := strings.TrimSpace(pluginDir)
	if trimmed == "" {
		return false, errors.New("plugin directory is required")
	}
	absDir, err := filepath.Abs(trimmed)
	if err != nil {
		return false, fmt.Errorf("resolve plugin dir %q: %w", trimmed, err)
	}
	if _, err := os.Lstat(absDir); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, fmt.Errorf("stat plugin dir %q: %w", absDir, err)
	}
	if err := ValidateSafePluginDir(absDir); err != nil {
		return false, err
	}
	if err := os.RemoveAll(absDir); err != nil {
		return false, fmt.Errorf("remove plugin dir %q: %w", absDir, err)
	}
	return true, nil
}

// InspectPlugin validates plugin.json, hooks.json, and the OS-specific PreInvocation script.
func InspectPlugin(pluginDir, goos string) PluginStatus {
	normOS := normalizeGOOS(goos)
	scriptName := "pre-invocation.sh"
	expectedCmd := "./hooks/pre-invocation.sh"
	if normOS == "windows" {
		scriptName = "pre-invocation.cmd"
		expectedCmd = "./hooks/pre-invocation.cmd"
	}

	status := PluginStatus{
		PluginDir:      pluginDir,
		HookScriptPath: filepath.Join(pluginDir, "hooks", scriptName),
	}

	pluginJSONPath := filepath.Join(pluginDir, "plugin.json")
	if raw, err := os.ReadFile(pluginJSONPath); err == nil {
		status.PluginJSONExists = true
		var pm pluginManifest
		if err := json.Unmarshal(raw, &pm); err != nil {
			status.Issues = append(status.Issues, fmt.Sprintf("invalid plugin.json: %v", err))
		} else {
			if pm.Name != "agy-fairshare" {
				status.Issues = append(status.Issues, fmt.Sprintf("unexpected plugin.json name %q", pm.Name))
			}
			status.Version = pm.Version
		}
	} else {
		status.Issues = append(status.Issues, "missing plugin.json")
	}

	hooksJSONPath := filepath.Join(pluginDir, "hooks.json")
	if raw, err := os.ReadFile(hooksJSONPath); err == nil {
		status.HooksJSONExists = true
		var hm map[string]struct {
			PreInvocation []preInvocationHandler `json:"PreInvocation"`
		}
		if err := json.Unmarshal(raw, &hm); err != nil {
			status.Issues = append(status.Issues, fmt.Sprintf("invalid hooks.json: %v", err))
		} else {
			found := false
			for _, spec := range hm {
				for _, h := range spec.PreInvocation {
					if h.Command == expectedCmd && (h.Type == "" || h.Type == "command") {
						found = true
						break
					}
				}
			}
			if !found {
				status.Issues = append(status.Issues, fmt.Sprintf("hooks.json missing PreInvocation handler for %s", expectedCmd))
			}
		}
	} else {
		status.Issues = append(status.Issues, "missing hooks.json")
	}

	if st, err := os.Stat(status.HookScriptPath); err == nil && !st.IsDir() {
		status.HookScriptExists = true
		if normOS == "windows" {
			status.HookScriptExecutable = true
		} else {
			status.HookScriptExecutable = st.Mode().Perm()&0o111 != 0
			if !status.HookScriptExecutable {
				status.Issues = append(status.Issues, fmt.Sprintf("hook script %q is not executable", status.HookScriptPath))
			}
		}
	} else {
		status.Issues = append(status.Issues, fmt.Sprintf("missing hook script %q", status.HookScriptPath))
	}

	status.Installed = status.PluginJSONExists &&
		status.HooksJSONExists &&
		status.HookScriptExists &&
		status.HookScriptExecutable &&
		len(status.Issues) == 0

	return status
}

func normalizeGOOS(goos string) string {
	s := strings.ToLower(strings.TrimSpace(goos))
	if s == "" {
		s = strings.ToLower(runtime.GOOS)
	}
	switch s {
	case "macos":
		return "darwin"
	default:
		return s
	}
}

const unixHookScriptTemplate = `#!/usr/bin/env sh
# agy-fairshare Antigravity PreInvocation hook (<50ms local read, 100% Fail-Open, zero network calls).
set -u

BIN="$(command -v agy-fairshare 2>/dev/null || true)"
if [ -z "$BIN" ] && [ -x "${HOME:-}/.local/bin/agy-fairshare" ]; then
  BIN="${HOME:-}/.local/bin/agy-fairshare"
fi
{{BIN_FALLBACK}}
if [ -n "$BIN" ] && [ -x "$BIN" ]; then
  if "$BIN" hook pre-invocation{{CONFIG_ARG}} 2>/dev/null; then
    exit 0
  fi
fi

printf '{}\n'
exit 0
`

func buildUnixHookScript(binaryPath, configPath string) string {
	fallbackBlock := ""
	if cleanBin := strings.TrimSpace(binaryPath); cleanBin != "" {
		quoted := shellSingleQuote(cleanBin)
		fallbackBlock = fmt.Sprintf("if [ -z \"$BIN\" ] && [ -x %s ]; then\n  BIN=%s\nfi\n", quoted, quoted)
	}
	configArg := ""
	if cleanCfg := strings.TrimSpace(configPath); cleanCfg != "" {
		configArg = " --config " + shellSingleQuote(cleanCfg)
	}
	return strings.NewReplacer(
		"{{BIN_FALLBACK}}", fallbackBlock,
		"{{CONFIG_ARG}}", configArg,
	).Replace(unixHookScriptTemplate)
}

func buildWindowsHookScript(binaryPath, configPath string) string {
	var b strings.Builder
	b.WriteString("@echo off\r\n")
	b.WriteString("setlocal DisableDelayedExpansion\r\n")
	b.WriteString("set \"BIN=\"\r\n")
	b.WriteString("for /f \"delims=\" %%I in ('where agy-fairshare.exe 2^>nul') do if not defined BIN set \"BIN=%%I\"\r\n")
	b.WriteString("if defined BIN goto :run_hook\r\n")
	b.WriteString("if exist \"%LOCALAPPDATA%\\agy-fairshare\\bin\\agy-fairshare.exe\" set \"BIN=%LOCALAPPDATA%\\agy-fairshare\\bin\\agy-fairshare.exe\"\r\n")
	b.WriteString("if defined BIN goto :run_hook\r\n")
	b.WriteString("if exist \"%USERPROFILE%\\.local\\bin\\agy-fairshare.exe\" set \"BIN=%USERPROFILE%\\.local\\bin\\agy-fairshare.exe\"\r\n")
	b.WriteString("if defined BIN goto :run_hook\r\n")
	if cleanBin := strings.TrimSpace(binaryPath); cleanBin != "" {
		escaped := escapeBatchPath(toWindowsScriptPath(cleanBin))
		b.WriteString(fmt.Sprintf("if exist \"%s\" set \"BIN=%s\"\r\n", escaped, escaped))
	}
	b.WriteString(":run_hook\r\n")
	b.WriteString("if not defined BIN goto :fail_open\r\n")
	b.WriteString("if not exist \"%BIN%\" goto :fail_open\r\n")
	if cleanCfg := strings.TrimSpace(configPath); cleanCfg != "" {
		escapedCfg := escapeBatchPath(toWindowsScriptPath(cleanCfg))
		b.WriteString(fmt.Sprintf("\"%s\" hook pre-invocation --config \"%s\" 2>nul\r\n", "%BIN%", escapedCfg))
	} else {
		b.WriteString("\"%BIN%\" hook pre-invocation 2>nul\r\n")
	}
	b.WriteString("if not errorlevel 1 exit /b 0\r\n")
	b.WriteString(":fail_open\r\n")
	b.WriteString("echo {}\r\n")
	b.WriteString("exit /b 0\r\n")
	return b.String()
}

func shellSingleQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "'\\''") + "'"
}

func escapeBatchPath(s string) string {
	s = strings.ReplaceAll(s, `"`, "")
	return strings.ReplaceAll(s, "%", "%%")
}
