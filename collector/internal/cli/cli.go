package cli

import (
	"bufio"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/i18n"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/lifecycle"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/syncer"
)

// Version defaults to model.DefaultAgentVersion and is populated from main.Version.
var Version = model.DefaultAgentVersion

// nowFunc provides the current clock (overridable in unit tests).
var nowFunc = time.Now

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
	flagLang, rest, errMsg := extractLangFlag(args)
	if len(rest) == 0 {
		printUsage(stderr, resolveLang(flagLang, ""))
		return 2
	}

	if rest[0] == "hook" {
		return cmdHook(rest[1:], stdin, stdout, stderr)
	}

	if errMsg != "" {
		fmt.Fprintln(stderr, errMsg)
		return 2
	}

	switch rest[0] {
	case "enroll":
		return cmdEnroll(rest[1:], flagLang, stdin, stdout, stderr)
	case "run":
		return cmdRun(rest[1:], flagLang, stdout, stderr)
	case "status":
		return cmdStatus(rest[1:], flagLang, stdout, stderr)
	case "backfill":
		return cmdBackfill(rest[1:], flagLang, stdout, stderr)
	case "install-plugin":
		return cmdInstallPlugin(rest[1:], flagLang, stdout, stderr)
	case "uninstall-plugin":
		return cmdUninstallPlugin(rest[1:], flagLang, stdout, stderr)
	case "service":
		return cmdService(rest[1:], flagLang, stdout, stderr)
	case "proxy":
		return cmdProxy(rest[1:], flagLang, stdout, stderr)
	case "doctor":
		return cmdDoctor(rest[1:], flagLang, stdout, stderr)
	case "trust":
		return cmdTrust(rest[1:], flagLang, stdout, stderr)
	case "uninstall":
		return cmdUninstall(rest[1:], flagLang, stdin, stdout, stderr)
	case "version", "-v", "--version":
		fmt.Fprintf(stdout, "agy-fairshare %s (%s/%s)\n", Version, config.NormalizeOS(runtime.GOOS), runtime.GOARCH)
		return 0
	case "help", "-h", "--help":
		printUsage(stdout, resolveLang(flagLang, extractConfigFlag(rest[1:])))
		return 0
	default:
		lang := resolveLang(flagLang, extractConfigFlag(rest[1:]))
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyErrUnknownSubcommand, rest[0]))
		fmt.Fprintln(stderr, "")
		printUsage(stderr, lang)
		return 2
	}
}

func flagTakesSeparateValue(arg string) bool {
	if !strings.HasPrefix(arg, "-") || strings.Contains(arg, "=") {
		return false
	}
	name := strings.TrimPrefix(strings.TrimPrefix(arg, "-"), "-")
	switch name {
	case "config", "group", "t3", "since", "days", "until", "source", "rollback",
		"plugin-dir", "hub", "code", "device-id", "email", "t3-instance", "n", "proxy":
		return true
	default:
		return false
	}
}

func extractLangFlag(args []string) (flagLang string, rest []string, errMsg string) {
	rest = make([]string, 0, len(args))
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			rest = append(rest, args[i:]...)
			break
		}
		if flagTakesSeparateValue(arg) {
			rest = append(rest, arg)
			if i+1 < len(args) {
				rest = append(rest, args[i+1])
				i++
			}
			continue
		}
		if arg == "--lang" || arg == "-lang" {
			if i+1 >= len(args) {
				if errMsg == "" {
					l := i18n.Detect("", "")
					errMsg = i18n.T(l, i18n.KeyErrMissingLangVal)
				}
				break
			}
			val := args[i+1]
			parsed, err := i18n.ParseFlagLang(val)
			if err != nil {
				if errMsg == "" {
					l := i18n.Detect("", "")
					errMsg = i18n.T(l, i18n.KeyErrInvalidLang, val)
				}
			} else {
				flagLang = string(parsed)
			}
			i++
			continue
		}
		if strings.HasPrefix(arg, "--lang=") || strings.HasPrefix(arg, "-lang=") {
			val := strings.SplitN(arg, "=", 2)[1]
			parsed, err := i18n.ParseFlagLang(val)
			if err != nil {
				if errMsg == "" {
					l := i18n.Detect("", "")
					errMsg = i18n.T(l, i18n.KeyErrInvalidLang, val)
				}
			} else {
				flagLang = string(parsed)
			}
			continue
		}
		rest = append(rest, arg)
	}
	return flagLang, rest, errMsg
}

func extractConfigFlag(args []string) string {
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			break
		}
		if (arg == "--config" || arg == "-config") && i+1 < len(args) {
			return args[i+1]
		}
		if strings.HasPrefix(arg, "--config=") || strings.HasPrefix(arg, "-config=") {
			return strings.SplitN(arg, "=", 2)[1]
		}
		if flagTakesSeparateValue(arg) && i+1 < len(args) {
			i++
		}
	}
	return ""
}

func resolveLang(flagLang, configFlag string) i18n.Lang {
	if _, ok := i18n.ParseLang(flagLang); ok {
		return i18n.Detect(flagLang, "")
	}
	if _, ok := i18n.ParseLang(os.Getenv("AGY_FAIRSHARE_LANG")); ok {
		return i18n.Detect("", "")
	}
	var configLang string
	if cfgPath, err := resolveConfigPath(configFlag); err == nil {
		if cfg, loadErr := config.LoadConfig(cfgPath); loadErr == nil && cfg != nil {
			configLang = cfg.Lang
		}
	}
	return i18n.Detect(flagLang, configLang)
}

func resolveLangWithConfig(flagLang string, cfg *config.DeviceConfig) i18n.Lang {
	configLang := ""
	if cfg != nil {
		configLang = cfg.Lang
	}
	return i18n.Detect(flagLang, configLang)
}

func printUsage(w io.Writer, lang i18n.Lang) {
	fmt.Fprintln(w, i18n.T(lang, i18n.KeyUsageHeader))
	fmt.Fprintln(w, "")
	fmt.Fprintln(w, i18n.T(lang, i18n.KeyUsageSubheader))
	fmt.Fprintln(w, "")
	fmt.Fprintln(w, i18n.T(lang, i18n.KeyUsageCommandsTitle))
	for _, k := range []i18n.Key{
		i18n.KeyUsageCmdEnroll,
		i18n.KeyUsageCmdStatus,
		i18n.KeyUsageCmdDoctor,
		i18n.KeyUsageCmdService,
		i18n.KeyUsageCmdProxy,
		i18n.KeyUsageCmdBackfill,
		i18n.KeyUsageCmdBackfillList,
		i18n.KeyUsageCmdBackfillRb,
		i18n.KeyUsageCmdTrust,
		i18n.KeyUsageCmdInstallPlugin,
		i18n.KeyUsageCmdUninstallPlug,
		i18n.KeyUsageCmdRun,
		i18n.KeyUsageCmdHook,
		i18n.KeyUsageCmdUninstall,
		i18n.KeyUsageCmdVersion,
	} {
		fmt.Fprintln(w, i18n.T(lang, k))
	}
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
