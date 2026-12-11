package lifecycle

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/i18n"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/spool"
)

func TestPlugin_InstallInspectExecAndUninstall(t *testing.T) {
	homeDir := t.TempDir()
	wantDir := DefaultPluginDir(homeDir)
	if !strings.HasSuffix(wantDir, filepath.Join(".gemini", "config", "plugins", "agy-fairshare")) {
		t.Fatalf("unexpected DefaultPluginDir: %q", wantDir)
	}

	// Unix install with fallback binary path containing spaces.
	res, err := InstallPlugin(PluginOptions{
		PluginDir:  wantDir,
		BinaryPath: "/opt/my tools/agy-fairshare",
		Version:    "0.2.0",
		GOOS:       "darwin",
	})
	if err != nil {
		t.Fatalf("InstallPlugin darwin failed: %v", err)
	}
	st := InspectPlugin(wantDir, "darwin")
	if !st.PluginJSONExists || !st.HooksJSONExists || !st.HookScriptExists {
		t.Fatalf("expected plugin files present, got %+v", st)
	}
	if runtime.GOOS != "windows" && (!st.Installed || !st.HookScriptExecutable) {
		t.Fatalf("expected healthy installed plugin, got %+v", st)
	}
	if st.Version != "0.2.0" {
		t.Fatalf("expected version 0.2.0, got %q", st.Version)
	}

	pjRaw, err := os.ReadFile(res.PluginJSONPath)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(pjRaw), `"hooks"`) {
		t.Fatalf("plugin.json must not contain hooks: %s", string(pjRaw))
	}

	hjRaw, err := os.ReadFile(res.HooksJSONPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(hjRaw), `"./hooks/pre-invocation.sh"`) || !strings.Contains(string(hjRaw), `"PreInvocation"`) {
		t.Fatalf("unexpected hooks.json: %s", string(hjRaw))
	}

	shRaw, err := os.ReadFile(res.HookScriptPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(shRaw), "'/opt/my tools/agy-fairshare'") {
		t.Fatalf("expected shell-quoted BinaryPath fallback in script, got:\n%s", string(shRaw))
	}

	if runtime.GOOS != "windows" {
		// Execute pre-invocation.sh in isolated PATH/HOME without agy-fairshare -> must fail open with {} and exit 0.
		cmd := exec.Command("sh", res.HookScriptPath)
		cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + homeDir}
		out, err := cmd.Output()
		if err != nil {
			t.Fatalf("pre-invocation.sh should fail open with exit 0: %v", err)
		}
		if strings.TrimSpace(string(out)) != "{}" {
			t.Fatalf("expected fail-open {}, got %q", string(out))
		}

		// Non-executable script should be flagged by InspectPlugin.
		if err := os.Chmod(res.HookScriptPath, 0o644); err != nil {
			t.Fatal(err)
		}
		stBad := InspectPlugin(wantDir, "darwin")
		if stBad.Installed || stBad.HookScriptExecutable {
			t.Fatalf("expected Installed=false when script lacks exec bit, got %+v", stBad)
		}
	}

	// Uninstall returns (true, nil) then (false, nil).
	removed, err := UninstallPlugin(wantDir)
	if err != nil || !removed {
		t.Fatalf("UninstallPlugin expected (true, nil), got (%v, %v)", removed, err)
	}
	removed2, err := UninstallPlugin(wantDir)
	if err != nil || removed2 {
		t.Fatalf("second UninstallPlugin expected (false, nil), got (%v, %v)", removed2, err)
	}

	// Windows install generates hooks/pre-invocation.cmd without parentheses blocks (safe for Program Files (x86)).
	winDir := filepath.Join(t.TempDir(), "win-plugin")
	winRes, err := InstallPlugin(PluginOptions{
		PluginDir:  winDir,
		BinaryPath: `C:\Program Files (x86)\agy-fairshare\agy-fairshare.exe`,
		Version:    "0.2.0",
		GOOS:       "windows",
	})
	if err != nil {
		t.Fatalf("InstallPlugin windows failed: %v", err)
	}
	winSt := InspectPlugin(winDir, "windows")
	if !winSt.Installed {
		t.Fatalf("expected healthy windows plugin, got %+v", winSt)
	}
	cmdRaw, err := os.ReadFile(winRes.HookScriptPath)
	if err != nil {
		t.Fatal(err)
	}
	cmdStr := string(cmdRaw)
	if !strings.Contains(cmdStr, "@echo off") ||
		!strings.Contains(cmdStr, "where agy-fairshare.exe") ||
		!strings.Contains(cmdStr, `%LOCALAPPDATA%\agy-fairshare\bin\agy-fairshare.exe`) ||
		!strings.Contains(cmdStr, `%USERPROFILE%\.local\bin\agy-fairshare.exe`) ||
		!strings.Contains(cmdStr, `C:\Program Files (x86)\agy-fairshare\agy-fairshare.exe`) ||
		!strings.Contains(cmdStr, "hook pre-invocation 2>nul") {
		t.Fatalf("unexpected windows hook script:\n%s", cmdStr)
	}
	if strings.Contains(cmdStr, "if exist \"C:\\Program Files (x86)\\agy-fairshare\\agy-fairshare.exe\" (") ||
		strings.Contains(cmdStr, "if defined BIN if exist \"%BIN%\" (") {
		t.Fatalf("windows hook script must avoid if (...) blocks that crash on paths containing ')':\n%s", cmdStr)
	}

	// Custom ConfigPath is passed cleanly into both Unix and Windows hook invocations.
	unixCfgRes, err := InstallPlugin(PluginOptions{
		PluginDir:  filepath.Join(t.TempDir(), "unix-cfg-plugin"),
		BinaryPath: "/usr/local/bin/agy-fairshare",
		ConfigPath: "/Users/alice/custom dir/config.json",
		GOOS:       "linux",
	})
	if err != nil {
		t.Fatalf("InstallPlugin linux with ConfigPath failed: %v", err)
	}
	unixCfgSh, err := os.ReadFile(unixCfgRes.HookScriptPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(unixCfgSh), `hook pre-invocation --config '/Users/alice/custom dir/config.json'`) {
		t.Fatalf("expected --config passed in unix hook script, got:\n%s", string(unixCfgSh))
	}

	winCfgRes, err := InstallPlugin(PluginOptions{
		PluginDir:  filepath.Join(t.TempDir(), "win-cfg-plugin"),
		BinaryPath: `C:\bin\agy-fairshare.exe`,
		ConfigPath: `C:\Users\alice\custom\config.json`,
		GOOS:       "windows",
	})
	if err != nil {
		t.Fatalf("InstallPlugin windows with ConfigPath failed: %v", err)
	}
	winCfgCmd, err := os.ReadFile(winCfgRes.HookScriptPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(winCfgCmd), `hook pre-invocation --config "C:\Users\alice\custom\config.json" 2>nul`) {
		t.Fatalf("expected --config passed in windows hook script, got:\n%s", string(winCfgCmd))
	}
}

func TestServiceManager_DarwinLinuxWindowsAndLogs(t *testing.T) {
	ctx := context.Background()

	// 1. macOS (launchd)
	t.Run("darwin", func(t *testing.T) {
		home := t.TempDir()
		rawDirName := "data&app<1>"
		wantEscaped := "data&amp;app&lt;1&gt;"
		if runtime.GOOS == "windows" {
			rawDirName = "data&app'1'"
			wantEscaped = "data&amp;app&#39;1&#39;"
		}
		dataDir := filepath.Join(t.TempDir(), rawDirName)
		cfgPath := filepath.Join(dataDir, "config.json")
		binPath := filepath.Join(home, "bin", "agy-fairshare")

		var calls [][]string
		mgr := NewServiceManager(ServiceDeps{
			GOOS:       "darwin",
			HomeDir:    home,
			DataDir:    dataDir,
			ConfigPath: cfgPath,
			BinaryPath: binPath,
			UID:        501,
			RunCmd: func(_ context.Context, name string, args ...string) (string, error) {
				calls = append(calls, append([]string{name}, args...))
				if len(args) >= 1 && args[0] == "bootout" && len(calls) == 1 {
					return "No such process", errors.New("exit 3")
				}
				if len(args) >= 1 && args[0] == "print" {
					return "gui/501/com.agy-fairshare.collector = {\n\tstate = running\n\tpid = 4242\n}\n", nil
				}
				return "", nil
			},
		})

		res, err := mgr.Install(ctx)
		if err != nil {
			t.Fatalf("darwin Install failed: %v", err)
		}
		if !res.Started || !strings.HasSuffix(res.UnitPath, "com.agy-fairshare.collector.plist") {
			t.Fatalf("unexpected darwin install result: %+v", res)
		}
		plistRaw, err := os.ReadFile(res.UnitPath)
		if err != nil {
			t.Fatal(err)
		}
		plistStr := string(plistRaw)
		if !strings.Contains(plistStr, wantEscaped) {
			t.Fatalf("expected XML-escaped path %q in plist, got:\n%s", wantEscaped, plistStr)
		}
		if !strings.Contains(plistStr, "<key>RunAtLoad</key>\n  <true/>") ||
			!strings.Contains(plistStr, "<key>KeepAlive</key>\n  <true/>") ||
			!strings.Contains(plistStr, "<integer>10</integer>") ||
			!strings.Contains(plistStr, "<string>Background</string>") ||
			!strings.Contains(plistStr, "/opt/homebrew/bin:/usr/local/bin:") {
			t.Fatalf("missing required launchd plist keys:\n%s", plistStr)
		}

		st := mgr.Status(ctx)
		if !st.Installed || !st.Running || st.PID != 4242 {
			t.Fatalf("expected running pid=4242, got %+v", st)
		}

		if err := mgr.Restart(ctx); err != nil {
			t.Fatalf("darwin Restart failed: %v", err)
		}
		if err := mgr.Stop(ctx); err != nil {
			t.Fatalf("darwin Stop failed: %v", err)
		}
		if err := mgr.Start(ctx); err != nil {
			t.Fatalf("darwin Start failed: %v", err)
		}
		if err := mgr.Uninstall(ctx); err != nil {
			t.Fatalf("darwin Uninstall failed: %v", err)
		}
		if _, err := os.Stat(res.UnitPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected plist removed on uninstall, got err=%v", err)
		}
	})

	// 1b. macOS transient Bootstrap failed: 5 retry after bootout
	t.Run("darwin_bootstrap_retry", func(t *testing.T) {
		home := t.TempDir()
		dataDir := filepath.Join(home, ".agy-fairshare")
		bootstrapAttempts := 0
		mgr := NewServiceManager(ServiceDeps{
			GOOS:       "darwin",
			HomeDir:    home,
			DataDir:    dataDir,
			ConfigPath: filepath.Join(dataDir, "config.json"),
			BinaryPath: filepath.Join(home, "bin", "agy-fairshare"),
			UID:        501,
			RunCmd: func(_ context.Context, name string, args ...string) (string, error) {
				if name == "launchctl" && len(args) >= 1 && args[0] == "bootstrap" {
					bootstrapAttempts++
					if bootstrapAttempts == 1 {
						return "Bootstrap failed: 5: Input/output error", errors.New("exit 5")
					}
				}
				return "", nil
			},
		})
		res, err := mgr.Install(ctx)
		if err != nil {
			t.Fatalf("expected darwin Install to recover from transient bootstrap error 5, got: %v", err)
		}
		if !res.Started || bootstrapAttempts != 2 {
			t.Fatalf("expected 2 bootstrap attempts and Started=true, got attempts=%d res=%+v", bootstrapAttempts, res)
		}
	})

	// 2. Linux (systemd --user + Linger hint)
	t.Run("linux", func(t *testing.T) {
		home := t.TempDir()
		dataDir := filepath.Join(home, ".agy-fairshare")
		cfgPath := filepath.Join(dataDir, "config.json")
		binPath := "/usr/local/bin/agy fairshare"

		var linuxCmds []string
		mgr := NewServiceManager(ServiceDeps{
			GOOS:       "linux",
			HomeDir:    home,
			DataDir:    dataDir,
			ConfigPath: cfgPath,
			BinaryPath: binPath,
			Username:   "alice",
			RunCmd: func(_ context.Context, name string, args ...string) (string, error) {
				linuxCmds = append(linuxCmds, name+" "+strings.Join(args, " "))
				if name == "loginctl" {
					return "Linger=no\n", nil
				}
				if name == "systemctl" && len(args) >= 2 && args[1] == "is-active" {
					return "active\n", nil
				}
				if name == "systemctl" && len(args) >= 2 && args[1] == "show" {
					return "9876\n", nil
				}
				return "", nil
			},
		})

		res, err := mgr.Install(ctx)
		if err != nil {
			t.Fatalf("linux Install failed: %v", err)
		}
		if !strings.Contains(res.LingerHint, "enable-linger alice") {
			t.Fatalf("expected LingerHint when Linger=no, got %q", res.LingerHint)
		}
		unitRaw, err := os.ReadFile(res.UnitPath)
		if err != nil {
			t.Fatal(err)
		}
		unitStr := string(unitRaw)
		if !strings.Contains(unitStr, `ExecStart="/usr/local/bin/agy fairshare" run --config `) ||
			!strings.Contains(unitStr, "Restart=always") ||
			!strings.Contains(unitStr, "RestartSec=5") ||
			!strings.Contains(unitStr, "StandardOutput=append:"+res.LogPath) ||
			!strings.Contains(unitStr, "StandardError=append:"+res.LogPath) ||
			strings.Contains(unitStr, `StandardOutput=append:"`) ||
			strings.Contains(unitStr, `StandardError=append:"`) {
			t.Fatalf("unexpected systemd unit content:\n%s", unitStr)
		}
		joinedLinux := strings.Join(linuxCmds, "\n")
		if !strings.Contains(joinedLinux, "systemctl --user daemon-reload") ||
			!strings.Contains(joinedLinux, "systemctl --user enable --now "+SystemdServiceName) ||
			!strings.Contains(joinedLinux, "systemctl --user restart "+SystemdServiceName) {
			t.Fatalf("expected daemon-reload + enable --now + restart in linux Install, got:\n%s", joinedLinux)
		}

		st := mgr.Status(ctx)
		if !st.Installed || !st.Running || st.PID != 9876 || st.LingerHint == "" {
			t.Fatalf("unexpected linux status: %+v", st)
		}

		if err := mgr.Stop(ctx); err != nil {
			t.Fatal(err)
		}
		if err := mgr.Start(ctx); err != nil {
			t.Fatal(err)
		}
		if err := mgr.Restart(ctx); err != nil {
			t.Fatal(err)
		}
		if err := mgr.Uninstall(ctx); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(res.UnitPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected unit file removed, got err=%v", err)
		}
	})

	// 3. Windows (schtasks + hidden VBS launcher)
	t.Run("windows", func(t *testing.T) {
		home := t.TempDir()
		dataDir := filepath.Join(home, ".agy-fairshare")
		cfgPath := filepath.Join(dataDir, "config.json")
		binPath := `C:\Program Files\agy-fairshare\agy-fairshare.exe`

		var cmds []string
		mgr := NewServiceManager(ServiceDeps{
			GOOS:       "windows",
			HomeDir:    home,
			DataDir:    dataDir,
			ConfigPath: cfgPath,
			BinaryPath: binPath,
			RunCmd: func(_ context.Context, name string, args ...string) (string, error) {
				cmds = append(cmds, name+" "+strings.Join(args, " "))
				if name == "schtasks" && len(args) > 0 && args[0] == "/Query" {
					return "TaskName: \\agy-fairshare\nStatus: Running\n", nil
				}
				return "", nil
			},
		})

		res, err := mgr.Install(ctx)
		if err != nil {
			t.Fatalf("windows Install failed: %v", err)
		}
		vbsRaw, err := os.ReadFile(res.UnitPath)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(vbsRaw), "WScript.Shell") || !strings.Contains(string(vbsRaw), ", 0, True") {
			t.Fatalf("unexpected VBS launcher (must wait synchronously with True):\n%s", string(vbsRaw))
		}
		cmdRaw, err := os.ReadFile(filepath.Join(dataDir, "state", "collector-run.cmd"))
		if err != nil {
			t.Fatal(err)
		}
		cmdStr := string(cmdRaw)
		if !strings.Contains(cmdStr, `logs\collector.log`) ||
			!strings.Contains(cmdStr, ":loop") ||
			!strings.Contains(cmdStr, "collector.stop") ||
			!strings.Contains(cmdStr, "goto :loop") {
			t.Fatalf("expected collector-run.cmd restart loop, stop marker check, and log redirect:\n%s", cmdStr)
		}
		joined := strings.Join(cmds, "\n")
		if !strings.Contains(joined, "schtasks /Create /TN agy-fairshare /SC ONLOGON /RL LIMITED /F /TR") ||
			!strings.Contains(joined, "schtasks /Run /TN agy-fairshare") {
			t.Fatalf("unexpected schtasks invocations:\n%s", joined)
		}

		st := mgr.Status(ctx)
		if !st.Installed || !st.Running {
			t.Fatalf("expected running windows task, got %+v", st)
		}

		if err := mgr.Uninstall(ctx); err != nil {
			t.Fatalf("windows Uninstall failed: %v", err)
		}
		if _, err := os.Stat(res.UnitPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected VBS removed on uninstall")
		}
	})

	// 3b. Windows non-English schtasks + PID file + tasklist/taskkill
	t.Run("windows_non_english_pid_and_stop", func(t *testing.T) {
		home := t.TempDir()
		dataDir := filepath.Join(home, ".agy-fairshare")
		stateDir := filepath.Join(dataDir, "state")
		if err := os.MkdirAll(stateDir, 0o700); err != nil {
			t.Fatal(err)
		}
		pidPath := filepath.Join(stateDir, "collector.pid")
		if err := os.WriteFile(pidPath, []byte("5432\n"), 0o600); err != nil {
			t.Fatal(err)
		}

		processAlive := true
		var cmds []string
		mgr := NewServiceManager(ServiceDeps{
			GOOS:       "windows",
			HomeDir:    home,
			DataDir:    dataDir,
			ConfigPath: filepath.Join(dataDir, "config.json"),
			BinaryPath: `C:\Users\alice\AppData\Local\agy-fairshare\bin\agy-fairshare.exe`,
			RunCmd: func(_ context.Context, name string, args ...string) (string, error) {
				cmds = append(cmds, name+" "+strings.Join(args, " "))
				switch name {
				case "schtasks":
					if len(args) > 0 && args[0] == "/Query" {
						// Localized Chinese Windows schtasks output without English "Status: Running".
						return "任务名: \\agy-fairshare\n状态: 正在运行\n", nil
					}
					return "", nil
				case "tasklist":
					if processAlive {
						return "\"agy-fairshare.exe\",\"5432\",\"Console\",\"1\",\"14,200 K\"\r\n", nil
					}
					return "信息: 没有运行的任务匹配指定标准。\r\n", nil
				case "taskkill":
					processAlive = false
					return "SUCCESS: The process with PID 5432 has been terminated.\r\n", nil
				default:
					return "", nil
				}
			},
		})

		st := mgr.Status(ctx)
		if !st.Installed || !st.Running || st.PID != 5432 {
			t.Fatalf("expected non-English Windows status to detect running pid=5432, got %+v", st)
		}

		if err := mgr.Stop(ctx); err != nil {
			t.Fatalf("windows Stop failed: %v", err)
		}
		if _, err := os.Stat(filepath.Join(stateDir, "collector.stop")); err != nil {
			t.Fatalf("expected state/collector.stop marker created on Stop: %v", err)
		}
		if _, err := os.Stat(pidPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected state/collector.pid removed on Stop, got %v", err)
		}
		joined := strings.Join(cmds, "\n")
		if !strings.Contains(joined, "taskkill /F /T /PID 5432") {
			t.Fatalf("expected Stop to terminate verified PID via taskkill, got:\n%s", joined)
		}
		if strings.Contains(joined, "IMAGENAME") || strings.Contains(joined, "/IM ") {
			t.Fatalf("Stop MUST NEVER use unsafe process-name IMAGENAME or /IM kill, got:\n%s", joined)
		}

		stStopped := mgr.Status(ctx)
		if !stStopped.Installed || stStopped.Running || stStopped.PID != 0 {
			t.Fatalf("expected Running=false after process stopped, got %+v", stStopped)
		}

		// 3c. Without state/collector.pid, Windows Stop MUST ONLY use schtasks /End and NEVER query IMAGENAME or kill by name.
		cmds = nil
		if err := mgr.Stop(ctx); err != nil {
			t.Fatalf("windows Stop without PID file failed: %v", err)
		}
		joinedNoPID := strings.Join(cmds, "\n")
		if strings.Contains(joinedNoPID, "IMAGENAME") || strings.Contains(joinedNoPID, "taskkill") {
			t.Fatalf("windows Stop without PID file must NOT query IMAGENAME or run taskkill, got:\n%s", joinedNoPID)
		}
	})

	// 4. ReadLogs
	t.Run("read_logs", func(t *testing.T) {
		dataDir := t.TempDir()
		mgr := NewServiceManager(ServiceDeps{GOOS: "darwin", HomeDir: t.TempDir(), DataDir: dataDir})
		if out, err := mgr.ReadLogs(10); err != nil || out != "" {
			t.Fatalf("expected empty string on missing log, got (%q, %v)", out, err)
		}
		logPath := mgr.LogPath()
		if err := os.MkdirAll(filepath.Dir(logPath), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(logPath, []byte("line1\nline2\nline3\nline4\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		tail, err := mgr.ReadLogs(2)
		if err != nil {
			t.Fatal(err)
		}
		if tail != "line3\nline4\n" {
			t.Fatalf("expected last 2 lines, got %q", tail)
		}
	})
}

func TestDoctor_RedactEmailAndFullDiagnostics(t *testing.T) {
	if got := RedactEmail("familyuser@gmail.com"); got != "fa***@gmail.com" {
		t.Fatalf("unexpected RedactEmail for long local part: %q", got)
	}
	if got := RedactEmail("alice@gmail.com"); got != "a***@gmail.com" {
		t.Fatalf("unexpected RedactEmail for medium local part: %q", got)
	}
	if got := RedactEmail("ab@x.com"); got != "***@x.com" {
		t.Fatalf("unexpected RedactEmail for 2-char local part: %q", got)
	}
	if got := RedactEmail("a@x.com"); got != "***@x.com" {
		t.Fatalf("unexpected short RedactEmail: %q", got)
	}
	if got := RedactEmail(""); got != "" {
		t.Fatalf("expected empty, got %q", got)
	}

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/health" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":              true,
				"service":         "agy-fairshare-hub",
				"version":         "2.1.0",
				"server_time_utc": "2026-12-08T08:00:00Z",
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	homeDir := t.TempDir()
	dataDir := filepath.Join(homeDir, ".agy-fairshare")
	cfgPath := filepath.Join(dataDir, "config.json")
	pluginDir := DefaultPluginDir(homeDir)

	appStoragePath := filepath.Join(homeDir, "app_storage.json")
	if err := os.WriteFile(appStoragePath, []byte(`{"agy.onboarding.lastLoginUsername":"alice@gmail.com","agy.onboarding.lastLoginIsGcpTos":"false"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	ideVscdbPath := filepath.Join(homeDir, "state.vscdb")
	if err := os.WriteFile(ideVscdbPath, []byte(`{"agy.onboarding.lastLoginUsername":"alice@gmail.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	cliBrain := filepath.Join(homeDir, ".gemini", "antigravity-cli", "brain")
	if err := os.MkdirAll(cliBrain, 0o755); err != nil {
		t.Fatal(err)
	}

	// Setup T3 instances: one with token file, one untrusted without env var.
	userdataDir := filepath.Join(homeDir, ".t3", "userdata")
	cachesDir := filepath.Join(homeDir, ".t3", "caches")
	if err := os.MkdirAll(userdataDir, 0o755); err != nil {
		t.Fatal(err)
	}
	settingsJSON := `{
  "providerInstances": {
    "china0001-20x": { "driver": "antigravity", "enabled": true, "displayName": "China 20x", "environment": [{"name":"AGY_CLI_FORCE_FILE_TOKEN_STORAGE","value":"1"}] },
    "backup-pool": { "driver": "antigravity", "enabled": true, "displayName": "Backup Pool" }
  }
}`
	if err := os.WriteFile(filepath.Join(userdataDir, "settings.json"), []byte(settingsJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256([]byte("china0001-20x"))
	t3TokPath := filepath.Join(userdataDir, "providers", "antigravity", hex.EncodeToString(sum[:]), "antigravity-acp", "antigravity-oauth-token")
	if err := os.MkdirAll(filepath.Dir(t3TokPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(t3TokPath, []byte(`{"id_token_email":"alice@gmail.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		T3AutoDiscovery: config.T3AutoDiscoveryConfig{
			Enabled:                     true,
			UserdataDir:                 userdataDir,
			CachesDir:                   cachesDir,
			SkipProxyAndAPIKeyInstances: true,
		},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         srv.URL,
			UserID:         "alice",
			DeviceID:       "alice-mac",
			EnrolledAt:     "2026-12-08T01:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state.json"),
			AccountFilter: config.AccountFilter{
				Enabled:              true,
				FamilyEmails:         []string{"alice@gmail.com"},
				IgnoreGcpTosAccounts: true,
				AppStoragePath:       &appStoragePath,
				IDEVSCDBPath:         &ideVscdbPath,
				CLIOAuthTokenPaths:   []string{filepath.Join(homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token")},
			},
		}},
	}
	if err := config.SaveConfig(cfgPath, cfg); err != nil {
		t.Fatal(err)
	}
	tokens := &config.TokenStore{Tokens: map[string]string{
		config.BindingKey(srv.URL, "home-ultra"): "agy_dev_supersecret_token",
	}}
	if err := config.SaveTokens(config.TokensPathForConfig(cfgPath), tokens); err != nil {
		t.Fatal(err)
	}

	// Add 1 pending spool event (plus 1 corrupt line to verify doctor stays strictly read-only) and a watermark.
	sp, err := spool.NewSpool(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	bKey := config.BindingKey(srv.URL, "home-ultra")
	if err := sp.Enqueue(bKey, []model.UsageEvent{{
		SchemaVersion: model.SchemaVersion,
		EventID:       fmt.Sprintf("%064x", 7),
		OS:            "macos",
		ClientApp:     "antigravity-app",
		Model:         "gemini-4-neon",
		EventTS:       "2026-12-08T07:00:00Z",
	}}); err != nil {
		t.Fatal(err)
	}
	spoolFile, _ := sp.FilePath(bKey)
	f, err := os.OpenFile(spoolFile, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString("{corrupt spool line\n")
	_ = f.Close()
	spoolBefore, err := os.ReadFile(spoolFile)
	if err != nil {
		t.Fatal(err)
	}

	syncSt, err := spool.NewSyncStore(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	if err := syncSt.SetWatermark(bKey, time.Date(2026, 12, 8, 7, 30, 0, 0, time.UTC)); err != nil {
		t.Fatal(err)
	}

	report := RunDoctor(context.Background(), DoctorOptions{
		ConfigPath: cfgPath,
		DataDir:    dataDir,
		HomeDir:    homeDir,
		GOOS:       "darwin",
		PluginDir:  pluginDir,
		HTTPClient: srv.Client(),
		Lang:       i18n.LangZH,
		ServiceDeps: ServiceDeps{
			GOOS:       "darwin",
			HomeDir:    homeDir,
			DataDir:    dataDir,
			ConfigPath: cfgPath,
			UID:        501,
			RunCmd: func(_ context.Context, name string, args ...string) (string, error) {
				return "", errors.New("not loaded")
			},
		},
	})

	var buf bytes.Buffer
	report.RenderText(&buf)
	rendered := buf.String()

	// Default behavior (RedactEmails: false): shows plaintext email, still NEVER leaks device token.
	if !strings.Contains(rendered, "alice@gmail.com") {
		t.Fatalf("expected plaintext email alice@gmail.com in default doctor output:\n%s", rendered)
	}
	if strings.Contains(rendered, "a***@gmail.com") {
		t.Fatalf("did not expect redacted email in default doctor output:\n%s", rendered)
	}
	if strings.Contains(rendered, "agy_dev_supersecret_token") {
		t.Fatalf("doctor output leaked device token:\n%s", rendered)
	}
	// Concise default output hides internal check IDs and raw filesystem paths.
	if strings.Contains(rendered, "client_ide") || strings.Contains(rendered, "client_t3") || strings.Contains(rendered, appStoragePath) {
		t.Fatalf("default doctor output should hide internal IDs and raw paths:\n%s", rendered)
	}
	for _, want := range []string{"配置与账号认证", "同步与本地队列", "后台服务", "插件与日志", "Antigravity IDE", "T3 Code", "待处理项"} {
		if !strings.Contains(rendered, want) {
			t.Fatalf("default doctor output missing %q:\n%s", want, rendered)
		}
	}

	// English doctor report includes all 4 English sections and plain-language advice.
	enReport := RunDoctor(context.Background(), DoctorOptions{
		ConfigPath: cfgPath,
		DataDir:    dataDir,
		HomeDir:    homeDir,
		GOOS:       "darwin",
		PluginDir:  pluginDir,
		HTTPClient: srv.Client(),
		Lang:       i18n.LangEN,
		ServiceDeps: ServiceDeps{
			GOOS:       "darwin",
			HomeDir:    homeDir,
			DataDir:    dataDir,
			ConfigPath: cfgPath,
			UID:        501,
			RunCmd: func(_ context.Context, name string, args ...string) (string, error) {
				return "", errors.New("not loaded")
			},
		},
	})
	var enBuf bytes.Buffer
	enReport.RenderText(&enBuf)
	enRendered := enBuf.String()
	for _, want := range []string{"Config & Auth", "Sync & Spool", "Background Service", "Plugin & Logs", "Recommended Actions"} {
		if !strings.Contains(enRendered, want) {
			t.Fatalf("English doctor output missing %q:\n%s", want, enRendered)
		}
	}

	// Verbose output includes config path and raw detail lines, showing plaintext email and zero token leak.
	var verboseBuf bytes.Buffer
	report.RenderTextVerbose(&verboseBuf, true)
	verboseRendered := verboseBuf.String()
	if strings.Contains(verboseRendered, "agy_dev_supersecret_token") {
		t.Fatalf("verbose doctor output leaked device token:\n%s", verboseRendered)
	}
	if !strings.Contains(verboseRendered, "alice@gmail.com") {
		t.Fatalf("expected plaintext email in default verbose doctor output:\n%s", verboseRendered)
	}
	if !strings.Contains(verboseRendered, cfgPath) || !strings.Contains(verboseRendered, appStoragePath) || !strings.Contains(verboseRendered, "HasFileTokenStorageEnv=false") {
		t.Fatalf("verbose doctor output missing expected diagnostic details:\n%s", verboseRendered)
	}
	jsonBytes, err := json.Marshal(report)
	if err != nil {
		t.Fatalf("marshal default doctor report: %v", err)
	}
	jsonRendered := string(jsonBytes)
	if !strings.Contains(jsonRendered, "alice@gmail.com") || strings.Contains(jsonRendered, "agy_dev_supersecret_token") {
		t.Fatalf("unexpected default doctor JSON output:\n%s", jsonRendered)
	}

	// Redacted mode (RedactEmails: true): masks emails across text, verbose text, and JSON output, and never leaks tokens.
	redactedReport := RunDoctor(context.Background(), DoctorOptions{
		ConfigPath:   cfgPath,
		DataDir:      dataDir,
		HomeDir:      homeDir,
		GOOS:         "darwin",
		PluginDir:    pluginDir,
		HTTPClient:   srv.Client(),
		RedactEmails: true,
		ServiceDeps: ServiceDeps{
			GOOS:       "darwin",
			HomeDir:    homeDir,
			DataDir:    dataDir,
			ConfigPath: cfgPath,
			UID:        501,
			RunCmd: func(_ context.Context, name string, args ...string) (string, error) {
				return "", errors.New("not loaded")
			},
		},
	})
	var redactedBuf bytes.Buffer
	redactedReport.RenderText(&redactedBuf)
	redactedText := redactedBuf.String()
	if strings.Contains(redactedText, "alice@gmail.com") || strings.Contains(redactedText, "agy_dev_supersecret_token") {
		t.Fatalf("redacted doctor text output leaked plaintext email or token:\n%s", redactedText)
	}
	if !strings.Contains(redactedText, "a***@gmail.com") {
		t.Fatalf("expected redacted email a***@gmail.com in redacted doctor text output:\n%s", redactedText)
	}
	var redactedVerboseBuf bytes.Buffer
	redactedReport.RenderTextVerbose(&redactedVerboseBuf, true)
	redactedVerbose := redactedVerboseBuf.String()
	if strings.Contains(redactedVerbose, "alice@gmail.com") || strings.Contains(redactedVerbose, "agy_dev_supersecret_token") || strings.Contains(redactedVerbose, homeDir) {
		t.Fatalf("redacted verbose doctor output leaked plaintext email, home path, or token:\n%s", redactedVerbose)
	}
	if !strings.Contains(redactedVerbose, "a***@gmail.com") {
		t.Fatalf("expected redacted email in redacted verbose doctor output:\n%s", redactedVerbose)
	}
	redactedJSONBytes, err := json.Marshal(redactedReport)
	if err != nil {
		t.Fatalf("marshal redacted doctor report: %v", err)
	}
	redactedJSON := string(redactedJSONBytes)
	if strings.Contains(redactedJSON, "alice@gmail.com") || strings.Contains(redactedJSON, "agy_dev_supersecret_token") || strings.Contains(redactedJSON, homeDir) {
		t.Fatalf("redacted doctor JSON output leaked plaintext email, home path, or token:\n%s", redactedJSON)
	}
	if !strings.Contains(redactedJSON, "a***@gmail.com") {
		t.Fatalf("expected redacted email in redacted doctor JSON output:\n%s", redactedJSON)
	}

	checkMap := make(map[string]DoctorCheck)
	for _, c := range report.Checks {
		checkMap[c.Name] = c
	}

	if checkMap["config"].Status != "ok" {
		t.Fatalf("expected config ok, got %+v", checkMap["config"])
	}
	if checkMap["client_ide"].Status != "warn" || !strings.Contains(checkMap["client_ide"].FixHint, "install-plugin") {
		t.Fatalf("expected client_ide warn recommending install-plugin when App+IDE exist without plugin, got %+v", checkMap["client_ide"])
	}
	if checkMap["client_cli"].Status != "warn" ||
		!strings.Contains(checkMap["client_cli"].FixHint, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1") ||
		!strings.Contains(checkMap["client_cli"].FixHint, "trust --cli") {
		t.Fatalf("expected client_cli warn with both options, got %+v", checkMap["client_cli"])
	}
	if checkMap["client_t3"].Status != "warn" ||
		!strings.Contains(checkMap["client_t3"].Detail, "HasFileTokenStorageEnv=false") ||
		!strings.Contains(checkMap["client_t3"].FixHint, "trust --t3 backup-pool") {
		t.Fatalf("expected client_t3 warn with HasFileTokenStorageEnv and trust --t3 hint, got %+v", checkMap["client_t3"])
	}
	if checkMap["hub"].Status != "ok" || !strings.Contains(checkMap["hub"].Summary, "spool_pending=1") || !strings.Contains(checkMap["hub"].Summary, "2026-12-08T07:30:00Z") {
		t.Fatalf("expected hub ok with spool_pending=1 and watermark, got %+v", checkMap["hub"])
	}

	// Verify RunDoctor did NOT mutate/rewrite/quarantine the corrupt spool file.
	spoolAfter, err := os.ReadFile(spoolFile)
	if err != nil {
		t.Fatal(err)
	}
	if string(spoolAfter) != string(spoolBefore) {
		t.Fatalf("RunDoctor MUST be strictly read-only and never rewrite spool files")
	}
	if _, statErr := os.Stat(filepath.Join(dataDir, "spool", "quarantine")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("RunDoctor MUST NOT quarantine spool lines, statErr=%v", statErr)
	}
}

func TestSafetyGuards_PurgePluginAndEscaping(t *testing.T) {
	// 1. ValidateSafePurgeDir MUST reject /, $HOME, non-config.json, and non-marker folders.
	if _, err := ValidateSafePurgeDir("/config.json"); err == nil {
		t.Fatalf("expected root purge to be rejected")
	}
	homeDir := t.TempDir()
	t.Setenv("HOME", homeDir)
	t.Setenv("USERPROFILE", homeDir)
	homeCfg := filepath.Join(homeDir, "config.json")
	if err := os.WriteFile(homeCfg, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ValidateSafePurgeDir(homeCfg); err == nil {
		t.Fatalf("expected $HOME purge to be rejected")
	}
	wrongName := filepath.Join(homeDir, ".agy-fairshare", "other.json")
	if _, err := ValidateSafePurgeDir(wrongName); err == nil {
		t.Fatalf("expected non-config.json purge to be rejected")
	}
	emptyDir := filepath.Join(homeDir, "random-dir")
	if err := os.MkdirAll(emptyDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := ValidateSafePurgeDir(filepath.Join(emptyDir, "config.json")); err == nil {
		t.Fatalf("expected folder without agy-fairshare marker files to be rejected")
	}

	// 2. UninstallPlugin MUST reject /, $HOME, and arbitrary folders lacking agy-fairshare plugin.json.
	if _, err := UninstallPlugin("/"); err == nil {
		t.Fatalf("expected UninstallPlugin('/') to be rejected")
	}
	if _, err := UninstallPlugin(homeDir); err == nil {
		t.Fatalf("expected UninstallPlugin($HOME) to be rejected")
	}
	if _, err := UninstallPlugin(emptyDir); err == nil {
		t.Fatalf("expected UninstallPlugin on arbitrary dir to be rejected")
	}
	if _, err := os.Stat(emptyDir); err != nil {
		t.Fatalf("arbitrary dir must remain untouched after rejected UninstallPlugin: %v", err)
	}

	// 3. quoteSystemdArg escapes % specifiers cleanly.
	if got := quoteSystemdArg("/home/user%u/my dir/bin"); got != `"/home/user%%u/my dir/bin"` {
		t.Fatalf("expected %% specifier escaped in systemd arg, got %q", got)
	}

	// 4. Windows schtasks /TR preserves non-ASCII paths verbatim (never Go %q \uXXXX).
	nonASCIIHome := filepath.Join(t.TempDir(), "张三")
	winData := filepath.Join(nonASCIIHome, ".agy-fairshare")
	var capturedTR string
	winMgr := NewServiceManager(ServiceDeps{
		GOOS:       "windows",
		HomeDir:    nonASCIIHome,
		DataDir:    winData,
		ConfigPath: filepath.Join(winData, "config.json"),
		BinaryPath: filepath.Join(nonASCIIHome, "agy-fairshare.exe"),
		RunCmd: func(_ context.Context, name string, args ...string) (string, error) {
			if name == "schtasks" && len(args) > 0 && args[0] == "/Create" {
				for i := 0; i < len(args)-1; i++ {
					if args[i] == "/TR" {
						capturedTR = args[i+1]
					}
				}
			}
			return "", nil
		},
	})
	if _, err := winMgr.Install(context.Background()); err != nil {
		t.Fatalf("windows non-ASCII Install failed: %v", err)
	}
	if strings.Contains(capturedTR, `\u`) || !strings.Contains(capturedTR, "张三") {
		t.Fatalf("expected raw UTF-8 Windows path without Go \\u escaping, got %q", capturedTR)
	}

	// 5. ValidateSafePurgeDir MUST reject unrelated config.json without collector structure.
	unrelatedDir := filepath.Join(t.TempDir(), "unrelated-project")
	if err := os.MkdirAll(unrelatedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	unrelatedCfg := filepath.Join(unrelatedDir, "config.json")
	if err := os.WriteFile(unrelatedCfg, []byte(`{"unrelated": true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ValidateSafePurgeDir(unrelatedCfg); err == nil {
		t.Fatalf("expected ValidateSafePurgeDir to reject unrelated config.json")
	}
	// Bare device_id + schema_version (no hub_url) or groups entry missing hub_url MUST be rejected.
	for _, badJSON := range []string{
		`{"schema_version": "2.1.0"}`,
		`{"device_id": "sensor-1", "schema_version": "1"}`,
		`{"schema_version": "2.1.0", "groups": [{"device_id": "sensor-1"}]}`,
	} {
		if err := os.WriteFile(unrelatedCfg, []byte(badJSON), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := ValidateSafePurgeDir(unrelatedCfg); err == nil {
			t.Fatalf("expected ValidateSafePurgeDir to reject %s", badJSON)
		}
	}
	// Real collector DeviceConfig MUST be accepted.
	if err := os.WriteFile(unrelatedCfg, []byte(`{"schema_version":"2.1.0","groups":[{"group_id":"home","hub_url":"https://hub.example.com","device_id":"mac-1"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if gotDir, err := ValidateSafePurgeDir(unrelatedCfg); err != nil || gotDir != unrelatedDir {
		t.Fatalf("expected valid collector config.json accepted, got dir=%q err=%v", gotDir, err)
	}
}

func TestWindowsPIDVerification_RejectsUnrelatedExecutable(t *testing.T) {
	if got := parseTasklistCSVPIDs(`"my-agy-fairshare-notes.exe","9123","Console","1","12,000 K"`, "agy-fairshare.exe"); len(got) != 0 {
		t.Fatalf("expected unrelated executable my-agy-fairshare-notes.exe to be rejected, got PIDs=%v", got)
	}
	if got := parseTasklistCSVPIDs(`"AGY-FAIRSHARE.EXE","9124","Console","1","12,000 K"`, "agy-fairshare.exe"); len(got) != 1 || got[0] != 9124 {
		t.Fatalf("expected case-insensitive exact match for AGY-FAIRSHARE.EXE, got %v", got)
	}

	homeDir := t.TempDir()
	dataDir := filepath.Join(homeDir, ".agy-fairshare")
	if err := os.MkdirAll(filepath.Join(dataDir, "state"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "state", "collector.pid"), []byte("9123\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var taskkillCalled bool
	mgr := NewServiceManager(ServiceDeps{
		GOOS:       "windows",
		HomeDir:    homeDir,
		DataDir:    dataDir,
		ConfigPath: filepath.Join(dataDir, "config.json"),
		BinaryPath: `C:\Users\alice\agy-fairshare.exe`,
		RunCmd: func(_ context.Context, name string, args ...string) (string, error) {
			if name == "tasklist" {
				return `"my-agy-fairshare-notes.exe","9123","Console","1","12,000 K"`, nil
			}
			if name == "taskkill" {
				taskkillCalled = true
			}
			return "", nil
		},
	})
	if killed := mgr.killWindowsCollectorProcesses(context.Background()); killed != 0 || taskkillCalled {
		t.Fatalf("MUST NOT taskkill unrelated executable (killed=%d taskkillCalled=%v)", killed, taskkillCalled)
	}
}

func TestStatusLinux_IsEnabledSeparateFromUnitFile(t *testing.T) {
	homeDir := t.TempDir()
	dataDir := filepath.Join(homeDir, ".agy-fairshare")
	mgr := NewServiceManager(ServiceDeps{
		GOOS:       "linux",
		HomeDir:    homeDir,
		DataDir:    dataDir,
		ConfigPath: filepath.Join(dataDir, "config.json"),
		BinaryPath: "/usr/local/bin/agy-fairshare",
		RunCmd: func(_ context.Context, name string, args ...string) (string, error) {
			joined := strings.Join(args, " ")
			if strings.Contains(joined, "is-enabled") {
				return "disabled\n", errors.New("exit 1")
			}
			if strings.Contains(joined, "is-active") {
				return "inactive\n", errors.New("exit 3")
			}
			return "", nil
		},
	})
	if err := os.MkdirAll(filepath.Dir(mgr.UnitPath()), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(mgr.UnitPath(), []byte("[Unit]\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	st := mgr.Status(context.Background())
	if !st.Installed {
		t.Fatalf("expected Installed=true when unit file exists")
	}
	if st.Enabled {
		t.Fatalf("expected Enabled=false when systemctl is-enabled returns disabled")
	}
}

func TestBuildWindowsHookScript_DisablesDelayedExpansionForExclamationPaths(t *testing.T) {
	script := buildWindowsHookScript(`C:\Users\Alice!\bin\agy-fairshare.exe`, `C:\Custom!\config.json`)
	if !strings.Contains(script, "setlocal DisableDelayedExpansion\r\n") {
		t.Fatalf("expected setlocal DisableDelayedExpansion in Windows .cmd hook script:\n%s", script)
	}
	if !strings.Contains(script, `C:\Custom!\config.json`) {
		t.Fatalf("expected ! path preserved verbatim in Windows hook script:\n%s", script)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func TestDoctorRedact_CustomDirProxiesAndT3EmailLabel(t *testing.T) {
	homeDir := t.TempDir()
	// Custom directory strictly OUTSIDE $HOME.
	customParent := t.TempDir()
	customDir := filepath.Join(customParent, "custom-dir")
	if err := os.MkdirAll(filepath.Join(customDir, "logs"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(customDir, "logs", "collector.log"), []byte("ok\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(customDir, "config.json")

	// T3 instance whose DisplayName & InstanceID contain an email address.
	t3Userdata := filepath.Join(customParent, "t3-userdata")
	if err := os.MkdirAll(t3Userdata, 0o755); err != nil {
		t.Fatal(err)
	}
	settingsJSON := `{
  "providerInstances": {
    "alice@corp.com": { "driver": "antigravity", "enabled": true, "displayName": "Work Profile alice@corp.com" }
  }
}`
	if err := os.WriteFile(filepath.Join(t3Userdata, "settings.json"), []byte(settingsJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256([]byte("alice@corp.com"))
	t3TokPath := filepath.Join(t3Userdata, "providers", "antigravity", hex.EncodeToString(sum[:]), "antigravity-acp", "antigravity-oauth-token")
	if err := os.MkdirAll(filepath.Dir(t3TokPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(t3TokPath, []byte(`{"id_token_email":"alice@corp.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		T3AutoDiscovery: config.T3AutoDiscoveryConfig{
			Enabled:     true,
			UserdataDir: t3Userdata,
			CachesDir:   filepath.Join(customParent, "t3-caches"),
		},
		Groups: []config.GroupBinding{
			{
				GroupID:        "home-ultra",
				HubURL:         "https://hub.corp.example.com",
				UserID:         "alice",
				DeviceID:       "alice-mac",
				EnrolledAt:     "2026-12-08T01:00:00Z",
				StateCachePath: filepath.Join(customDir, "state", "quota-home-ultra.json"),
				AccountFilter: config.AccountFilter{
					Enabled:              true,
					FamilyEmails:         []string{"alice@corp.com"},
					IgnoreGcpTosAccounts: true,
				},
			},
			{
				GroupID:        "lab-ip",
				HubURL:         "https://10.0.0.5:8787",
				UserID:         "alice",
				DeviceID:       "alice-mac",
				EnrolledAt:     "2026-12-08T01:00:00Z",
				StateCachePath: filepath.Join(customDir, "state", "quota-lab-ip.json"),
				AccountFilter: config.AccountFilter{
					Enabled:              true,
					FamilyEmails:         []string{"alice@corp.com"},
					IgnoreGcpTosAccounts: true,
				},
			},
		},
	}
	if err := config.SaveConfig(cfgPath, cfg); err != nil {
		t.Fatal(err)
	}
	tokens := &config.TokenStore{Tokens: map[string]string{
		config.BindingKey("https://hub.corp.example.com", "home-ultra"): "agy_dev_secret_1",
		config.BindingKey("https://10.0.0.5:8787", "lab-ip"):            "agy_dev_secret_2",
	}}
	if err := config.SaveTokens(config.TokensPathForConfig(cfgPath), tokens); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name     string
		proxyEnv string
		badToks  []string
	}{
		{
			name:     "hostname_proxy",
			proxyEnv: "http://proxy.corp.local:8080",
			badToks:  []string{"custom-dir", customDir, cfgPath, "proxy.corp.local", "8080", "hub.corp.example.com", "10.0.0.5", "8787", "alice@corp.com", "agy_dev_secret"},
		},
		{
			name:     "ip_proxy",
			proxyEnv: "http://10.0.0.5:3128",
			badToks:  []string{"custom-dir", customDir, cfgPath, "10.0.0.5", "3128", "hub.corp.example.com", "8787", "alice@corp.com", "agy_dev_secret"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("HTTPS_PROXY", tc.proxyEnv)
			t.Setenv("HTTP_PROXY", tc.proxyEnv)
			t.Setenv("NO_PROXY", "")

			httpClient := &http.Client{
				Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
					return &http.Response{
						StatusCode: http.StatusOK,
						Body:       io.NopCloser(strings.NewReader(`{"ok":true,"version":"2.1.0"}`)),
						Header:     make(http.Header),
					}, nil
				}),
			}

			for _, lang := range []i18n.Lang{i18n.LangEN, i18n.LangZH} {
				rep := RunDoctor(context.Background(), DoctorOptions{
					ConfigPath:   cfgPath,
					DataDir:      customDir,
					HomeDir:      homeDir,
					GOOS:         "darwin",
					HTTPClient:   httpClient,
					RedactEmails: true,
					Lang:         lang,
					ServiceDeps: ServiceDeps{
						GOOS:       "darwin",
						HomeDir:    homeDir,
						DataDir:    customDir,
						ConfigPath: cfgPath,
						RunCmd: func(_ context.Context, _ string, _ ...string) (string, error) {
							return "not loaded", errors.New("exit 1")
						},
					},
				})

				var textBuf bytes.Buffer
				rep.RenderTextVerbose(&textBuf, true)
				jsonBytes, err := json.Marshal(rep)
				if err != nil {
					t.Fatal(err)
				}
				var decoded DoctorReport
				if err := json.Unmarshal(jsonBytes, &decoded); err != nil {
					t.Fatal(err)
				}
				for _, out := range []string{textBuf.String(), string(jsonBytes)} {
					for _, bad := range tc.badToks {
						if strings.Contains(out, bad) {
							t.Fatalf("lang=%s leaked %q in doctor --redact output:\n%s", lang, bad, out)
						}
					}
					if !strings.Contains(out, "a***@corp.com") {
						t.Fatalf("lang=%s expected redacted email a***@corp.com in output:\n%s", lang, out)
					}
				}
				if !strings.Contains(textBuf.String(), "<redacted>") {
					t.Fatalf("lang=%s expected <redacted> URL placeholder in text:\n%s", lang, textBuf.String())
				}
				var hubDetail string
				for _, c := range decoded.Checks {
					if c.Name == "hub" {
						hubDetail = c.Detail
					}
				}
				if !strings.Contains(hubDetail, "https://<redacted>") || !strings.Contains(hubDetail, "http://<redacted>") {
					t.Fatalf("lang=%s expected redacted Hub and proxy URLs in decoded JSON hub detail, got %q", lang, hubDetail)
				}
			}
		})
	}
}

func TestDoctor_ConfigProxyLabelsAndRedaction(t *testing.T) {
	homeDir := t.TempDir()
	dataDir := filepath.Join(homeDir, ".agy-fairshare")
	if err := os.MkdirAll(filepath.Join(dataDir, "logs"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "logs", "collector.log"), []byte("ok\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(dataDir, "config.json")

	// Ensure env vars don't interfere with config proxy resolution.
	for _, k := range []string{"HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"} {
		t.Setenv(k, "")
	}

	httpClient := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			return &http.Response{
				StatusCode: http.StatusOK,
				Body:       io.NopCloser(strings.NewReader(`{"ok":true,"version":"2.1.0"}`)),
				Header:     make(http.Header),
			}, nil
		}),
	}

	runWithProxy := func(proxyURL string, redact bool) DoctorReport {
		cfg := &config.DeviceConfig{
			SchemaVersion: model.SchemaVersion,
			OS:            "macos",
			ProxyURL:      proxyURL,
			Groups: []config.GroupBinding{
				{
					GroupID:        "home-ultra",
					HubURL:         "https://hub.corp.example.com",
					UserID:         "alice",
					DeviceID:       "alice-mac",
					EnrolledAt:     "2026-12-08T01:00:00Z",
					StateCachePath: filepath.Join(dataDir, "state", "quota-home-ultra.json"),
					AccountFilter: config.AccountFilter{
						Enabled:              true,
						FamilyEmails:         []string{"alice@gmail.com"},
						IgnoreGcpTosAccounts: true,
					},
				},
			},
		}
		if err := config.SaveConfig(cfgPath, cfg); err != nil {
			t.Fatal(err)
		}
		tokens := &config.TokenStore{Tokens: map[string]string{
			config.BindingKey("https://hub.corp.example.com", "home-ultra"): "agy_dev_secret_proxy_test",
		}}
		if err := config.SaveTokens(config.TokensPathForConfig(cfgPath), tokens); err != nil {
			t.Fatal(err)
		}
		return RunDoctor(context.Background(), DoctorOptions{
			ConfigPath:   cfgPath,
			DataDir:      dataDir,
			HomeDir:      homeDir,
			GOOS:         "darwin",
			HTTPClient:   httpClient,
			RedactEmails: redact,
			Lang:         i18n.LangEN,
			ServiceDeps: ServiceDeps{
				GOOS:       "darwin",
				HomeDir:    homeDir,
				DataDir:    dataDir,
				ConfigPath: cfgPath,
				RunCmd: func(_ context.Context, _ string, _ ...string) (string, error) {
					return "not loaded", errors.New("exit 1")
				},
			},
		})
	}

	findHubDetail := func(rep DoctorReport) string {
		for _, c := range rep.Checks {
			if c.Name == "hub" {
				return c.Detail
			}
		}
		return ""
	}

	// 1. config:direct
	repDirect := runWithProxy("direct", false)
	if detail := findHubDetail(repDirect); !strings.Contains(detail, "proxy=config:direct") {
		t.Fatalf("expected proxy=config:direct in hub detail, got %q", detail)
	}
	repDirectRedact := runWithProxy("direct", true)
	if detail := findHubDetail(repDirectRedact); !strings.Contains(detail, "proxy=config:direct") {
		t.Fatalf("expected proxy=config:direct in redacted hub detail, got %q", detail)
	}

	// 2. Explicit config proxy with userinfo -> userinfo ALWAYS stripped even without --redact, host redacted with --redact.
	repHTTP := runWithProxy("http://proxyuser:supersecret@proxy.corp.local:8080", false)
	detailHTTP := findHubDetail(repHTTP)
	if !strings.Contains(detailHTTP, "proxy=config:http://proxy.corp.local:8080") {
		t.Fatalf("expected proxy=config:http://proxy.corp.local:8080, got %q", detailHTTP)
	}
	if strings.Contains(detailHTTP, "proxyuser") || strings.Contains(detailHTTP, "supersecret") {
		t.Fatalf("doctor leaked proxy credentials in non-redact output: %q", detailHTTP)
	}

	repHTTPRedact := runWithProxy("http://proxyuser:supersecret@proxy.corp.local:8080", true)
	detailHTTPRedact := findHubDetail(repHTTPRedact)
	if !strings.Contains(detailHTTPRedact, "proxy=config:http://<redacted>") {
		t.Fatalf("expected proxy=config:http://<redacted>, got %q", detailHTTPRedact)
	}
	for _, leak := range []string{"proxy.corp.local", "8080", "proxyuser", "supersecret", "hub.corp.example.com"} {
		if strings.Contains(detailHTTPRedact, leak) {
			t.Fatalf("doctor --redact leaked %q in hub detail: %q", leak, detailHTTPRedact)
		}
	}

	// 3. socks5h config proxy with --redact
	repSocksRedact := runWithProxy("socks5h://socksuser:sockspass@socks.corp.local:1080", true)
	detailSocksRedact := findHubDetail(repSocksRedact)
	if !strings.Contains(detailSocksRedact, "proxy=config:socks5h://<redacted>") {
		t.Fatalf("expected proxy=config:socks5h://<redacted>, got %q", detailSocksRedact)
	}
	for _, leak := range []string{"socks.corp.local", "1080", "socksuser", "sockspass"} {
		if strings.Contains(detailSocksRedact, leak) {
			t.Fatalf("doctor --redact leaked %q in socks5h hub detail: %q", leak, detailSocksRedact)
		}
	}
}

func TestDoctorRedact_MalformedAndSocksProxyCredentials(t *testing.T) {
	// 1. Direct unit checks for fail-closed redactHubURL.
	for _, tc := range []struct {
		raw  string
		want string
	}{
		{raw: "http://bob:S3cret@host:notaport", want: "http://<redacted>"},
		{raw: "http://bob:S3cret-9k2yq1xw@corp-proxy.example:8080 ", want: "http://<redacted>"},
		{raw: "socks://bob:S3cret@proxy.example:1080", want: "socks://<redacted>"},
		{raw: "http://bob:S3cret@", want: "http://<redacted>"},
		{raw: "//bob:S3cret@host:8080", want: "<redacted>"},
		{raw: "not-a-url-bob:S3cret", want: "<redacted>"},
	} {
		if got := redactHubURL(tc.raw); got != tc.want {
			t.Fatalf("redactHubURL(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}

	homeDir := t.TempDir()
	dataDir := filepath.Join(homeDir, ".agy-fairshare")
	if err := os.MkdirAll(filepath.Join(dataDir, "logs"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, "logs", "collector.log"), []byte("ok\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(dataDir, "config.json")

	for _, k := range []string{"HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"} {
		t.Setenv(k, "")
	}

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		Groups: []config.GroupBinding{
			{
				GroupID:        "home-ultra",
				HubURL:         "https://hub.corp.example.com",
				UserID:         "alice",
				DeviceID:       "alice-mac",
				EnrolledAt:     "2026-12-08T01:00:00Z",
				StateCachePath: filepath.Join(dataDir, "state", "quota-home-ultra.json"),
				AccountFilter: config.AccountFilter{
					Enabled:              true,
					FamilyEmails:         []string{"alice@gmail.com"},
					IgnoreGcpTosAccounts: true,
				},
			},
		},
	}
	if err := config.SaveConfig(cfgPath, cfg); err != nil {
		t.Fatal(err)
	}
	tokens := &config.TokenStore{Tokens: map[string]string{
		config.BindingKey("https://hub.corp.example.com", "home-ultra"): "agy_dev_secret_malformed_proxy",
	}}
	if err := config.SaveTokens(config.TokensPathForConfig(cfgPath), tokens); err != nil {
		t.Fatal(err)
	}

	assertNoSecretLeak := func(t *testing.T, rep DoctorReport) {
		t.Helper()
		var textBuf bytes.Buffer
		rep.RenderText(&textBuf)
		var verboseBuf bytes.Buffer
		rep.RenderTextVerbose(&verboseBuf, true)
		jsonBytes, err := json.Marshal(rep)
		if err != nil {
			t.Fatal(err)
		}
		badToks := []string{"bob", "S3cret", "S3cret-9k2yq1xw", "proxy.example", "corp-proxy.example", "hub.corp.example.com"}
		for _, c := range rep.Checks {
			for _, field := range []string{c.Summary, c.Detail, c.FixHint} {
				for _, bad := range badToks {
					if strings.Contains(field, bad) {
						t.Fatalf("doctor --redact leaked %q in check %s (%q)", bad, c.Name, field)
					}
				}
			}
		}
		for _, out := range []string{textBuf.String(), verboseBuf.String(), string(jsonBytes)} {
			for _, bad := range badToks {
				if strings.Contains(out, bad) {
					t.Fatalf("doctor --redact leaked %q in output:\n%s", bad, out)
				}
			}
		}
	}

	svcDeps := ServiceDeps{
		GOOS:       "darwin",
		HomeDir:    homeDir,
		DataDir:    dataDir,
		ConfigPath: cfgPath,
		RunCmd: func(_ context.Context, _ string, _ ...string) (string, error) {
			return "not loaded", errors.New("exit 1")
		},
	}

	// 2. Real client path with malformed credential-bearing HTTPS_PROXY (fails in proxy resolver without network IO).
	t.Run("real_client_malformed_HTTPS_PROXY", func(t *testing.T) {
		t.Setenv("HTTPS_PROXY", "http://bob:S3cret@host:notaport")
		rep := RunDoctor(context.Background(), DoctorOptions{
			ConfigPath:   cfgPath,
			DataDir:      dataDir,
			HomeDir:      homeDir,
			GOOS:         "darwin",
			RedactEmails: true,
			Lang:         i18n.LangEN,
			ServiceDeps:  svcDeps,
		})
		assertNoSecretLeak(t, rep)
	})

	// 3. socks:// credential-bearing proxy + transport error echoing raw malformed and socks:// URLs.
	t.Run("socks_scheme_and_transport_error_with_credentials", func(t *testing.T) {
		t.Setenv("HTTPS_PROXY", "socks://bob:S3cret@proxy.example:1080")
		errClient := &http.Client{
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				return nil, errors.New(`proxyconnect tcp: socks://bob:S3cret@proxy.example:1080; bad="http://bob:S3cret-9k2yq1xw@corp-proxy.example:8080 "; fallback="ftp://bob:S3cret@proxy.example:21"`)
			}),
		}
		rep := RunDoctor(context.Background(), DoctorOptions{
			ConfigPath:   cfgPath,
			DataDir:      dataDir,
			HomeDir:      homeDir,
			GOOS:         "darwin",
			HTTPClient:   errClient,
			RedactEmails: true,
			Lang:         i18n.LangEN,
			ServiceDeps:  svcDeps,
		})
		assertNoSecretLeak(t, rep)
	})
}
