package cli

import (
	"bufio"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/lifecycle"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/syncer"
)

// Version defaults to model.DefaultAgentVersion and is populated from main.Version.
var Version = model.DefaultAgentVersion

// newClientFunc constructs the Hub client (production strictly enforces https://;
// unit tests in package cli may override this to attach a test TLS/loopback client).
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

// Run executes the CLI with an empty stdin reader.
func Run(args []string, stdout, stderr io.Writer) int {
	return RunWithStdin(args, strings.NewReader(""), stdout, stderr)
}

// RunWithStdin executes the CLI with the provided stdin, stdout, and stderr streams.
func RunWithStdin(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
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
	fmt.Fprintln(w, "  agy-fairshare enroll           --hub <url> --code <code> [--device-id <id>] [--non-interactive] [--trust-cli] [--config <path>]")
	fmt.Fprintln(w, "  agy-fairshare install-plugin   [--plugin-dir <dir>] [--config <path>]")
	fmt.Fprintln(w, "  agy-fairshare uninstall-plugin [--plugin-dir <dir>] [--config <path>]")
	fmt.Fprintln(w, "  agy-fairshare service          <install|uninstall|start|stop|restart|status|logs> [--config <path>] [-n <lines>]")
	fmt.Fprintln(w, "  agy-fairshare doctor           [--config <path>] [--redact] [--verbose|-v] [--json]")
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
