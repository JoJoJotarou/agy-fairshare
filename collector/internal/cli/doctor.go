package cli

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/i18n"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/lifecycle"
)

func cmdDoctor(args []string, flagLang string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("doctor", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		configFlag string
		jsonOut    bool
		verbose    bool
		redact     bool
	)
	fs.StringVar(&configFlag, "config", "", "Path to config.json")
	fs.BoolVar(&jsonOut, "json", false, "Output diagnostic report as JSON")
	fs.BoolVar(&verbose, "verbose", false, "Show full file paths and raw diagnostic details")
	fs.BoolVar(&verbose, "v", false, "Alias for --verbose")
	fs.BoolVar(&redact, "redact", false, "Mask paths, emails, tokens, and hostnames in diagnostic output for safe sharing")

	if err := fs.Parse(args); err != nil {
		return 2
	}

	cfgPath, err := resolveConfigPath(configFlag)
	if err != nil {
		lang := i18n.Detect(flagLang, "")
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyErrPrefix, err))
		return 1
	}

	homeDir, err := os.UserHomeDir()
	if err != nil {
		homeDir = filepath.Dir(cfgPath)
	}

	var httpClient *http.Client
	if c := newClientFunc(); c != nil && c.HTTPClient != nil {
		if cfg, loadErr := config.LoadConfig(cfgPath); loadErr == nil && cfg != nil {
			c.SetConfigProxy(cfg.ProxyURL)
		}
		cloned := *c.HTTPClient
		cloned.Timeout = 8 * time.Second
		httpClient = &cloned
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	report := lifecycle.RunDoctor(ctx, lifecycle.DoctorOptions{
		ConfigPath:   cfgPath,
		DataDir:      filepath.Dir(cfgPath),
		HomeDir:      homeDir,
		GOOS:         runtime.GOOS,
		PluginDir:    lifecycle.DefaultPluginDir(homeDir),
		ServiceDeps:  newServiceDepsFunc(cfgPath),
		HTTPClient:   httpClient,
		RedactEmails: redact,
		FlagLang:     flagLang,
	})

	if jsonOut {
		enc := json.NewEncoder(stdout)
		enc.SetIndent("", "  ")
		if err := enc.Encode(report); err != nil {
			fmt.Fprintln(stderr, i18n.T(report.Lang, i18n.KeyDoctorErrEncodeJSON, err))
			return 1
		}
	} else {
		report.RenderTextVerbose(stdout, verbose)
	}

	if report.OverallStatus == "fail" {
		return 1
	}
	return 0
}
