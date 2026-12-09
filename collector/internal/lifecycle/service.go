package lifecycle

import (
	"bytes"
	"context"
	"encoding/csv"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
)

const (
	LaunchdLabel       = "com.agy-fairshare.collector"
	SystemdServiceName = "agy-fairshare.service"
	WindowsTaskName    = "agy-fairshare"
)

// RunCmdFunc executes an external service control command and returns combined output.
type RunCmdFunc func(ctx context.Context, name string, args ...string) (string, error)

// ServiceDeps holds injectable OS/environment dependencies for cross-platform service management.
type ServiceDeps struct {
	GOOS       string
	HomeDir    string
	DataDir    string
	ConfigPath string
	BinaryPath string
	UID        int
	Username   string
	RunCmd     RunCmdFunc
}

// ServiceInstallResult summarizes the result of ServiceManager.Install.
type ServiceInstallResult struct {
	OS          string `json:"os"`
	ServiceName string `json:"service_name"`
	UnitPath    string `json:"unit_path"`
	LogPath     string `json:"log_path"`
	LingerHint  string `json:"linger_hint,omitempty"`
	Started     bool   `json:"started"`
}

// ServiceStatus summarizes the current state of the background collector service.
type ServiceStatus struct {
	OS          string `json:"os"`
	ServiceName string `json:"service_name"`
	Installed   bool   `json:"installed"`
	Enabled     bool   `json:"enabled"`
	Running     bool   `json:"running"`
	PID         int    `json:"pid,omitempty"`
	UnitPath    string `json:"unit_path"`
	LogPath     string `json:"log_path"`
	Detail      string `json:"detail,omitempty"`
	LingerHint  string `json:"linger_hint,omitempty"`
}

// ServiceManager manages background collector lifecycle on macOS (launchd),
// Linux (systemd --user), and Windows (schtasks + hidden VBS launcher).
type ServiceManager struct {
	deps ServiceDeps
}

// NewServiceManager constructs a ServiceManager with sensible defaults for omitted fields.
func NewServiceManager(deps ServiceDeps) *ServiceManager {
	deps.GOOS = normalizeGOOS(deps.GOOS)
	if strings.TrimSpace(deps.HomeDir) == "" {
		if h, err := os.UserHomeDir(); err == nil {
			deps.HomeDir = h
		}
	}
	if strings.TrimSpace(deps.ConfigPath) == "" && strings.TrimSpace(deps.DataDir) != "" {
		deps.ConfigPath = filepath.Join(deps.DataDir, config.DefaultConfigFilename)
	}
	if strings.TrimSpace(deps.DataDir) == "" && strings.TrimSpace(deps.ConfigPath) != "" {
		deps.DataDir = filepath.Dir(deps.ConfigPath)
	}
	if strings.TrimSpace(deps.DataDir) == "" && strings.TrimSpace(deps.HomeDir) != "" {
		deps.DataDir = filepath.Join(deps.HomeDir, ".agy-fairshare")
	}
	if strings.TrimSpace(deps.ConfigPath) == "" && strings.TrimSpace(deps.DataDir) != "" {
		deps.ConfigPath = filepath.Join(deps.DataDir, config.DefaultConfigFilename)
	}
	if strings.TrimSpace(deps.BinaryPath) == "" {
		if exe, err := os.Executable(); err == nil && strings.TrimSpace(exe) != "" {
			deps.BinaryPath = exe
		} else {
			deps.BinaryPath = "agy-fairshare"
		}
	}
	if deps.UID <= 0 && runtime.GOOS != "windows" {
		deps.UID = os.Getuid()
	}
	if strings.TrimSpace(deps.Username) == "" {
		if u, err := user.Current(); err == nil {
			deps.Username = u.Username
		}
	}
	if deps.RunCmd == nil {
		deps.RunCmd = defaultRunCmd
	}
	return &ServiceManager{deps: deps}
}

func defaultRunCmd(ctx context.Context, name string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	out, err := cmd.CombinedOutput()
	return string(out), err
}

// LogPath returns the collector log file path (<dataDir>/logs/collector.log).
func (m *ServiceManager) LogPath() string {
	return filepath.Join(m.deps.DataDir, "logs", "collector.log")
}

// UnitPath returns the OS-specific service definition/launcher file path.
func (m *ServiceManager) UnitPath() string {
	switch m.deps.GOOS {
	case "darwin":
		return filepath.Join(m.deps.HomeDir, "Library", "LaunchAgents", LaunchdLabel+".plist")
	case "windows":
		return filepath.Join(m.deps.DataDir, "state", "collector-launch.vbs")
	default:
		return filepath.Join(m.deps.HomeDir, ".config", "systemd", "user", SystemdServiceName)
	}
}

func (m *ServiceManager) ServiceName() string {
	switch m.deps.GOOS {
	case "darwin":
		return LaunchdLabel
	case "windows":
		return WindowsTaskName
	default:
		return SystemdServiceName
	}
}

// Install writes the OS-specific service unit/launcher and enables/starts the collector service.
func (m *ServiceManager) Install(ctx context.Context) (ServiceInstallResult, error) {
	switch m.deps.GOOS {
	case "darwin":
		return m.installDarwin(ctx)
	case "windows":
		return m.installWindows(ctx)
	default:
		return m.installLinux(ctx)
	}
}

// Uninstall stops, unloads/disables, and removes the service unit/launcher files.
func (m *ServiceManager) Uninstall(ctx context.Context) error {
	switch m.deps.GOOS {
	case "darwin":
		return m.uninstallDarwin(ctx)
	case "windows":
		return m.uninstallWindows(ctx)
	default:
		return m.uninstallLinux(ctx)
	}
}

// Start starts the installed service.
func (m *ServiceManager) Start(ctx context.Context) error {
	switch m.deps.GOOS {
	case "darwin":
		plistPath := m.UnitPath()
		if _, err := os.Stat(plistPath); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return fmt.Errorf("service is not installed (%s missing); run `agy-fairshare service install` first", plistPath)
			}
			return err
		}
		target := m.darwinTarget()
		if _, err := m.deps.RunCmd(ctx, "launchctl", "kickstart", target); err == nil {
			return nil
		}
		out, err := m.deps.RunCmd(ctx, "launchctl", "bootstrap", m.darwinDomain(), plistPath)
		if err != nil {
			return fmt.Errorf("launchctl bootstrap failed: %w (%s)", err, strings.TrimSpace(out))
		}
		return nil
	case "windows":
		_ = os.Remove(m.windowsStopMarkerPath())
		out, err := m.deps.RunCmd(ctx, "schtasks", "/Run", "/TN", WindowsTaskName)
		if err != nil {
			return fmt.Errorf("schtasks /Run failed: %w (%s)", err, strings.TrimSpace(out))
		}
		return nil
	default:
		out, err := m.deps.RunCmd(ctx, "systemctl", "--user", "start", SystemdServiceName)
		if err != nil {
			return fmt.Errorf("systemctl --user start failed: %w (%s)", err, strings.TrimSpace(out))
		}
		return nil
	}
}

// Stop stops the running service.
func (m *ServiceManager) Stop(ctx context.Context) error {
	switch m.deps.GOOS {
	case "darwin":
		plistPath := m.UnitPath()
		if _, err := os.Stat(plistPath); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return fmt.Errorf("service is not installed (%s missing)", plistPath)
			}
			return err
		}
		out, err := m.deps.RunCmd(ctx, "launchctl", "bootout", m.darwinTarget())
		if err != nil {
			return fmt.Errorf("launchctl bootout failed: %w (%s)", err, strings.TrimSpace(out))
		}
		return nil
	case "windows":
		return m.stopWindows(ctx)
	default:
		out, err := m.deps.RunCmd(ctx, "systemctl", "--user", "stop", SystemdServiceName)
		if err != nil {
			return fmt.Errorf("systemctl --user stop failed: %w (%s)", err, strings.TrimSpace(out))
		}
		return nil
	}
}

// Restart restarts the installed service.
func (m *ServiceManager) Restart(ctx context.Context) error {
	switch m.deps.GOOS {
	case "darwin":
		plistPath := m.UnitPath()
		if _, err := os.Stat(plistPath); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return fmt.Errorf("service is not installed (%s missing); run `agy-fairshare service install` first", plistPath)
			}
			return err
		}
		target := m.darwinTarget()
		if _, err := m.deps.RunCmd(ctx, "launchctl", "kickstart", "-k", target); err == nil {
			return nil
		}
		_, bootoutErr := m.deps.RunCmd(ctx, "launchctl", "bootout", target)
		if err := m.bootstrapDarwinWithRetry(ctx, plistPath, bootoutErr == nil); err != nil {
			return fmt.Errorf("launchctl restart failed: %w", err)
		}
		return nil
	case "windows":
		_ = m.stopWindows(ctx)
		_ = os.Remove(m.windowsStopMarkerPath())
		out, err := m.deps.RunCmd(ctx, "schtasks", "/Run", "/TN", WindowsTaskName)
		if err != nil {
			return fmt.Errorf("schtasks /Run failed: %w (%s)", err, strings.TrimSpace(out))
		}
		return nil
	default:
		out, err := m.deps.RunCmd(ctx, "systemctl", "--user", "restart", SystemdServiceName)
		if err != nil {
			return fmt.Errorf("systemctl --user restart failed: %w (%s)", err, strings.TrimSpace(out))
		}
		return nil
	}
}

// Status inspects installation and runtime status for the collector service.
func (m *ServiceManager) Status(ctx context.Context) ServiceStatus {
	switch m.deps.GOOS {
	case "darwin":
		return m.statusDarwin(ctx)
	case "windows":
		return m.statusWindows(ctx)
	default:
		return m.statusLinux(ctx)
	}
}

const maxReadLogTailBytes = 2 << 20 // 2 MiB tail cap for `service logs`

// ReadLogs reads up to the last maxLines lines from <dataDir>/logs/collector.log (bounded to the
// last 2 MiB so huge long-running logs never exhaust memory).
func (m *ServiceManager) ReadLogs(maxLines int) (string, error) {
	if maxLines <= 0 {
		maxLines = 100
	}
	logPath := m.LogPath()
	f, err := os.Open(logPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", nil
		}
		return "", fmt.Errorf("open log %q: %w", logPath, err)
	}
	defer f.Close()

	st, err := f.Stat()
	if err != nil {
		return "", fmt.Errorf("stat log %q: %w", logPath, err)
	}
	seeked := false
	if st.Size() > maxReadLogTailBytes {
		if _, err := f.Seek(st.Size()-maxReadLogTailBytes, io.SeekStart); err == nil {
			seeked = true
		}
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxReadLogTailBytes+4096))
	if err != nil {
		return "", fmt.Errorf("read log %q: %w", logPath, err)
	}
	if seeked {
		if nl := bytes.IndexByte(raw, '\n'); nl >= 0 {
			raw = raw[nl+1:]
		}
	}
	trimmed := strings.TrimRight(string(raw), "\r\n")
	if trimmed == "" {
		return "", nil
	}
	lines := strings.Split(trimmed, "\n")
	if len(lines) > maxLines {
		lines = lines[len(lines)-maxLines:]
	}
	return strings.Join(lines, "\n") + "\n", nil
}

// --- macOS (launchd) ---

func (m *ServiceManager) darwinDomain() string {
	return fmt.Sprintf("gui/%d", m.deps.UID)
}

func (m *ServiceManager) darwinTarget() string {
	return fmt.Sprintf("gui/%d/%s", m.deps.UID, LaunchdLabel)
}

func (m *ServiceManager) installDarwin(ctx context.Context) (ServiceInstallResult, error) {
	plistPath := m.UnitPath()
	logPath := m.LogPath()
	if err := os.MkdirAll(filepath.Dir(plistPath), 0o755); err != nil {
		return ServiceInstallResult{}, fmt.Errorf("create LaunchAgents dir: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(logPath), 0o700); err != nil {
		return ServiceInstallResult{}, fmt.Errorf("create log dir: %w", err)
	}

	plistContent := m.buildDarwinPlist(logPath)
	if err := fsutil.WriteFileAtomic(plistPath, []byte(plistContent), 0o644); err != nil {
		return ServiceInstallResult{}, fmt.Errorf("write plist %q: %w", plistPath, err)
	}

	// Ignore not-loaded error before bootstrapping fresh definition.
	_, bootoutErr := m.deps.RunCmd(ctx, "launchctl", "bootout", m.darwinTarget())
	if err := m.bootstrapDarwinWithRetry(ctx, plistPath, bootoutErr == nil); err != nil {
		return ServiceInstallResult{}, err
	}

	return ServiceInstallResult{
		OS:          "macos",
		ServiceName: LaunchdLabel,
		UnitPath:    plistPath,
		LogPath:     logPath,
		Started:     true,
	}, nil
}

func (m *ServiceManager) bootstrapDarwinWithRetry(ctx context.Context, plistPath string, wasBootedOut bool) error {
	if wasBootedOut {
		// launchctl bootout tears down asynchronously; wait briefly to avoid Bootstrap failed: 5.
		if err := sleepWithContext(ctx, 150*time.Millisecond); err != nil {
			return err
		}
	}
	retryDelays := []time.Duration{
		150 * time.Millisecond,
		300 * time.Millisecond,
		500 * time.Millisecond,
		800 * time.Millisecond,
	}
	var lastOut string
	var lastErr error
	for attempt := 0; attempt <= len(retryDelays); attempt++ {
		lastOut, lastErr = m.deps.RunCmd(ctx, "launchctl", "bootstrap", m.darwinDomain(), plistPath)
		if lastErr == nil {
			return nil
		}
		if attempt == len(retryDelays) {
			break
		}
		if err := sleepWithContext(ctx, retryDelays[attempt]); err != nil {
			return err
		}
	}
	return fmt.Errorf("launchctl bootstrap failed: %w (%s)", lastErr, strings.TrimSpace(lastOut))
}

func sleepWithContext(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return nil
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

func (m *ServiceManager) uninstallDarwin(ctx context.Context) error {
	_, _ = m.deps.RunCmd(ctx, "launchctl", "bootout", m.darwinTarget())
	plistPath := m.UnitPath()
	if err := os.Remove(plistPath); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove plist %q: %w", plistPath, err)
	}
	return nil
}

var (
	launchdPIDRe = regexp.MustCompile(`(?m)^\s*pid\s*=\s*(\d+)\b`)
)

func (m *ServiceManager) statusDarwin(ctx context.Context) ServiceStatus {
	plistPath := m.UnitPath()
	st := ServiceStatus{
		OS:          "macos",
		ServiceName: LaunchdLabel,
		UnitPath:    plistPath,
		LogPath:     m.LogPath(),
	}
	if _, err := os.Stat(plistPath); err == nil {
		st.Installed = true
		st.Enabled = true
	}

	out, err := m.deps.RunCmd(ctx, "launchctl", "print", m.darwinTarget())
	if err != nil {
		if st.Installed {
			st.Detail = "plist installed; launchd job not loaded"
		} else {
			st.Detail = "not installed"
		}
		return st
	}

	if strings.Contains(out, "state = running") {
		st.Running = true
	}
	if matches := launchdPIDRe.FindStringSubmatch(out); len(matches) == 2 {
		if pid, convErr := strconv.Atoi(matches[1]); convErr == nil && pid > 0 {
			st.PID = pid
		}
	}
	if st.Running {
		st.Detail = fmt.Sprintf("running (pid=%d)", st.PID)
	} else {
		st.Detail = "loaded in launchd (not currently running)"
	}
	return st
}

func (m *ServiceManager) buildDarwinPlist(logPath string) string {
	pathEnv := fmt.Sprintf("/opt/homebrew/bin:/usr/local/bin:%s:/usr/bin:/bin:/usr/sbin:/sbin", filepath.Join(m.deps.HomeDir, ".local", "bin"))
	return fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>%s</string>
  <key>ProgramArguments</key>
  <array>
    <string>%s</string>
    <string>run</string>
    <string>--config</string>
    <string>%s</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>%s</string>
  </dict>
  <key>StandardOutPath</key>
  <string>%s</string>
  <key>StandardErrorPath</key>
  <string>%s</string>
</dict>
</plist>
`,
		xmlEscape(LaunchdLabel),
		xmlEscape(m.deps.BinaryPath),
		xmlEscape(m.deps.ConfigPath),
		xmlEscape(pathEnv),
		xmlEscape(logPath),
		xmlEscape(logPath),
	)
}

func xmlEscape(s string) string {
	var buf bytes.Buffer
	_ = xml.EscapeText(&buf, []byte(s))
	return buf.String()
}

// --- Linux (systemd --user) ---

func (m *ServiceManager) installLinux(ctx context.Context) (ServiceInstallResult, error) {
	unitPath := m.UnitPath()
	logPath := m.LogPath()
	if err := os.MkdirAll(filepath.Dir(unitPath), 0o755); err != nil {
		return ServiceInstallResult{}, fmt.Errorf("create systemd user dir: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(logPath), 0o700); err != nil {
		return ServiceInstallResult{}, fmt.Errorf("create log dir: %w", err)
	}

	unit := m.buildLinuxUnit(logPath)
	if err := fsutil.WriteFileAtomic(unitPath, []byte(unit), 0o644); err != nil {
		return ServiceInstallResult{}, fmt.Errorf("write systemd unit %q: %w", unitPath, err)
	}

	if out, err := m.deps.RunCmd(ctx, "systemctl", "--user", "daemon-reload"); err != nil {
		return ServiceInstallResult{}, fmt.Errorf("systemctl --user daemon-reload failed: %w (%s)", err, strings.TrimSpace(out))
	}
	if out, err := m.deps.RunCmd(ctx, "systemctl", "--user", "enable", "--now", SystemdServiceName); err != nil {
		return ServiceInstallResult{}, fmt.Errorf("systemctl --user enable --now failed: %w (%s)", err, strings.TrimSpace(out))
	}
	// Always restart so an already-enabled/running unit immediately picks up the updated unit file or binary.
	if out, err := m.deps.RunCmd(ctx, "systemctl", "--user", "restart", SystemdServiceName); err != nil {
		return ServiceInstallResult{}, fmt.Errorf("systemctl --user restart failed: %w (%s)", err, strings.TrimSpace(out))
	}

	return ServiceInstallResult{
		OS:          "linux",
		ServiceName: SystemdServiceName,
		UnitPath:    unitPath,
		LogPath:     logPath,
		LingerHint:  m.checkLinuxLingerHint(ctx),
		Started:     true,
	}, nil
}

func (m *ServiceManager) uninstallLinux(ctx context.Context) error {
	_, _ = m.deps.RunCmd(ctx, "systemctl", "--user", "disable", "--now", SystemdServiceName)
	unitPath := m.UnitPath()
	if err := os.Remove(unitPath); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove unit %q: %w", unitPath, err)
	}
	_, _ = m.deps.RunCmd(ctx, "systemctl", "--user", "daemon-reload")
	return nil
}

func (m *ServiceManager) statusLinux(ctx context.Context) ServiceStatus {
	unitPath := m.UnitPath()
	st := ServiceStatus{
		OS:          "linux",
		ServiceName: SystemdServiceName,
		UnitPath:    unitPath,
		LogPath:     m.LogPath(),
	}
	if _, err := os.Stat(unitPath); err == nil {
		st.Installed = true
	}

	enabledOut, enabledErr := m.deps.RunCmd(ctx, "systemctl", "--user", "is-enabled", SystemdServiceName)
	enabledStr := strings.TrimSpace(enabledOut)
	if enabledErr == nil && isSystemdEnabledState(enabledStr) {
		st.Enabled = true
	}

	activeOut, activeErr := m.deps.RunCmd(ctx, "systemctl", "--user", "is-active", SystemdServiceName)
	stateStr := strings.TrimSpace(activeOut)
	if activeErr == nil && stateStr == "active" {
		st.Running = true
	}

	if pidOut, err := m.deps.RunCmd(ctx, "systemctl", "--user", "show", "-p", "MainPID", "--value", SystemdServiceName); err == nil {
		if pid, convErr := strconv.Atoi(strings.TrimSpace(pidOut)); convErr == nil && pid > 0 {
			st.PID = pid
		}
	}

	st.LingerHint = m.checkLinuxLingerHint(ctx)
	switch {
	case st.Running:
		st.Detail = fmt.Sprintf("active (pid=%d)", st.PID)
	case st.Installed && stateStr != "" && enabledStr != "":
		st.Detail = fmt.Sprintf("installed (%s, %s)", stateStr, enabledStr)
	case st.Installed && stateStr != "":
		st.Detail = fmt.Sprintf("installed (%s)", stateStr)
	case st.Installed:
		st.Detail = "unit installed (inactive)"
	default:
		st.Detail = "not installed"
	}
	return st
}

func isSystemdEnabledState(state string) bool {
	switch strings.ToLower(strings.TrimSpace(state)) {
	case "enabled", "enabled-runtime", "static", "indirect", "alias":
		return true
	default:
		return false
	}
}

func (m *ServiceManager) checkLinuxLingerHint(ctx context.Context) string {
	username := strings.TrimSpace(m.deps.Username)
	if username == "" {
		return ""
	}
	out, err := m.deps.RunCmd(ctx, "loginctl", "show-user", username, "-p", "Linger")
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(out, "\n") {
		if strings.EqualFold(strings.TrimSpace(line), "Linger=no") {
			return fmt.Sprintf("systemd user lingering is disabled (Linger=no); run `sudo loginctl enable-linger %s` so the collector keeps running after SSH logout", username)
		}
	}
	return ""
}

func (m *ServiceManager) buildLinuxUnit(logPath string) string {
	return fmt.Sprintf(`[Unit]
Description=Antigravity Family Fairshare Collector
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=%s run --config %s
Restart=always
RestartSec=5
StandardOutput=append:%s
StandardError=append:%s

[Install]
WantedBy=default.target
`,
		quoteSystemdArg(m.deps.BinaryPath),
		quoteSystemdArg(m.deps.ConfigPath),
		escapeSystemdPath(logPath),
		escapeSystemdPath(logPath),
	)
}

func escapeSystemdPath(s string) string {
	cleaned := strings.ReplaceAll(s, "\r", "")
	cleaned = strings.ReplaceAll(cleaned, "\n", "")
	return strings.ReplaceAll(cleaned, "%", "%%")
}

func quoteSystemdArg(s string) string {
	escaped := strings.ReplaceAll(s, `\`, `\\`)
	escaped = strings.ReplaceAll(escaped, `"`, `\"`)
	escaped = strings.ReplaceAll(escaped, `%`, `%%`)
	return `"` + escaped + `"`
}

// --- Windows (schtasks + hidden VBS launcher) ---

func (m *ServiceManager) windowsCmdPath() string {
	return filepath.Join(m.deps.DataDir, "state", "collector-run.cmd")
}

func (m *ServiceManager) windowsPIDPath() string {
	return filepath.Join(m.deps.DataDir, "state", "collector.pid")
}

func (m *ServiceManager) windowsStopMarkerPath() string {
	return filepath.Join(m.deps.DataDir, "state", "collector.stop")
}

func (m *ServiceManager) installWindows(ctx context.Context) (ServiceInstallResult, error) {
	vbsPath := m.UnitPath()
	cmdPath := m.windowsCmdPath()
	stopPath := m.windowsStopMarkerPath()
	logPath := m.LogPath()

	if err := os.MkdirAll(filepath.Dir(logPath), 0o700); err != nil {
		return ServiceInstallResult{}, fmt.Errorf("create log dir: %w", err)
	}

	// Stop any previously running collector instance before updating launcher scripts.
	_ = m.stopWindows(ctx)

	cmdWinPath := toWindowsScriptPath(cmdPath)
	vbsWinPath := toWindowsScriptPath(vbsPath)
	stopWinPath := toWindowsScriptPath(stopPath)
	logWinPath := toWindowsScriptPath(logPath)
	binWinPath := toWindowsScriptPath(m.deps.BinaryPath)
	cfgWinPath := toWindowsScriptPath(m.deps.ConfigPath)

	cmdContent := fmt.Sprintf("@echo off\r\nsetlocal\r\n:loop\r\nif exist \"%s\" goto :eof\r\n\"%s\" run --config \"%s\" >> \"%s\" 2>&1\r\nif exist \"%s\" goto :eof\r\ntimeout /t 5 /nobreak >nul 2>&1\r\nif errorlevel 1 ping -n 6 127.0.0.1 >nul\r\ngoto :loop\r\n",
		escapeBatchPath(stopWinPath),
		escapeBatchPath(binWinPath),
		escapeBatchPath(cfgWinPath),
		escapeBatchPath(logWinPath),
		escapeBatchPath(stopWinPath),
	)
	if err := fsutil.WriteFileAtomic(cmdPath, []byte(cmdContent), 0o755); err != nil {
		return ServiceInstallResult{}, fmt.Errorf("write %q: %w", cmdPath, err)
	}

	vbsContent := fmt.Sprintf("Set WshShell = CreateObject(\"WScript.Shell\")\r\nWshShell.Run \"\"\"%s\"\"\", 0, True\r\n",
		strings.ReplaceAll(cmdWinPath, `"`, `""`),
	)
	if err := fsutil.WriteFileAtomic(vbsPath, []byte(vbsContent), 0o644); err != nil {
		return ServiceInstallResult{}, fmt.Errorf("write %q: %w", vbsPath, err)
	}

	_ = os.Remove(stopPath)
	trArg := `wscript.exe "` + strings.ReplaceAll(vbsWinPath, `"`, "") + `"`
	if out, err := m.deps.RunCmd(ctx, "schtasks", "/Create", "/TN", WindowsTaskName, "/SC", "ONLOGON", "/RL", "LIMITED", "/F", "/TR", trArg); err != nil {
		return ServiceInstallResult{}, fmt.Errorf("schtasks /Create failed: %w (%s)", err, strings.TrimSpace(out))
	}
	if out, err := m.deps.RunCmd(ctx, "schtasks", "/Run", "/TN", WindowsTaskName); err != nil {
		return ServiceInstallResult{}, fmt.Errorf("schtasks /Run failed: %w (%s)", err, strings.TrimSpace(out))
	}

	return ServiceInstallResult{
		OS:          "windows",
		ServiceName: WindowsTaskName,
		UnitPath:    vbsPath,
		LogPath:     logPath,
		Started:     true,
	}, nil
}

func (m *ServiceManager) stopWindows(ctx context.Context) error {
	if st, err := os.Stat(m.deps.DataDir); err == nil && st.IsDir() {
		_ = fsutil.WriteFileAtomic(m.windowsStopMarkerPath(), []byte("stop\n"), 0o600)
	}
	endOut, endErr := m.deps.RunCmd(ctx, "schtasks", "/End", "/TN", WindowsTaskName)
	killed := m.killWindowsCollectorProcesses(ctx)
	_ = os.Remove(m.windowsPIDPath())
	if endErr != nil && killed == 0 {
		return fmt.Errorf("schtasks /End failed: %w (%s)", endErr, strings.TrimSpace(endOut))
	}
	return nil
}

func (m *ServiceManager) uninstallWindows(ctx context.Context) error {
	_ = m.stopWindows(ctx)
	_, _ = m.deps.RunCmd(ctx, "schtasks", "/Delete", "/TN", WindowsTaskName, "/F")
	for _, p := range []string{m.UnitPath(), m.windowsCmdPath(), m.windowsPIDPath(), m.windowsStopMarkerPath()} {
		if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("remove %q: %w", p, err)
		}
	}
	return nil
}

func (m *ServiceManager) statusWindows(ctx context.Context) ServiceStatus {
	vbsPath := m.UnitPath()
	st := ServiceStatus{
		OS:          "windows",
		ServiceName: WindowsTaskName,
		UnitPath:    vbsPath,
		LogPath:     m.LogPath(),
	}

	out, err := m.deps.RunCmd(ctx, "schtasks", "/Query", "/TN", WindowsTaskName, "/FO", "LIST")
	if err != nil {
		if _, statErr := os.Stat(vbsPath); statErr == nil {
			st.Installed = true
			st.Detail = "launcher script exists; scheduled task not registered"
		} else {
			st.Detail = "not installed"
		}
		return st
	}

	st.Installed = true
	st.Enabled = true
	pids := m.findWindowsCollectorPIDs(ctx)
	if len(pids) > 0 {
		st.Running = true
		st.PID = pids[0]
		st.Detail = fmt.Sprintf("running (pid=%d)", st.PID)
	}

	for _, line := range strings.Split(out, "\n") {
		trimmed := strings.TrimSpace(line)
		lower := strings.ToLower(trimmed)
		if strings.HasPrefix(lower, "status:") {
			val := strings.TrimSpace(trimmed[len("status:"):])
			if strings.EqualFold(val, "running") {
				st.Running = true
			}
			if st.Detail == "" {
				st.Detail = "schtasks status: " + val
			}
			break
		}
	}
	if st.Detail == "" {
		st.Detail = "scheduled task registered"
	}
	return st
}

func (m *ServiceManager) windowsExeName() string {
	base := strings.TrimSpace(filepath.Base(m.deps.BinaryPath))
	if base == "" || base == "." || base == string(filepath.Separator) {
		return "agy-fairshare.exe"
	}
	if !strings.HasSuffix(strings.ToLower(base), ".exe") {
		return base + ".exe"
	}
	return base
}

func (m *ServiceManager) findWindowsCollectorPIDs(ctx context.Context) []int {
	selfPID := os.Getpid()
	exeName := m.windowsExeName()
	var pids []int
	seen := make(map[int]struct{})
	addPID := func(pid int) {
		if pid <= 0 || pid == selfPID {
			return
		}
		if _, ok := seen[pid]; !ok {
			seen[pid] = struct{}{}
			pids = append(pids, pid)
		}
	}

	// Check state/collector.pid and verify liveness via locale-independent `tasklist /FO CSV /NH`.
	// Never kill arbitrary processes by IMAGENAME alone.
	if raw, err := os.ReadFile(m.windowsPIDPath()); err == nil {
		if pid, convErr := strconv.Atoi(strings.TrimSpace(string(raw))); convErr == nil && pid > 0 && pid != selfPID {
			out, tlErr := m.deps.RunCmd(ctx, "tasklist", "/FI", fmt.Sprintf("PID eq %d", pid), "/FO", "CSV", "/NH")
			if tlErr == nil {
				for _, row := range parseTasklistCSVPIDs(out, exeName) {
					if row == pid {
						addPID(row)
					}
				}
			}
		}
	}
	return pids
}

func (m *ServiceManager) killWindowsCollectorProcesses(ctx context.Context) int {
	pids := m.findWindowsCollectorPIDs(ctx)
	killed := 0
	for _, pid := range pids {
		if _, err := m.deps.RunCmd(ctx, "taskkill", "/F", "/T", "/PID", strconv.Itoa(pid)); err == nil {
			killed++
		}
	}
	return killed
}

func parseTasklistCSVPIDs(out, exeName string) []int {
	r := csv.NewReader(strings.NewReader(out))
	r.FieldsPerRecord = -1
	rows, err := r.ReadAll()
	if err != nil {
		return nil
	}
	wantExe := filepath.Base(strings.ReplaceAll(strings.TrimSpace(exeName), `\`, `/`))
	var pids []int
	for _, fields := range rows {
		if len(fields) < 2 {
			continue
		}
		imgBase := filepath.Base(strings.ReplaceAll(strings.TrimSpace(fields[0]), `\`, `/`))
		matched := (wantExe != "" && strings.EqualFold(imgBase, wantExe)) ||
			strings.EqualFold(imgBase, "agy-fairshare.exe") ||
			strings.EqualFold(imgBase, "agy-fairshare")
		if !matched {
			continue
		}
		if pid, convErr := strconv.Atoi(strings.TrimSpace(fields[1])); convErr == nil && pid > 0 {
			pids = append(pids, pid)
		}
	}
	return pids
}

func toWindowsScriptPath(p string) string {
	return strings.ReplaceAll(p, "/", `\`)
}
