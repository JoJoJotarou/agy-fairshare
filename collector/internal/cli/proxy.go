package cli

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/i18n"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/syncer"
)

type proxyStatusJSON struct {
	ConfigPath string               `json:"config_path"`
	Mode       string               `json:"mode"` // "auto" | "direct" | "explicit" | "invalid"
	ProxyURL   string               `json:"proxy_url,omitempty"`
	Hubs       []proxyHubStatusJSON `json:"hubs"`
}

type proxyHubStatusJSON struct {
	HubURL   string `json:"hub_url"`
	Source   string `json:"source"`
	ProxyURL string `json:"proxy_url,omitempty"`
	Error    string `json:"error,omitempty"`
}

type proxyMutationJSON struct {
	Action      string `json:"action"` // "set" | "clear"
	ConfigPath  string `json:"config_path"`
	Mode        string `json:"mode"` // "auto" | "direct" | "explicit"
	ProxyURL    string `json:"proxy_url,omitempty"`
	RestartHint string `json:"restart_hint,omitempty"`
}

func splitProxyArgs(args []string) (flagArgs, posArgs []string) {
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			posArgs = append(posArgs, args[i+1:]...)
			break
		}
		if arg == "--config" || arg == "-config" {
			flagArgs = append(flagArgs, arg)
			if i+1 < len(args) {
				flagArgs = append(flagArgs, args[i+1])
				i++
			}
			continue
		}
		if strings.HasPrefix(arg, "-") {
			flagArgs = append(flagArgs, arg)
			continue
		}
		posArgs = append(posArgs, arg)
	}
	return flagArgs, posArgs
}

func cmdProxy(args []string, flagLang string, stdout, stderr io.Writer) int {
	flagArgs, posArgs := splitProxyArgs(args)

	fs := flag.NewFlagSet("proxy", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		configFlag string
		jsonOut    bool
	)
	fs.StringVar(&configFlag, "config", "", "Path to config.json")
	fs.BoolVar(&jsonOut, "json", false, "Output proxy configuration as JSON")

	if err := fs.Parse(flagArgs); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			lang := resolveLang(flagLang, configFlag)
			fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyProxyUsage))
			return 0
		}
		return 2
	}

	lang := resolveLang(flagLang, configFlag)

	action := "status"
	if len(posArgs) > 0 {
		action = strings.ToLower(strings.TrimSpace(posArgs[0]))
	}
	if action == "help" {
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyProxyUsage))
		return 0
	}

	switch action {
	case "status":
		if len(posArgs) > 1 {
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyProxyErrExtraArgs))
			return 2
		}
		return runProxyStatus(configFlag, flagLang, jsonOut, stdout, stderr)
	case "set":
		if len(posArgs) < 2 {
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyProxyErrSetRequiresVal))
			return 2
		}
		if len(posArgs) > 2 {
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyProxyErrExtraArgs))
			return 2
		}
		return runProxySet(posArgs[1], configFlag, flagLang, jsonOut, stdout, stderr)
	case "clear":
		if len(posArgs) > 1 {
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyProxyErrExtraArgs))
			return 2
		}
		return runProxyClear(configFlag, flagLang, jsonOut, stdout, stderr)
	default:
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyProxyErrUnknownAction, posArgs[0]))
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyProxyUsage))
		return 2
	}
}

func runProxyStatus(configFlag, flagLang string, jsonOut bool, stdout, stderr io.Writer) int {
	lang := resolveLang(flagLang, configFlag)
	cfgPath, err := resolveConfigPath(configFlag)
	if err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyErrPrefix, err))
		return 1
	}

	cfg, err := config.LoadConfig(cfgPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			cfg = &config.DeviceConfig{}
		} else {
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyErrLoadConfig, err))
			return 1
		}
	}
	lang = resolveLangWithConfig(flagLang, cfg)

	mode, redactedCfgProxy := classifyConfiguredProxy(cfg.ProxyURL)

	hubs := make([]proxyHubStatusJSON, 0, len(cfg.Groups))
	seenHubs := make(map[string]struct{}, len(cfg.Groups))
	for _, g := range cfg.Groups {
		hubURL := strings.TrimRight(strings.TrimSpace(g.HubURL), "/")
		if hubURL == "" {
			continue
		}
		if _, ok := seenHubs[hubURL]; ok {
			continue
		}
		seenHubs[hubURL] = struct{}{}

		entry := proxyHubStatusJSON{HubURL: hubURL}
		u, parseErr := url.Parse(hubURL)
		if parseErr != nil {
			entry.Source = "invalid"
			entry.Error = parseErr.Error()
			hubs = append(hubs, entry)
			continue
		}
		p, source, resErr := syncer.ResolveProxyForURLWithConfig(u, cfg.ProxyURL)
		if resErr != nil {
			entry.Source = "invalid"
			entry.Error = resErr.Error()
		} else {
			entry.Source = source
			if p != nil {
				entry.ProxyURL = syncer.RedactProxyURL(p)
			}
		}
		hubs = append(hubs, entry)
	}

	if jsonOut {
		payload := proxyStatusJSON{
			ConfigPath: cfgPath,
			Mode:       mode,
			ProxyURL:   redactedCfgProxy,
			Hubs:       hubs,
		}
		return writeProxyJSON(stdout, stderr, lang, payload)
	}

	switch mode {
	case "auto":
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyProxyStatusModeAuto))
	case "direct":
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyProxyStatusModeDirect))
	case "explicit":
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyProxyStatusModeExplicit, redactedCfgProxy))
	default:
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyProxyStatusModeInvalid))
	}

	if len(hubs) == 0 {
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyProxyStatusNoHubs))
		return 0
	}

	fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyProxyStatusHubsHeader))
	for _, h := range hubs {
		if h.Error != "" {
			fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyProxyStatusHubError, h.HubURL, h.Error))
			continue
		}
		if h.ProxyURL == "" {
			fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyProxyStatusHubDirect, h.HubURL, h.Source))
			continue
		}
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyProxyStatusHubProxy, h.HubURL, h.ProxyURL, h.Source))
	}
	return 0
}

func runProxySet(rawTarget, configFlag, flagLang string, jsonOut bool, stdout, stderr io.Writer) int {
	lang := resolveLang(flagLang, configFlag)
	if strings.TrimSpace(rawTarget) == "" {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyProxyErrSetRequiresVal))
		return 2
	}

	normalized, err := syncer.ValidateConfigProxy(rawTarget)
	if err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyProxyErrInvalidProxy, err))
		return 2
	}

	cfgPath, err := resolveConfigPath(configFlag)
	if err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyErrPrefix, err))
		return 1
	}

	configDir := filepath.Dir(cfgPath)
	lock, err := fsutil.TryAcquireLock(fsutil.DataDirLockPath(configDir))
	if err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyProxyErrLock, err))
		return 1
	}
	lockReleased := false
	releaseLock := func() {
		if !lockReleased {
			_ = lock.Release()
			lockReleased = true
		}
	}
	defer releaseLock()

	cfg, err := loadOrInitDeviceConfig(cfgPath, configDir)
	if err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyErrLoadConfig, err))
		return 1
	}
	lang = resolveLangWithConfig(flagLang, cfg)

	cfg.ProxyURL = normalized
	if err := config.SaveConfig(cfgPath, cfg); err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyErrSaveConfig, err))
		return 1
	}
	releaseLock()

	mode, redacted := classifyConfiguredProxy(normalized)
	hint := i18n.T(lang, i18n.KeyProxyRestartHint)
	if jsonOut {
		return writeProxyJSON(stdout, stderr, lang, proxyMutationJSON{
			Action:      "set",
			ConfigPath:  cfgPath,
			Mode:        mode,
			ProxyURL:    redacted,
			RestartHint: hint,
		})
	}

	if mode == "direct" {
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyProxySetDoneDirect))
	} else {
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyProxySetDoneURL, redacted))
	}
	fmt.Fprintln(stdout, hint)
	return 0
}

func runProxyClear(configFlag, flagLang string, jsonOut bool, stdout, stderr io.Writer) int {
	lang := resolveLang(flagLang, configFlag)
	cfgPath, err := resolveConfigPath(configFlag)
	if err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyErrPrefix, err))
		return 1
	}

	configDir := filepath.Dir(cfgPath)
	lock, err := fsutil.TryAcquireLock(fsutil.DataDirLockPath(configDir))
	if err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyProxyErrLock, err))
		return 1
	}
	lockReleased := false
	releaseLock := func() {
		if !lockReleased {
			_ = lock.Release()
			lockReleased = true
		}
	}
	defer releaseLock()

	cfg, err := loadOrInitDeviceConfig(cfgPath, configDir)
	if err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyErrLoadConfig, err))
		return 1
	}
	lang = resolveLangWithConfig(flagLang, cfg)

	cfg.ProxyURL = ""
	if err := config.SaveConfig(cfgPath, cfg); err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyErrSaveConfig, err))
		return 1
	}
	releaseLock()

	hint := i18n.T(lang, i18n.KeyProxyRestartHint)
	if jsonOut {
		return writeProxyJSON(stdout, stderr, lang, proxyMutationJSON{
			Action:      "clear",
			ConfigPath:  cfgPath,
			Mode:        "auto",
			RestartHint: hint,
		})
	}

	fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyProxyClearDone))
	fmt.Fprintln(stdout, hint)
	return 0
}

func loadOrInitDeviceConfig(cfgPath, configDir string) (*config.DeviceConfig, error) {
	cfg, err := config.LoadConfig(cfgPath)
	if err == nil {
		return cfg, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	homeDir, homeErr := os.UserHomeDir()
	if homeErr != nil {
		homeDir = configDir
	}
	def := config.DefaultConfig(homeDir, runtime.GOOS)
	return &def, nil
}

func classifyConfiguredProxy(raw string) (mode, redacted string) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "auto", ""
	}
	if strings.EqualFold(trimmed, "direct") {
		return "direct", "direct"
	}
	normalized, err := syncer.ValidateConfigProxy(trimmed)
	if err != nil {
		return "invalid", ""
	}
	u, parseErr := url.Parse(normalized)
	if parseErr != nil {
		return "invalid", ""
	}
	return "explicit", syncer.RedactProxyURL(u)
}

func writeProxyJSON(stdout, stderr io.Writer, lang i18n.Lang, v any) int {
	enc := json.NewEncoder(stdout)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyProxyErrEncodeJSON, err))
		return 1
	}
	return 0
}
