package lifecycle

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/i18n"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/identity"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/parser"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/spool"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/syncer"
)

// DoctorOptions configures diagnostic checks performed by RunDoctor.
type DoctorOptions struct {
	ConfigPath   string
	DataDir      string
	HomeDir      string
	GOOS         string
	PluginDir    string
	ServiceDeps  ServiceDeps
	HTTPClient   *http.Client
	RedactEmails bool
	Lang         i18n.Lang
	FlagLang     string
}

// DoctorCheck represents a single diagnostic check item.
type DoctorCheck struct {
	Name    string `json:"name"`
	Status  string `json:"status"` // "ok" | "warn" | "fail" | "info"
	Summary string `json:"summary"`
	Detail  string `json:"detail,omitempty"`
	FixHint string `json:"fix_hint,omitempty"`

	// Human-friendly text rendering fields (omitted from JSON to preserve machine schema).
	displaySummary  string
	displaySubLines []string
	displayAction   string
}

// DoctorReport aggregates all diagnostic checks for `agy-fairshare doctor`.
type DoctorReport struct {
	OverallStatus string        `json:"overall_status"` // "ok" | "warn" | "fail"
	ConfigPath    string        `json:"config_path"`
	Checks        []DoctorCheck `json:"checks"`
	Lang          i18n.Lang     `json:"-"`
}

// RedactEmail masks the local part of an email address so plaintext emails never appear in diagnostics.
// Example: "alice@gmail.com" -> "al***@gmail.com".
func RedactEmail(email string) string {
	trimmed := strings.ToLower(strings.TrimSpace(email))
	if trimmed == "" {
		return ""
	}
	at := strings.LastIndex(trimmed, "@")
	if at < 0 || at == len(trimmed)-1 {
		return "***"
	}
	local := []rune(trimmed[:at])
	domain := trimmed[at+1:]
	switch {
	case len(local) <= 3:
		return "***@" + domain
	case len(local) <= 5:
		return string(local[:1]) + "***@" + domain
	default:
		return string(local[:2]) + "***@" + domain
	}
}

// RenderText writes a concise, scannable human-readable summary of DoctorReport to w.
func (r DoctorReport) RenderText(w io.Writer) {
	r.RenderTextVerbose(w, false)
}

// RenderTextVerbose writes a human-readable summary of DoctorReport to w.
// When verbose is true, config paths and raw diagnostic Detail lines are included.
func (r DoctorReport) RenderTextVerbose(w io.Writer, verbose bool) {
	if w == nil {
		return
	}

	lang := r.Lang
	if lang == "" {
		lang = i18n.Detect("", "")
	}

	warnCount, failCount := 0, 0
	for _, c := range r.Checks {
		switch c.Status {
		case "warn":
			warnCount++
		case "fail":
			failCount++
		}
	}

	statusLabel := i18n.T(lang, i18n.KeyDoctorStatusAllOK)
	switch r.OverallStatus {
	case "fail":
		if warnCount > 0 {
			statusLabel = i18n.T(lang, i18n.KeyDoctorStatusFailWarn, failCount, warnCount)
		} else {
			statusLabel = i18n.T(lang, i18n.KeyDoctorStatusFail, failCount)
		}
	case "warn":
		statusLabel = i18n.T(lang, i18n.KeyDoctorStatusWarn, warnCount)
	}

	fmt.Fprintln(w, i18n.T(lang, i18n.KeyDoctorHeader, statusLabel))
	if verbose && r.ConfigPath != "" {
		fmt.Fprintln(w, i18n.T(lang, i18n.KeyDoctorConfigPath, r.ConfigPath))
	}

	byName := make(map[string]DoctorCheck, len(r.Checks))
	for _, c := range r.Checks {
		byName[c.Name] = c
	}

	configAuthOrder := []string{"config", "client_app", "client_ide", "client_cli", "client_t3"}
	syncSpoolOrder := []string{"hub"}
	serviceOrder := []string{"service"}
	pluginLogsOrder := []string{"plugin", "logs"}
	rendered := make(map[string]bool, len(r.Checks))

	renderSection := func(title string, names []string) {
		var items []DoctorCheck
		for _, name := range names {
			if c, ok := byName[name]; ok {
				items = append(items, c)
				rendered[name] = true
			}
		}
		if len(items) == 0 {
			return
		}
		fmt.Fprintf(w, "\n%s\n", title)
		for _, c := range items {
			renderCheckLine(w, lang, c, verbose)
		}
	}

	renderSection(i18n.T(lang, i18n.KeyDoctorSecConfigAuth), configAuthOrder)
	renderSection(i18n.T(lang, i18n.KeyDoctorSecSyncSpool), syncSpoolOrder)
	renderSection(i18n.T(lang, i18n.KeyDoctorSecService), serviceOrder)
	renderSection(i18n.T(lang, i18n.KeyDoctorSecPluginLogs), pluginLogsOrder)

	// Render any additional/custom checks not in the four standard sections.
	var extras []DoctorCheck
	for _, c := range r.Checks {
		if !rendered[c.Name] {
			extras = append(extras, c)
		}
	}
	if len(extras) > 0 {
		fmt.Fprintf(w, "\n%s\n", i18n.T(lang, i18n.KeyDoctorSecOther))
		for _, c := range extras {
			renderCheckLine(w, lang, c, verbose)
		}
	}

	// Collect actionable items ordered by severity: fail -> warn -> ok/info (e.g. Linux linger tip).
	type actionItem struct {
		label  string
		action string
	}
	var actions []actionItem
	for _, wantStatus := range []string{"fail", "warn", "ok", "info"} {
		for _, c := range r.Checks {
			if c.Status != wantStatus {
				continue
			}
			act := strings.TrimSpace(c.displayAction)
			if act == "" {
				act = strings.TrimSpace(c.FixHint)
			}
			if act == "" {
				continue
			}
			actions = append(actions, actionItem{
				label:  doctorDisplayLabel(lang, c.Name),
				action: act,
			})
		}
	}

	if len(actions) > 0 {
		fmt.Fprintf(w, "\n%s\n", i18n.T(lang, i18n.KeyDoctorActionsTitle))
		for i, a := range actions {
			lines := strings.Split(strings.TrimRight(a.action, "\n"), "\n")
			fmt.Fprintf(w, "  %d. [%s] %s\n", i+1, a.label, lines[0])
			for _, extra := range lines[1:] {
				fmt.Fprintf(w, "     %s\n", extra)
			}
		}
	}

	if !verbose {
		fmt.Fprintf(w, "\n%s\n", i18n.T(lang, i18n.KeyDoctorVerboseHint))
	}
}

func renderCheckLine(w io.Writer, lang i18n.Lang, c DoctorCheck, verbose bool) {
	icon := doctorStatusIcon(c.Status)
	label := padDisplayWidth(doctorDisplayLabel(lang, c.Name), 17)
	summary := strings.TrimSpace(c.displaySummary)
	if summary == "" {
		summary = c.Summary
	}
	fmt.Fprintf(w, "  %s %s %s\n", icon, label, summary)

	for _, sub := range c.displaySubLines {
		fmt.Fprintf(w, "      · %s\n", sub)
	}
	if verbose && strings.TrimSpace(c.Detail) != "" {
		detailTag := i18n.T(lang, i18n.KeyDoctorDetailTag)
		for _, line := range strings.Split(strings.TrimRight(c.Detail, "\n"), "\n") {
			fmt.Fprintf(w, "      %s %s\n", detailTag, line)
		}
	}
}

func doctorStatusIcon(status string) string {
	switch status {
	case "ok":
		return "✓"
	case "warn":
		return "!"
	case "fail":
		return "✗"
	default:
		return "·"
	}
}

func doctorDisplayLabel(lang i18n.Lang, name string) string {
	switch name {
	case "config":
		return i18n.T(lang, i18n.KeyDoctorLabelConfig)
	case "plugin":
		return i18n.T(lang, i18n.KeyDoctorLabelPlugin)
	case "logs":
		return i18n.T(lang, i18n.KeyDoctorLabelLogs)
	case "service":
		return i18n.T(lang, i18n.KeyDoctorLabelService)
	case "hub":
		return i18n.T(lang, i18n.KeyDoctorLabelHub)
	case "client_app":
		return i18n.T(lang, i18n.KeyDoctorLabelApp)
	case "client_ide":
		return i18n.T(lang, i18n.KeyDoctorLabelIDE)
	case "client_cli":
		return i18n.T(lang, i18n.KeyDoctorLabelCLI)
	case "client_t3":
		return i18n.T(lang, i18n.KeyDoctorLabelT3)
	default:
		return name
	}
}

func displayWidth(s string) int {
	w := 0
	for _, r := range s {
		if r >= 0x1100 && (r <= 0x115f ||
			r == 0x2329 || r == 0x232a ||
			(r >= 0x2e80 && r <= 0xa4cf && r != 0x303f) ||
			(r >= 0xac00 && r <= 0xd7a3) ||
			(r >= 0xf900 && r <= 0xfaff) ||
			(r >= 0xfe10 && r <= 0xfe19) ||
			(r >= 0xfe30 && r <= 0xfe6f) ||
			(r >= 0xff00 && r <= 0xff60) ||
			(r >= 0xffe0 && r <= 0xffe6) ||
			(r >= 0x20000 && r <= 0x3fffd)) {
			w += 2
		} else {
			w++
		}
	}
	return w
}

func padDisplayWidth(s string, targetCols int) string {
	w := displayWidth(s)
	if w >= targetCols {
		return s + " "
	}
	return s + strings.Repeat(" ", targetCols-w)
}

// formatDoctorEmail formats an email address for diagnostic display, masking it only when redact is true.
func formatDoctorEmail(email string, redact bool) string {
	if redact {
		return RedactEmail(email)
	}
	return strings.TrimSpace(email)
}

func formatAccountMatch(lang i18n.Lang, matched *config.GroupBinding, email string, isGcpTos bool) string {
	if matched != nil {
		return i18n.T(lang, i18n.KeyDoctorAcctMatched, matched.GroupID)
	}
	if isGcpTos {
		return i18n.T(lang, i18n.KeyDoctorAcctGcpTos)
	}
	if strings.TrimSpace(email) == "" {
		return i18n.T(lang, i18n.KeyDoctorAcctNotLoggedIn)
	}
	return i18n.T(lang, i18n.KeyDoctorAcctUnmatched)
}

func formatAccountSummary(lang i18n.Lang, email string, matched *config.GroupBinding, isGcpTos, redact bool) string {
	formatted := formatDoctorEmail(email, redact)
	matchText := formatAccountMatch(lang, matched, email, isGcpTos)
	if formatted == "" {
		return matchText
	}
	return fmt.Sprintf("%s → %s", formatted, matchText)
}

// RunDoctor runs all local configuration, client identity, plugin, service, and Hub health checks.
func RunDoctor(ctx context.Context, opts DoctorOptions) DoctorReport {
	homeDir := strings.TrimSpace(opts.HomeDir)
	if homeDir == "" {
		if h, err := os.UserHomeDir(); err == nil {
			homeDir = h
		}
	}
	goos := normalizeGOOS(opts.GOOS)
	cfgPath := strings.TrimSpace(opts.ConfigPath)
	if cfgPath == "" {
		if p, err := config.DefaultConfigPath(); err == nil {
			cfgPath = p
		}
	}
	dataDir := strings.TrimSpace(opts.DataDir)
	if dataDir == "" && cfgPath != "" {
		dataDir = filepath.Dir(cfgPath)
	}
	pluginDir := strings.TrimSpace(opts.PluginDir)
	if pluginDir == "" && homeDir != "" {
		pluginDir = DefaultPluginDir(homeDir)
	}

	// Pre-resolve config.json lang when opts.Lang is unset so all check display texts match detected language.
	var cfgLang string
	if opts.Lang == "" && cfgPath != "" {
		if preCfg, err := config.LoadConfig(cfgPath); err == nil && preCfg != nil {
			cfgLang = preCfg.Lang
		}
	}
	lang := opts.Lang
	if lang == "" {
		lang = i18n.Detect(opts.FlagLang, cfgLang)
	}

	report := DoctorReport{
		OverallStatus: "ok",
		ConfigPath:    cfgPath,
		Lang:          lang,
	}

	// 1. Config & tokens & revocations
	cfg, tokens, cfgCheck := checkConfigAndTokens(cfgPath, dataDir, opts.RedactEmails, lang)
	report.Checks = append(report.Checks, cfgCheck)

	var groups []config.GroupBinding
	if cfg != nil {
		groups = cfg.Groups
	}
	rt := identity.NewRouter(groups)
	resolver := identity.NewResolver()
	pluginStatus := InspectPlugin(pluginDir, goos)

	// 2-5. Diagnose 4 clients via shared identity resolver & evaluation skeleton
	appCheck, appExists := checkAppClient(resolver, homeDir, goos, groups, rt, opts.RedactEmails, lang)
	report.Checks = append(report.Checks, appCheck)
	report.Checks = append(report.Checks, checkIDEClient(resolver, homeDir, goos, groups, rt, appExists, pluginStatus.Installed, opts.RedactEmails, lang))
	report.Checks = append(report.Checks, checkCLIClient(resolver, homeDir, goos, cfg, groups, rt, opts.RedactEmails, lang))
	report.Checks = append(report.Checks, checkT3Clients(resolver, homeDir, cfg, groups, rt, opts.RedactEmails, lang))

	// 6. Hub health, spool queue & latest watermark (Sync & Spool)
	hubCheck := checkHubAndSpool(ctx, cfg, tokens, dataDir, opts.HTTPClient, opts.RedactEmails, lang)
	report.Checks = append(report.Checks, hubCheck)

	// 7. Background service
	svcDeps := opts.ServiceDeps
	if strings.TrimSpace(svcDeps.GOOS) == "" {
		svcDeps.GOOS = goos
	}
	if strings.TrimSpace(svcDeps.HomeDir) == "" {
		svcDeps.HomeDir = homeDir
	}
	if strings.TrimSpace(svcDeps.DataDir) == "" {
		svcDeps.DataDir = dataDir
	}
	if strings.TrimSpace(svcDeps.ConfigPath) == "" {
		svcDeps.ConfigPath = cfgPath
	}
	svcMgr := NewServiceManager(svcDeps)
	serviceCheck := checkServiceStatus(ctx, svcMgr, lang)
	report.Checks = append(report.Checks, serviceCheck)

	// 8. Native plugin & collector logs
	pluginCheck := checkPluginStatus(pluginStatus, dataDir, lang)
	report.Checks = append(report.Checks, pluginCheck)
	logsCheck := checkLogsStatus(dataDir, lang)
	report.Checks = append(report.Checks, logsCheck)

	for _, c := range report.Checks {
		switch c.Status {
		case "fail":
			report.OverallStatus = "fail"
		case "warn":
			if report.OverallStatus != "fail" {
				report.OverallStatus = "warn"
			}
		}
	}

	if opts.RedactEmails {
		redactDoctorReport(&report, cfgPath, dataDir, homeDir, pluginDir, svcDeps, cfg, opts.ServiceDeps.Username)
	}
	return report
}

func checkConfigAndTokens(cfgPath, dataDir string, redactEmails bool, lang i18n.Lang) (*config.DeviceConfig, *config.TokenStore, DoctorCheck) {
	cfg, err := config.LoadConfig(cfgPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil, DoctorCheck{
				Name:           "config",
				Status:         "fail",
				Summary:        "config.json not found",
				Detail:         fmt.Sprintf("path: %s", cfgPath),
				FixHint:        "Run `agy-fairshare enroll --hub <url> --code <code>` first",
				displaySummary: i18n.T(lang, i18n.KeyDoctorCfgNotFound),
				displayAction:  i18n.T(lang, i18n.KeyDoctorCfgNotFoundAct),
			}
		}
		return nil, nil, DoctorCheck{
			Name:           "config",
			Status:         "fail",
			Summary:        "failed to load config.json",
			Detail:         err.Error(),
			displaySummary: i18n.T(lang, i18n.KeyDoctorCfgLoadErr),
			displayAction:  i18n.T(lang, i18n.KeyDoctorCfgVerboseAct),
		}
	}

	tokensPath := config.TokensPathForConfig(cfgPath)
	tokens, tokErr := config.LoadTokens(tokensPath)
	if tokErr != nil {
		return cfg, nil, DoctorCheck{
			Name:           "config",
			Status:         "fail",
			Summary:        "failed to load tokens.json",
			Detail:         tokErr.Error(),
			displaySummary: i18n.T(lang, i18n.KeyDoctorTokLoadErr),
			displayAction:  i18n.T(lang, i18n.KeyDoctorCfgVerboseAct),
		}
	}

	if len(cfg.Groups) == 0 {
		return cfg, tokens, DoctorCheck{
			Name:           "config",
			Status:         "fail",
			Summary:        "0 bound family groups configured",
			FixHint:        "Run `agy-fairshare enroll --hub <url> --code <code>`",
			displaySummary: i18n.T(lang, i18n.KeyDoctorCfgNoGroups),
			displayAction:  i18n.T(lang, i18n.KeyDoctorCfgNoGroupsAct),
		}
	}

	syncStore, syncErr := spool.NewSyncStore(dataDir)
	var missingTokens []string
	var revokedGroups []string
	var groupSummaries []string
	var groupIDs []string

	for _, g := range cfg.Groups {
		groupIDs = append(groupIDs, g.GroupID)
		bKey := config.BindingKey(g.HubURL, g.GroupID)
		tok, hasTok := tokens.GetForBinding(g.HubURL, g.GroupID, true)
		if !hasTok {
			missingTokens = append(missingTokens, g.GroupID)
		}
		if syncErr == nil && syncStore != nil {
			if (hasTok && (syncStore.IsRevoked(bKey, tok) || syncStore.IsRevoked(g.GroupID, tok))) ||
				(!hasTok && (syncStore.HasRevokedEntry(bKey) || syncStore.HasRevokedEntry(g.GroupID))) {
				revokedGroups = append(revokedGroups, g.GroupID)
			}
		}
		formattedEmails := make([]string, 0, len(g.AccountFilter.FamilyEmails))
		for _, em := range g.AccountFilter.FamilyEmails {
			if formatted := formatDoctorEmail(em, redactEmails); formatted != "" {
				formattedEmails = append(formattedEmails, formatted)
			}
		}
		groupSummaries = append(groupSummaries, fmt.Sprintf("%s (emails=%d %v, t3=%d, trusted=%v)",
			g.GroupID, len(formattedEmails), formattedEmails, len(g.AccountFilter.T3Instances), g.AccountFilter.TrustedClients))
	}

	if len(revokedGroups) > 0 {
		return cfg, tokens, DoctorCheck{
			Name:           "config",
			Status:         "fail",
			Summary:        fmt.Sprintf("%d group(s) loaded; REVOKED device token for %v", len(cfg.Groups), revokedGroups),
			Detail:         strings.Join(groupSummaries, "; "),
			FixHint:        "Re-enroll the revoked group(s) with a fresh enroll code from Web UI",
			displaySummary: i18n.T(lang, i18n.KeyDoctorCfgRevoked, strings.Join(revokedGroups, ", ")),
			displayAction:  i18n.T(lang, i18n.KeyDoctorCfgRevokedAct),
		}
	}
	if len(missingTokens) > 0 {
		return cfg, tokens, DoctorCheck{
			Name:           "config",
			Status:         "fail",
			Summary:        fmt.Sprintf("%d group(s) loaded; missing device token for %v", len(cfg.Groups), missingTokens),
			Detail:         strings.Join(groupSummaries, "; "),
			FixHint:        "Re-enroll missing group(s) via `agy-fairshare enroll`",
			displaySummary: i18n.T(lang, i18n.KeyDoctorCfgMissingTok, strings.Join(missingTokens, ", ")),
			displayAction:  i18n.T(lang, i18n.KeyDoctorCfgMissingTokAct),
		}
	}

	return cfg, tokens, DoctorCheck{
		Name:           "config",
		Status:         "ok",
		Summary:        fmt.Sprintf("%d bound group(s) loaded; tokens present, 0 revoked", len(cfg.Groups)),
		Detail:         strings.Join(groupSummaries, "; "),
		displaySummary: i18n.T(lang, i18n.KeyDoctorCfgOK, len(cfg.Groups), strings.Join(groupIDs, ", ")),
	}
}

type clientAccountEval struct {
	Status         string
	DisplayEmail   string
	MatchLabel     string
	Matched        *config.GroupBinding
	DisplaySummary string
}

func evaluateClientAccount(clientApp, email, t3InstanceID string, isGcpTos bool, rt *identity.Router, gcpLabel string, redactEmails bool, lang i18n.Lang) clientAccountEval {
	displayEmail := formatDoctorEmail(email, redactEmails)
	if displayEmail == "" {
		displayEmail = "none"
	}
	matched, _ := rt.RouteVerified(clientApp, email, t3InstanceID, isGcpTos)
	matchLabel := "unmatched"
	status := "info"
	if matched != nil {
		matchLabel = "group=" + matched.GroupID
		status = "ok"
	} else if isGcpTos {
		matchLabel = "ignored (" + gcpLabel + ")"
	}
	return clientAccountEval{
		Status:         status,
		DisplayEmail:   displayEmail,
		MatchLabel:     matchLabel,
		Matched:        matched,
		DisplaySummary: formatAccountSummary(lang, email, matched, isGcpTos, redactEmails),
	}
}

func findFirstExistingHint(paths []string, readFn func(string) (parser.LocalAccountHint, error)) (string, parser.LocalAccountHint, bool, error) {
	for _, p := range paths {
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			hint, readErr := readFn(p)
			return p, hint, true, readErr
		}
	}
	return "", parser.LocalAccountHint{}, false, nil
}

func checkAppClient(resolver *identity.Resolver, homeDir, goos string, groups []config.GroupBinding, rt *identity.Router, redactEmails bool, lang i18n.Lang) (DoctorCheck, bool) {
	paths := collectAppStoragePaths(homeDir, goos, groups)
	if p, hint, found, readErr := findFirstExistingHint(paths, resolver.ReadAppStorageHint); found {
		if readErr != nil {
			return DoctorCheck{
				Name:           "client_app",
				Status:         "warn",
				Summary:        fmt.Sprintf("app_storage.json found but unreadable (%v)", readErr),
				Detail:         "path: " + p,
				displaySummary: i18n.T(lang, i18n.KeyDoctorAppUnreadable),
				displayAction:  i18n.T(lang, i18n.KeyDoctorAppUnreadableAct),
			}, true
		}
		ev := evaluateClientAccount("antigravity-app", hint.Email, "", hint.IsGcpTos, rt, "GCP ToS enterprise account", redactEmails, lang)
		return DoctorCheck{
			Name:           "client_app",
			Status:         ev.Status,
			Summary:        fmt.Sprintf("email=%s gcp_tos=%v (%s)", ev.DisplayEmail, hint.IsGcpTos, ev.MatchLabel),
			Detail:         "path: " + p,
			displaySummary: ev.DisplaySummary,
		}, true
	}

	brainDir := filepath.Join(homeDir, ".gemini", "antigravity", "brain")
	if st, err := os.Stat(brainDir); err == nil && st.IsDir() {
		return DoctorCheck{
			Name:           "client_app",
			Status:         "warn",
			Summary:        "Antigravity brain directory exists, but app_storage.json was not found",
			Detail:         "checked: " + strings.Join(paths, ", "),
			displaySummary: i18n.T(lang, i18n.KeyDoctorAppNoStorage),
			displayAction:  i18n.T(lang, i18n.KeyDoctorAppNoStorageAct),
		}, false
	}

	return DoctorCheck{
		Name:           "client_app",
		Status:         "info",
		Summary:        "Antigravity App not detected",
		displaySummary: i18n.T(lang, i18n.KeyDoctorNotDetected),
	}, false
}

func checkIDEClient(resolver *identity.Resolver, homeDir, goos string, groups []config.GroupBinding, rt *identity.Router, appExists, pluginInstalled, redactEmails bool, lang i18n.Lang) DoctorCheck {
	paths := collectIDEVSCDBPaths(homeDir, goos, groups)
	p, hint, found, readErr := findFirstExistingHint(paths, resolver.ReadIDEVSCDBHint)
	if !found {
		return DoctorCheck{
			Name:           "client_ide",
			Status:         "info",
			Summary:        "Antigravity IDE not detected",
			displaySummary: i18n.T(lang, i18n.KeyDoctorNotDetected),
		}
	}

	ev := evaluateClientAccount("antigravity-ide", hint.Email, "", hint.IsGcpTos, rt, "GCP ToS enterprise account", redactEmails, lang)
	if appExists && !pluginInstalled {
		detail := fmt.Sprintf("path: %s; both Antigravity App and IDE are present without native PreInvocation plugin", p)
		if readErr != nil {
			detail = fmt.Sprintf("%s (vscdb read note: %v)", detail, readErr)
		}
		return DoctorCheck{
			Name:           "client_ide",
			Status:         "warn",
			Summary:        fmt.Sprintf("email=%s gcp_tos=%v (%s); App+IDE both present without plugin", ev.DisplayEmail, hint.IsGcpTos, ev.MatchLabel),
			Detail:         detail,
			FixHint:        "Run `agy-fairshare install-plugin` so per-turn account markers disambiguate App vs IDE",
			displaySummary: i18n.T(lang, i18n.KeyDoctorIDENoPlugin, ev.DisplaySummary),
			displayAction:  i18n.T(lang, i18n.KeyDoctorIDENoPluginAct),
		}
	}

	if readErr != nil {
		return DoctorCheck{
			Name:           "client_ide",
			Status:         "warn",
			Summary:        fmt.Sprintf("state.vscdb found but unreadable (%v)", readErr),
			Detail:         "path: " + p,
			displaySummary: i18n.T(lang, i18n.KeyDoctorIDEUnreadable),
			displayAction:  i18n.T(lang, i18n.KeyDoctorIDEUnreadableAct),
		}
	}
	return DoctorCheck{
		Name:           "client_ide",
		Status:         ev.Status,
		Summary:        fmt.Sprintf("email=%s gcp_tos=%v (%s)", ev.DisplayEmail, hint.IsGcpTos, ev.MatchLabel),
		Detail:         "path: " + p,
		displaySummary: ev.DisplaySummary,
	}
}

func checkCLIClient(resolver *identity.Resolver, homeDir, goos string, cfg *config.DeviceConfig, groups []config.GroupBinding, rt *identity.Router, redactEmails bool, lang i18n.Lang) DoctorCheck {
	tokenPaths := collectCLITokenPaths(homeDir, goos, groups)
	for _, p := range tokenPaths {
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			if hint, readErr := resolver.ReadOAuthTokenHint(p); readErr == nil && (hint.Email != "" || hint.IsGcpTos) {
				ev := evaluateClientAccount("antigravity-cli", hint.Email, "", hint.IsGcpTos, rt, "GCP ToS enterprise account", redactEmails, lang)
				return DoctorCheck{
					Name:           "client_cli",
					Status:         ev.Status,
					Summary:        fmt.Sprintf("OAuth token found: email=%s gcp_tos=%v (%s)", ev.DisplayEmail, hint.IsGcpTos, ev.MatchLabel),
					Detail:         "token file: " + p,
					displaySummary: i18n.T(lang, i18n.KeyDoctorCLITokenMode, ev.DisplaySummary),
				}
			}
		}
	}

	var trustedGroups []string
	for _, g := range groups {
		for _, tc := range g.AccountFilter.TrustedClients {
			if strings.EqualFold(strings.TrimSpace(tc), "antigravity-cli") {
				trustedGroups = append(trustedGroups, g.GroupID)
				break
			}
		}
	}
	if len(trustedGroups) > 0 {
		return DoctorCheck{
			Name:           "client_cli",
			Status:         "ok",
			Summary:        fmt.Sprintf("single-account trusted mode (group=%s)", strings.Join(trustedGroups, ",")),
			displaySummary: i18n.T(lang, i18n.KeyDoctorCLISingleMode, strings.Join(trustedGroups, ", ")),
		}
	}

	cliBrain := filepath.Join(homeDir, ".gemini", "antigravity-cli", "brain")
	cliExists := false
	if st, err := os.Stat(cliBrain); err == nil && st.IsDir() {
		cliExists = true
	} else if cfg != nil {
		for _, wr := range cfg.WatchRoots {
			if wr.ClientApp == "antigravity-cli" && wr.Enabled && wr.Path != "" {
				if st, err := os.Stat(wr.Path); err == nil && st.IsDir() {
					cliExists = true
					cliBrain = wr.Path
					break
				}
			}
		}
	}

	if cliExists {
		return DoctorCheck{
			Name:           "client_cli",
			Status:         "warn",
			Summary:        "Antigravity CLI detected without OAuth token file or trusted-client binding",
			Detail:         fmt.Sprintf("brain dir: %s; checked token paths: %s", cliBrain, strings.Join(tokenPaths, ", ")),
			FixHint:        "Option 1 (multi-account): export AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 before running `agy`. Option 2 (single-account): run `agy-fairshare trust --cli`",
			displaySummary: i18n.T(lang, i18n.KeyDoctorCLINeedAttr),
			displayAction:  i18n.T(lang, i18n.KeyDoctorCLINeedAttrAct),
		}
	}

	return DoctorCheck{
		Name:           "client_cli",
		Status:         "info",
		Summary:        "Antigravity CLI not detected",
		displaySummary: i18n.T(lang, i18n.KeyDoctorNotDetected),
	}
}

func checkT3Clients(resolver *identity.Resolver, homeDir string, cfg *config.DeviceConfig, groups []config.GroupBinding, rt *identity.Router, redactEmails bool, lang i18n.Lang) DoctorCheck {
	t3Cfg := config.T3AutoDiscoveryConfig{
		Enabled:                     true,
		UserdataDir:                 filepath.Join(homeDir, ".t3", "userdata"),
		CachesDir:                   filepath.Join(homeDir, ".t3", "caches"),
		SkipProxyAndAPIKeyInstances: true,
	}
	if cfg != nil {
		if cfg.T3AutoDiscovery.UserdataDir != "" {
			t3Cfg.UserdataDir = cfg.T3AutoDiscovery.UserdataDir
		}
		if cfg.T3AutoDiscovery.CachesDir != "" {
			t3Cfg.CachesDir = cfg.T3AutoDiscovery.CachesDir
		}
		t3Cfg.ExtraHomes = cfg.T3AutoDiscovery.ExtraHomes
		t3Cfg.SkipProxyAndAPIKeyInstances = cfg.T3AutoDiscovery.SkipProxyAndAPIKeyInstances
	}

	homes := t3Cfg.ResolveHomes(os.Getenv("T3CODE_HOME"))
	var instances []parser.T3Instance
	var firstErr error
	var modeLines, modeSubLines, modeFixHints, modeActions []string
	modeWarn := false

	for _, t3Home := range homes {
		discovered, err := resolver.DiscoverT3Instances(t3Home.UserdataDir, t3Home.CachesDir, t3Cfg.SkipProxyAndAPIKeyInstances)
		if err != nil && firstErr == nil {
			firstErr = err
		}
		instances = append(instances, discovered...)

		modeInfo := parser.InspectT3DeploymentMode(t3Home.UserdataDir)
		if modeInfo.WSLBackendEnabled || modeInfo.WSLOnly {
			distro := modeInfo.WSLDistro
			if distro == "" {
				distro = "default"
			}
			modeWarn = true
			modeLines = append(modeLines, fmt.Sprintf("T3 WSL backend detected (distro=%s, wslOnly=%v, home=%s)", distro, modeInfo.WSLOnly, t3Home.BaseDir))
			modeSubLines = append(modeSubLines, i18n.T(lang, i18n.KeyDoctorT3WSLBackendSub, distro))
			modeFixHints = append(modeFixHints, fmt.Sprintf("T3 WSL backend (%s): install and enroll Linux agy-fairshare inside WSL", distro))
			modeActions = append(modeActions, i18n.T(lang, i18n.KeyDoctorT3WSLBackendAct, distro))
		}
		if modeInfo.LocalEnvironmentFalse {
			modeWarn = true
			modeLines = append(modeLines, fmt.Sprintf("T3 remote-only client mode detected (localEnvironmentEnabled=false, home=%s)", t3Home.BaseDir))
			modeSubLines = append(modeSubLines, i18n.T(lang, i18n.KeyDoctorT3RemoteClientSub))
			modeFixHints = append(modeFixHints, "T3 remote-only client: install and enroll agy-fairshare on each remote T3 Server machine")
			modeActions = append(modeActions, i18n.T(lang, i18n.KeyDoctorT3RemoteClientAct))
		}
		if modeInfo.LinkedEnvironmentsOn {
			modeLines = append(modeLines, fmt.Sprintf("T3 linkedEnvironmentsEnabled=true (home=%s)", t3Home.BaseDir))
			modeSubLines = append(modeSubLines, i18n.T(lang, i18n.KeyDoctorT3LinkedEnvSub))
		}
	}

	if len(instances) == 0 && firstErr != nil && !modeWarn {
		return DoctorCheck{
			Name:           "client_t3",
			Status:         "warn",
			Summary:        fmt.Sprintf("failed to inspect T3 Code instances: %v", firstErr),
			displaySummary: i18n.T(lang, i18n.KeyDoctorT3ListErr),
			displayAction:  i18n.T(lang, i18n.KeyDoctorCfgVerboseAct),
		}
	}
	if len(instances) == 0 {
		if modeWarn {
			return DoctorCheck{
				Name:            "client_t3",
				Status:          "warn",
				Summary:         "T3 Code WSL/remote backend detected (no local instances tracked)",
				Detail:          strings.Join(modeLines, "\n"),
				FixHint:         strings.Join(modeFixHints, "; "),
				displaySummary:  i18n.T(lang, i18n.KeyDoctorT3ModeWarnSummary),
				displaySubLines: modeSubLines,
				displayAction:   strings.Join(modeActions, "\n"),
			}
		}
		return DoctorCheck{
			Name:            "client_t3",
			Status:          "info",
			Summary:         "no T3 Code Antigravity instances discovered",
			Detail:          strings.Join(modeLines, "\n"),
			displaySummary:  i18n.T(lang, i18n.KeyDoctorT3None),
			displaySubLines: modeSubLines,
		}
	}

	trustedMap := make(map[string]string)
	for _, g := range groups {
		for _, instID := range g.AccountFilter.T3Instances {
			if _, exists := trustedMap[instID]; !exists {
				trustedMap[instID] = g.GroupID
			}
		}
	}

	resolveCfg := cfg
	if resolveCfg == nil {
		resolveCfg = &config.DeviceConfig{Groups: groups}
	}

	var lines, subLines, fixHints, actions []string
	warnCount, okCount := 0, 0

	for _, inst := range instances {
		hasTokenFile := false
		if inst.OAuthTokenPath != "" {
			if st, statErr := os.Stat(inst.OAuthTokenPath); statErr == nil && !st.IsDir() {
				hasTokenFile = true
			}
		}
		hint, _ := resolver.Resolve(resolveCfg, identity.Source{
			ClientApp:      "t3-code",
			T3InstanceID:   inst.InstanceID,
			OAuthTokenPath: inst.OAuthTokenPath,
			AccountEmail:   inst.AccountEmail,
			IsGcpTos:       inst.IsGcpTos,
		})

		label := fmt.Sprintf("%s (%s)", inst.DisplayName, inst.InstanceID)
		displayInstID := inst.InstanceID
		if redactEmails {
			label = redactInlineEmails(label)
			displayInstID = redactInlineEmails(displayInstID)
		}
		if hint.AccountEmail != "" || (hasTokenFile && hint.IsGcpTos) {
			ev := evaluateClientAccount("t3-code", hint.AccountEmail, inst.InstanceID, hint.IsGcpTos, rt, "GCP ToS", redactEmails, lang)
			if hasTokenFile {
				lines = append(lines, fmt.Sprintf("%s: ok (token file, email=%s, gcp_tos=%v, %s)", label, ev.DisplayEmail, hint.IsGcpTos, ev.MatchLabel))
			} else {
				lines = append(lines, fmt.Sprintf("%s: ok (email=%s, %s)", label, ev.DisplayEmail, ev.MatchLabel))
			}
			subLines = append(subLines, fmt.Sprintf("%s: %s", label, ev.DisplaySummary))
			okCount++
			continue
		}

		if gid, trusted := trustedMap[inst.InstanceID]; trusted {
			lines = append(lines, fmt.Sprintf("%s: ok (single-account trusted instance, group=%s)", label, gid))
			subLines = append(subLines, fmt.Sprintf("%s: %s", label, i18n.T(lang, i18n.KeyDoctorT3SingleMode, gid)))
			okCount++
			continue
		}

		warnCount++
		lines = append(lines, fmt.Sprintf(
			"%s: warn (no OAuth token file & not in t3_instances; HasFileTokenStorageEnv=%v)",
			label, inst.HasFileTokenStorageEnv,
		))
		subLines = append(subLines, fmt.Sprintf("%s: %s", label, i18n.T(lang, i18n.KeyDoctorT3NeedAttr)))
		fixHints = append(fixHints, fmt.Sprintf(
			"For %s: set AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 in T3 provider env OR run `agy-fairshare trust --t3 %s`",
			displayInstID, displayInstID,
		))
		actions = append(actions, i18n.T(lang, i18n.KeyDoctorT3NeedAttrAct, label, displayInstID))
	}

	lines = append(lines, modeLines...)
	subLines = append(subLines, modeSubLines...)
	fixHints = append(fixHints, modeFixHints...)
	actions = append(actions, modeActions...)

	status := "ok"
	dispSummary := i18n.T(lang, i18n.KeyDoctorT3Ready, okCount, len(instances))
	if warnCount > 0 {
		status = "warn"
		dispSummary = i18n.T(lang, i18n.KeyDoctorT3ReadyNeedAttr, okCount, len(instances), warnCount)
	} else if modeWarn {
		status = "warn"
	}
	return DoctorCheck{
		Name:            "client_t3",
		Status:          status,
		Summary:         fmt.Sprintf("%d instance(s) discovered (%d ready, %d need account attribution)", len(instances), okCount, warnCount),
		Detail:          strings.Join(lines, "\n"),
		FixHint:         strings.Join(fixHints, "; "),
		displaySummary:  dispSummary,
		displaySubLines: subLines,
		displayAction:   strings.Join(actions, "\n"),
	}
}

func checkPluginStatus(st PluginStatus, dataDir string, lang i18n.Lang) DoctorCheck {
	turnPath := filepath.Join(dataDir, "state", "turn-accounts.jsonl")
	_, turnErr := os.Stat(turnPath)
	turnStatus := "absent"
	if turnErr == nil {
		turnStatus = "present"
	}

	if st.Installed {
		dispSummary := i18n.T(lang, i18n.KeyDoctorPluginActive, st.Version)
		if turnErr == nil {
			dispSummary = i18n.T(lang, i18n.KeyDoctorPluginActiveMarkers, st.Version)
		}
		return DoctorCheck{
			Name:           "plugin",
			Status:         "ok",
			Summary:        fmt.Sprintf("installed (v%s), turn-accounts.jsonl %s", st.Version, turnStatus),
			Detail:         fmt.Sprintf("dir: %s; script: %s", st.PluginDir, st.HookScriptPath),
			displaySummary: dispSummary,
		}
	}

	return DoctorCheck{
		Name:           "plugin",
		Status:         "warn",
		Summary:        fmt.Sprintf("native plugin not installed or incomplete (turn-accounts.jsonl %s)", turnStatus),
		Detail:         strings.Join(st.Issues, "; "),
		FixHint:        "Run `agy-fairshare install-plugin`",
		displaySummary: i18n.T(lang, i18n.KeyDoctorPluginMissing),
		displayAction:  i18n.T(lang, i18n.KeyDoctorPluginMissingAct),
	}
}

func checkLogsStatus(dataDir string, lang i18n.Lang) DoctorCheck {
	logPath := filepath.Join(dataDir, "logs", "collector.log")
	st, err := os.Stat(logPath)
	if err != nil {
		return DoctorCheck{
			Name:           "logs",
			Status:         "info",
			Summary:        "collector.log not yet created",
			Detail:         "path: " + logPath,
			displaySummary: i18n.T(lang, i18n.KeyDoctorLogsAbsent),
		}
	}
	return DoctorCheck{
		Name:           "logs",
		Status:         "ok",
		Summary:        fmt.Sprintf("collector.log present (%d bytes)", st.Size()),
		Detail:         "path: " + logPath,
		displaySummary: i18n.T(lang, i18n.KeyDoctorLogsPresent, formatDoctorBytes(st.Size()), st.ModTime().Local().Format("2006-01-02 15:04")),
	}
}

func formatDoctorBytes(n int64) string {
	switch {
	case n >= 1<<20:
		return fmt.Sprintf("%.1f MB", float64(n)/float64(1<<20))
	case n >= 1024:
		return fmt.Sprintf("%.1f KB", float64(n)/1024.0)
	default:
		return fmt.Sprintf("%d B", n)
	}
}

func checkServiceStatus(ctx context.Context, mgr *ServiceManager, lang i18n.Lang) DoctorCheck {
	st := mgr.Status(ctx)
	if st.Running {
		summary := fmt.Sprintf("%s running", st.ServiceName)
		dispSummary := i18n.T(lang, i18n.KeyDoctorSvcRunning)
		if st.PID > 0 {
			summary = fmt.Sprintf("%s running (pid=%d)", st.ServiceName, st.PID)
			dispSummary = i18n.T(lang, i18n.KeyDoctorSvcRunningPID, st.PID)
		} else if st.Detail != "" && !strings.HasPrefix(strings.ToLower(st.Detail), "running") {
			summary = fmt.Sprintf("%s running (%s)", st.ServiceName, st.Detail)
		}
		dispAction := ""
		if st.LingerHint != "" {
			dispAction = i18n.T(lang, i18n.KeyDoctorSvcLingerAct, st.LingerHint)
		}
		return DoctorCheck{
			Name:           "service",
			Status:         "ok",
			Summary:        summary,
			Detail:         fmt.Sprintf("unit: %s; log: %s", st.UnitPath, st.LogPath),
			FixHint:        st.LingerHint,
			displaySummary: dispSummary,
			displayAction:  dispAction,
		}
	}
	if st.Installed {
		return DoctorCheck{
			Name:           "service",
			Status:         "warn",
			Summary:        fmt.Sprintf("%s installed but not running (%s)", st.ServiceName, st.Detail),
			Detail:         fmt.Sprintf("unit: %s; log: %s", st.UnitPath, st.LogPath),
			FixHint:        "Run `agy-fairshare service start`",
			displaySummary: i18n.T(lang, i18n.KeyDoctorSvcStopped),
			displayAction:  i18n.T(lang, i18n.KeyDoctorSvcStoppedAct),
		}
	}
	return DoctorCheck{
		Name:           "service",
		Status:         "warn",
		Summary:        fmt.Sprintf("%s not installed (%s)", st.ServiceName, st.Detail),
		FixHint:        "Run `agy-fairshare service install`",
		displaySummary: i18n.T(lang, i18n.KeyDoctorSvcNotInstalled),
		displayAction:  i18n.T(lang, i18n.KeyDoctorSvcNotInstalledAct),
	}
}

func checkHubAndSpool(ctx context.Context, cfg *config.DeviceConfig, _ *config.TokenStore, dataDir string, httpClient *http.Client, redact bool, lang i18n.Lang) DoctorCheck {
	if cfg == nil || len(cfg.Groups) == 0 {
		return DoctorCheck{
			Name:           "hub",
			Status:         "info",
			Summary:        "skipped Hub check (no enrolled groups)",
			displaySummary: i18n.T(lang, i18n.KeyDoctorHubSkipped),
		}
	}

	if httpClient == nil {
		if c := syncer.NewClientWithProxy("", cfg.ProxyURL); c != nil && c.HTTPClient != nil {
			cloned := *c.HTTPClient
			cloned.Timeout = 8 * time.Second
			httpClient = &cloned
		} else {
			httpClient = &http.Client{Timeout: 8 * time.Second}
		}
	}

	seenHubs := make(map[string]struct{})
	var hubDetails []string
	var hubErrs []string
	var latencies []int64

	for _, g := range cfg.Groups {
		hubURL := strings.TrimRight(strings.TrimSpace(g.HubURL), "/")
		if hubURL == "" {
			continue
		}
		if _, ok := seenHubs[hubURL]; ok {
			continue
		}
		seenHubs[hubURL] = struct{}{}

		proxyLabel := formatHubProxyLabel(hubURL, cfg.ProxyURL, redact)
		displayHub := hubURL
		if redact {
			displayHub = redactHubURL(hubURL)
		}

		reqCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
		req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, hubURL+"/v1/health", nil)
		if err != nil {
			cancel()
			hubErrs = append(hubErrs, fmt.Sprintf("%s (%s): %v", displayHub, proxyLabel, err))
			continue
		}
		start := time.Now()
		resp, err := httpClient.Do(req)
		elapsed := time.Since(start)
		if err != nil {
			cancel()
			hubErrs = append(hubErrs, fmt.Sprintf("%s (%s) unreachable: %v", displayHub, proxyLabel, err))
			continue
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
		_ = resp.Body.Close()
		cancel()
		if readErr != nil {
			hubErrs = append(hubErrs, fmt.Sprintf("%s (%s) read error: %v", displayHub, proxyLabel, readErr))
			continue
		}
		if resp.StatusCode != http.StatusOK {
			hubErrs = append(hubErrs, fmt.Sprintf("%s (%s) HTTP %d", displayHub, proxyLabel, resp.StatusCode))
			continue
		}
		var health struct {
			OK      bool   `json:"ok"`
			Version string `json:"version"`
		}
		if err := json.Unmarshal(body, &health); err != nil || !health.OK {
			hubErrs = append(hubErrs, fmt.Sprintf("%s (%s) invalid health payload", displayHub, proxyLabel))
			continue
		}
		latencies = append(latencies, elapsed.Milliseconds())
		hubDetails = append(hubDetails, fmt.Sprintf("%s ok (v%s, %dms, %s)", displayHub, health.Version, elapsed.Milliseconds(), proxyLabel))
	}

	pendingCount := 0
	if vCount, _, err := spool.NewSpoolReadOnly(dataDir).InspectPending(); err == nil {
		pendingCount = vCount
	}

	latestWatermark := ""
	latestWatermarkLocal := i18n.T(lang, i18n.KeyDoctorHubNoWatermark)
	if syncStore, err := spool.NewSyncStore(dataDir); err == nil {
		var maxTS time.Time
		for _, g := range cfg.Groups {
			for _, key := range []string{config.BindingKey(g.HubURL, g.GroupID), g.GroupID} {
				if ts, ok := syncStore.GetWatermark(key); ok && ts.After(maxTS) {
					maxTS = ts
				}
			}
		}
		if !maxTS.IsZero() {
			latestWatermark = maxTS.UTC().Format("2006-01-02T15:04:05Z")
			latestWatermarkLocal = maxTS.Local().Format("2006-01-02 15:04")
		}
	}
	wmLabel := latestWatermark
	if wmLabel == "" {
		wmLabel = "none"
	}

	queueLabel := i18n.T(lang, i18n.KeyDoctorSpoolEmpty)
	if pendingCount > 0 {
		queueLabel = i18n.T(lang, i18n.KeyDoctorSpoolPending, pendingCount)
	}

	if len(hubErrs) > 0 {
		return DoctorCheck{
			Name:           "hub",
			Status:         "fail",
			Summary:        fmt.Sprintf("Hub health failed (%d error(s)); spool_pending=%d; watermark=%s", len(hubErrs), pendingCount, wmLabel),
			Detail:         strings.Join(append(hubErrs, hubDetails...), "; "),
			FixHint:        "Verify Hub URL, network connectivity, and TLS trust",
			displaySummary: i18n.T(lang, i18n.KeyDoctorHubUnreachable, queueLabel, latestWatermarkLocal),
			displayAction:  i18n.T(lang, i18n.KeyDoctorHubUnreachableAct),
		}
	}

	dispSummary := i18n.T(lang, i18n.KeyDoctorHubMultiOK, len(hubDetails), queueLabel, latestWatermarkLocal)
	if len(latencies) == 1 {
		dispSummary = i18n.T(lang, i18n.KeyDoctorHubSingleOK, latencies[0], queueLabel, latestWatermarkLocal)
	}
	return DoctorCheck{
		Name:           "hub",
		Status:         "ok",
		Summary:        fmt.Sprintf("%d Hub(s) healthy; spool_pending=%d; watermark=%s", len(hubDetails), pendingCount, wmLabel),
		Detail:         strings.Join(hubDetails, "; "),
		displaySummary: dispSummary,
	}
}

var (
	redactTokenRe       = regexp.MustCompile(`agy_dev_[A-Za-z0-9_-]+`)
	redactBearerRe      = regexp.MustCompile(`(?i)Bearer\s+[A-Za-z0-9_.-]+`)
	redactUnixHomeRe    = regexp.MustCompile(`/(?:Users|home)/[^/\s;,"']+`)
	redactWindowsHomeRe = regexp.MustCompile(`(?i)[A-Z]:\\Users\\[^\\\s;,"']+`)
	redactInlineEmailRe = regexp.MustCompile(`[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+`)
	redactAnyURLRe      = regexp.MustCompile(`(?i)\b(?:https?|socks(?:5h?)?)://[^\s;,"')><\]]+`)
	redactUserinfoRe    = regexp.MustCompile(`(?i)(://)[^/\s?;,"'#)><\]]+@`)
)

func redactInlineEmails(s string) string {
	if s == "" || !strings.Contains(s, "@") {
		return s
	}
	return redactInlineEmailRe.ReplaceAllStringFunc(s, func(match string) string {
		if strings.Contains(match, "***") {
			return match
		}
		return RedactEmail(match)
	})
}

func isLoopbackHostOrIP(host string) bool {
	h := strings.TrimSpace(strings.ToLower(host))
	if h == "localhost" {
		return true
	}
	if ip := net.ParseIP(h); ip != nil {
		return ip.IsLoopback()
	}
	return false
}

func redactHubURL(rawURL string) string {
	u, err := url.Parse(rawURL)
	if err != nil || u.Host == "" {
		if idx := strings.Index(rawURL, "://"); idx > 0 {
			scheme := strings.ToLower(strings.TrimSpace(rawURL[:idx]))
			if scheme != "" && !strings.ContainsAny(scheme, ":@/\\ \t\r\n") {
				return scheme + "://<redacted>"
			}
		}
		return "<redacted>"
	}
	host := u.Hostname()
	if isLoopbackHostOrIP(host) {
		if u.User != nil {
			return syncer.RedactProxyURL(u)
		}
		return rawURL
	}
	if u.Scheme == "" {
		return "<redacted>"
	}
	return u.Scheme + "://<redacted>"
}

func redactDoctorReport(report *DoctorReport, cfgPath, dataDir, homeDir, pluginDir string, svcDeps ServiceDeps, cfg *config.DeviceConfig, username string) {
	if report == nil {
		return
	}

	var hostNames []string
	if h, err := os.Hostname(); err == nil {
		h = strings.TrimSpace(h)
		if len(h) >= 3 {
			hostNames = append(hostNames, h)
		}
		if dot := strings.IndexByte(h, '.'); dot >= 3 {
			hostNames = append(hostNames, h[:dot])
		}
	}

	var homeCandidates []string
	addHome := func(raw string) {
		clean := strings.TrimRight(strings.TrimSpace(raw), `/\`)
		if clean == "" {
			return
		}
		for _, existing := range homeCandidates {
			if existing == clean {
				return
			}
		}
		homeCandidates = append(homeCandidates, clean)
		if resolved, err := filepath.EvalSymlinks(clean); err == nil {
			resolvedClean := strings.TrimRight(resolved, `/\`)
			if resolvedClean != "" && resolvedClean != clean {
				homeCandidates = append(homeCandidates, resolvedClean)
			}
		}
	}
	addHome(homeDir)
	if osHome, err := os.UserHomeDir(); err == nil {
		addHome(osHome)
	}

	isDefaultCollectorPath := func(p string) bool {
		clean := strings.TrimRight(filepath.Clean(p), `/\`)
		for _, hc := range homeCandidates {
			if hc == "" {
				continue
			}
			for _, rel := range []string{".agy-fairshare", ".gemini", ".t3"} {
				base := filepath.Join(hc, rel)
				if clean == base || strings.HasPrefix(clean, base+string(filepath.Separator)) {
					return true
				}
			}
		}
		return false
	}

	type pathRepl struct {
		from string
		to   string
	}
	var customPaths []pathRepl
	seenPaths := make(map[string]struct{})
	addCustomPath := func(raw, placeholder string) {
		trimmed := strings.TrimRight(strings.TrimSpace(raw), `/\`)
		if trimmed == "" || isDefaultCollectorPath(trimmed) {
			return
		}
		addOne := func(p string) {
			p = strings.TrimRight(p, `/\`)
			if p == "" || p == "/" || p == "." {
				return
			}
			if _, ok := seenPaths[p]; !ok {
				seenPaths[p] = struct{}{}
				customPaths = append(customPaths, pathRepl{from: p, to: placeholder})
			}
		}
		addOne(trimmed)
		addOne(filepath.Clean(trimmed))
		if resolved, err := filepath.EvalSymlinks(trimmed); err == nil {
			addOne(resolved)
		}
	}

	addCustomPath(cfgPath, "<redacted-path>/config.json")
	if cfgPath != "" {
		addCustomPath(config.TokensPathForConfig(cfgPath), "<redacted-path>/tokens.json")
		addCustomPath(filepath.Dir(cfgPath), "<redacted-dir>")
	}
	addCustomPath(dataDir, "<redacted-dir>")
	addCustomPath(pluginDir, "<redacted-plugin-dir>")
	addCustomPath(svcDeps.DataDir, "<redacted-dir>")
	addCustomPath(svcDeps.ConfigPath, "<redacted-path>/config.json")
	if cfg != nil {
		addCustomPath(cfg.T3AutoDiscovery.UserdataDir, "<redacted-t3-userdata>")
		addCustomPath(cfg.T3AutoDiscovery.CachesDir, "<redacted-t3-caches>")
		for _, eh := range cfg.T3AutoDiscovery.ExtraHomes {
			addCustomPath(eh, "<redacted-t3-home>")
		}
		for _, wr := range cfg.WatchRoots {
			addCustomPath(wr.Path, "<redacted-watch-root>")
		}
	}
	// Replace longest paths first so <cfgPath> becomes <redacted-path>/config.json before <dataDir>.
	sort.Slice(customPaths, func(i, j int) bool {
		return len(customPaths[i].from) > len(customPaths[j].from)
	})

	var proxyHosts []string
	seenProxyHost := make(map[string]struct{})
	addProxyToken := func(tok string, allowLoopback bool) {
		tok = strings.TrimSpace(tok)
		if tok == "" || len(tok) < 3 {
			return
		}
		if !allowLoopback && isLoopbackHostOrIP(tok) {
			return
		}
		if _, ok := seenProxyHost[tok]; !ok {
			seenProxyHost[tok] = struct{}{}
			proxyHosts = append(proxyHosts, tok)
		}
	}
	addProxyHost := func(h string) {
		addProxyToken(h, false)
	}
	collectProxyURLTokens := func(pu *url.URL) {
		if pu == nil {
			return
		}
		addProxyHost(pu.Hostname())
		if pu.Host != "" && !isLoopbackHostOrIP(pu.Hostname()) {
			addProxyToken(pu.Host, false)
		}
		if pu.User != nil {
			if uName := pu.User.Username(); uName != "" {
				addProxyToken(uName, true)
			}
			if uPass, ok := pu.User.Password(); ok && uPass != "" {
				addProxyToken(uPass, true)
			}
		}
	}
	if cfg != nil {
		if trimmedProxy := strings.TrimSpace(cfg.ProxyURL); trimmedProxy != "" && !strings.EqualFold(trimmedProxy, "direct") {
			if normalized, err := syncer.ValidateConfigProxy(trimmedProxy); err == nil && normalized != "" {
				if pu, pErr := url.Parse(normalized); pErr == nil {
					collectProxyURLTokens(pu)
				}
			}
		}
		for _, g := range cfg.Groups {
			if u, err := url.Parse(strings.TrimSpace(g.HubURL)); err == nil && u.Host != "" {
				addProxyHost(u.Hostname())
				if p, _, pErr := syncer.ResolveProxyForURLWithConfig(u, cfg.ProxyURL); pErr == nil && p != nil {
					collectProxyURLTokens(p)
				}
			}
		}
	}
	sort.Slice(proxyHosts, func(i, j int) bool {
		return len(proxyHosts[i]) > len(proxyHosts[j])
	})

	scrub := func(s string) string {
		if s == "" {
			return s
		}
		// Scrub custom paths BEFORE home replacement so custom dirs under $HOME
		// (e.g. $HOME/private-project/config.json) never leak custom folder names.
		for _, cp := range customPaths {
			s = strings.ReplaceAll(s, cp.from, cp.to)
		}
		for _, hc := range homeCandidates {
			if hc != "" {
				s = strings.ReplaceAll(s, hc, "~")
			}
		}
		s = redactUnixHomeRe.ReplaceAllString(s, "/Users/***")
		s = redactWindowsHomeRe.ReplaceAllString(s, `C:\Users\***`)
		s = redactTokenRe.ReplaceAllString(s, "***")
		s = redactBearerRe.ReplaceAllString(s, "Bearer ***")
		s = redactUserinfoRe.ReplaceAllString(s, "${1}")
		s = redactInlineEmails(s)
		s = redactAnyURLRe.ReplaceAllStringFunc(s, redactHubURL)
		s = redactUserinfoRe.ReplaceAllString(s, "${1}")
		for _, ph := range proxyHosts {
			s = strings.ReplaceAll(s, ph, "<redacted>")
		}
		for _, hn := range hostNames {
			if hn != "" && hn != "localhost" {
				s = strings.ReplaceAll(s, hn, "<host>")
			}
		}
		if len(strings.TrimSpace(username)) >= 3 {
			s = strings.ReplaceAll(s, username, "***")
		}
		if cfg != nil {
			for _, g := range cfg.Groups {
				if h := strings.TrimRight(strings.TrimSpace(g.HubURL), "/"); h != "" {
					if rh := redactHubURL(h); rh != h {
						s = strings.ReplaceAll(s, h, rh)
					}
				}
			}
		}
		return s
	}

	report.ConfigPath = scrub(report.ConfigPath)
	if strings.HasPrefix(report.ConfigPath, "/") && !strings.HasPrefix(report.ConfigPath, "/Users/***") {
		report.ConfigPath = "<redacted-path>/" + filepath.Base(report.ConfigPath)
	}
	for i := range report.Checks {
		c := &report.Checks[i]
		c.Summary = scrub(c.Summary)
		c.Detail = scrub(c.Detail)
		c.FixHint = scrub(c.FixHint)
		c.displaySummary = scrub(c.displaySummary)
		c.displayAction = scrub(c.displayAction)
		for j := range c.displaySubLines {
			c.displaySubLines[j] = scrub(c.displaySubLines[j])
		}
	}
}

func formatHubProxyLabel(hubURL, configProxy string, redact bool) string {
	u, err := url.Parse(hubURL)
	if err != nil {
		return "proxy=direct"
	}
	p, source, err := syncer.ResolveProxyForURLWithConfig(u, configProxy)
	if err != nil {
		return "proxy=invalid"
	}
	if source == "config:direct" {
		return "proxy=config:direct"
	}
	if p == nil || source == "direct" {
		return "proxy=direct"
	}
	redacted := syncer.RedactProxyURL(p)
	if redacted == "" {
		return "proxy=" + source
	}
	if redact {
		scheme := strings.TrimSpace(p.Scheme)
		if scheme == "" {
			scheme = "http"
		}
		redacted = scheme + "://<redacted>"
	}
	return fmt.Sprintf("proxy=%s:%s", source, redacted)
}

func collectFilterPaths(homeDir, goos string, groups []config.GroupBinding, extract func(config.AccountFilter) []string) []string {
	var paths []string
	seen := make(map[string]struct{})
	add := func(items []string) {
		for _, p := range items {
			p = strings.TrimSpace(p)
			if p == "" {
				continue
			}
			if _, ok := seen[p]; !ok {
				seen[p] = struct{}{}
				paths = append(paths, p)
			}
		}
	}
	for _, g := range groups {
		add(extract(g.AccountFilter))
	}
	add(extract(config.DefaultAccountFilter(homeDir, goos, nil, nil)))
	return paths
}

func collectAppStoragePaths(homeDir, goos string, groups []config.GroupBinding) []string {
	return collectFilterPaths(homeDir, goos, groups, func(f config.AccountFilter) []string {
		if f.AppStoragePath == nil {
			return nil
		}
		return []string{*f.AppStoragePath}
	})
}

func collectIDEVSCDBPaths(homeDir, goos string, groups []config.GroupBinding) []string {
	return collectFilterPaths(homeDir, goos, groups, func(f config.AccountFilter) []string {
		if f.IDEVSCDBPath == nil {
			return nil
		}
		return []string{*f.IDEVSCDBPath}
	})
}

func collectCLITokenPaths(homeDir, goos string, groups []config.GroupBinding) []string {
	return collectFilterPaths(homeDir, goos, groups, func(f config.AccountFilter) []string {
		return f.CLIOAuthTokenPaths
	})
}
