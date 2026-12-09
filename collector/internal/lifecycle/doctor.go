package lifecycle

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/parser"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/router"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/spool"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/syncer"
)

// DoctorOptions configures diagnostic checks performed by RunDoctor.
type DoctorOptions struct {
	ConfigPath  string
	DataDir     string
	HomeDir     string
	GOOS        string
	PluginDir   string
	ServiceDeps ServiceDeps
	HTTPClient  *http.Client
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

	warnCount, failCount := 0, 0
	for _, c := range r.Checks {
		switch c.Status {
		case "warn":
			warnCount++
		case "fail":
			failCount++
		}
	}

	statusLabel := "全部正常"
	switch r.OverallStatus {
	case "fail":
		if warnCount > 0 {
			statusLabel = fmt.Sprintf("需处理 (%d 项异常, %d 项警告)", failCount, warnCount)
		} else {
			statusLabel = fmt.Sprintf("需处理 (%d 项异常)", failCount)
		}
	case "warn":
		statusLabel = fmt.Sprintf("有 %d 项待注意", warnCount)
	}

	fmt.Fprintf(w, "agy-fairshare 体检报告  ·  状态: %s\n", statusLabel)
	if verbose && r.ConfigPath != "" {
		fmt.Fprintf(w, "配置文件: %s\n", r.ConfigPath)
	}

	byName := make(map[string]DoctorCheck, len(r.Checks))
	for _, c := range r.Checks {
		byName[c.Name] = c
	}

	baseOrder := []string{"config", "plugin", "service", "hub"}
	clientOrder := []string{"client_app", "client_ide", "client_cli", "client_t3"}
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
			renderCheckLine(w, c, verbose)
		}
	}

	renderSection("基础环境", baseOrder)
	renderSection("4 端账号识别（仅匹配家庭组邮箱的会话计费）", clientOrder)

	// Render any additional/custom checks not in the two standard sections.
	var extras []DoctorCheck
	for _, c := range r.Checks {
		if !rendered[c.Name] {
			extras = append(extras, c)
		}
	}
	if len(extras) > 0 {
		fmt.Fprintln(w, "\n其他检查")
		for _, c := range extras {
			renderCheckLine(w, c, verbose)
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
				label:  doctorDisplayLabel(c.Name),
				action: act,
			})
		}
	}

	if len(actions) > 0 {
		fmt.Fprintln(w, "\n待处理项")
		for i, a := range actions {
			lines := strings.Split(strings.TrimRight(a.action, "\n"), "\n")
			fmt.Fprintf(w, "  %d. [%s] %s\n", i+1, a.label, lines[0])
			for _, extra := range lines[1:] {
				fmt.Fprintf(w, "     %s\n", extra)
			}
		}
	}

	if !verbose {
		fmt.Fprintln(w, "\n提示：运行 `agy-fairshare doctor --verbose` 查看完整文件路径与底层详情。")
	}
}

func renderCheckLine(w io.Writer, c DoctorCheck, verbose bool) {
	icon := doctorStatusIcon(c.Status)
	label := padDisplayWidth(doctorDisplayLabel(c.Name), 17)
	summary := strings.TrimSpace(c.displaySummary)
	if summary == "" {
		summary = c.Summary
	}
	fmt.Fprintf(w, "  %s %s %s\n", icon, label, summary)

	for _, sub := range c.displaySubLines {
		fmt.Fprintf(w, "      · %s\n", sub)
	}
	if verbose && strings.TrimSpace(c.Detail) != "" {
		for _, line := range strings.Split(strings.TrimRight(c.Detail, "\n"), "\n") {
			fmt.Fprintf(w, "      [详情] %s\n", line)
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

func doctorDisplayLabel(name string) string {
	switch name {
	case "config":
		return "本地配置"
	case "plugin":
		return "防串账插件"
	case "service":
		return "后台自启服务"
	case "hub":
		return "云端同步"
	case "client_app":
		return "Antigravity App"
	case "client_ide":
		return "Antigravity IDE"
	case "client_cli":
		return "Antigravity CLI"
	case "client_t3":
		return "T3 Code"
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

func formatAccountMatchCN(email string, matched *config.GroupBinding, isGcpTos bool) string {
	if matched != nil {
		return fmt.Sprintf("计费中 (%s)", matched.GroupID)
	}
	if isGcpTos {
		return "不计费（企业/GCP 账号，已忽略）"
	}
	if strings.TrimSpace(email) == "" {
		return "未登录（暂不计费）"
	}
	return "不计费（非家庭组账号）"
}

func formatAccountSummaryCN(email string, matched *config.GroupBinding, isGcpTos bool) string {
	redacted := RedactEmail(email)
	matchCN := formatAccountMatchCN(email, matched, isGcpTos)
	if redacted == "" {
		return matchCN
	}
	return fmt.Sprintf("%s → %s", redacted, matchCN)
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

	report := DoctorReport{
		OverallStatus: "ok",
		ConfigPath:    cfgPath,
	}

	// 1. Config & tokens & revocations
	cfg, tokens, cfgCheck := checkConfigAndTokens(cfgPath, dataDir)
	report.Checks = append(report.Checks, cfgCheck)

	var groups []config.GroupBinding
	if cfg != nil {
		groups = cfg.Groups
	}
	rt := router.New(groups)

	pluginStatus := InspectPlugin(pluginDir, goos)

	// 2. Antigravity App
	appCheck, appExists := checkAppClient(homeDir, goos, groups, rt)
	report.Checks = append(report.Checks, appCheck)

	// 3. Antigravity IDE
	ideCheck := checkIDEClient(homeDir, goos, groups, rt, appExists, pluginStatus.Installed)
	report.Checks = append(report.Checks, ideCheck)

	// 4. Antigravity CLI
	cliCheck := checkCLIClient(homeDir, goos, cfg, groups, rt)
	report.Checks = append(report.Checks, cliCheck)

	// 5. T3 Code instances
	t3Check := checkT3Clients(homeDir, goos, cfg, groups, rt)
	report.Checks = append(report.Checks, t3Check)

	// 6. Native plugin
	pluginCheck := checkPluginStatus(pluginStatus, dataDir)
	report.Checks = append(report.Checks, pluginCheck)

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
	serviceCheck := checkServiceStatus(ctx, svcMgr)
	report.Checks = append(report.Checks, serviceCheck)

	// 8. Hub health, spool queue & latest watermark
	hubCheck := checkHubAndSpool(ctx, cfg, tokens, dataDir, opts.HTTPClient)
	report.Checks = append(report.Checks, hubCheck)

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
	return report
}

func checkConfigAndTokens(cfgPath, dataDir string) (*config.DeviceConfig, *config.TokenStore, DoctorCheck) {
	cfg, err := config.LoadConfig(cfgPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil, DoctorCheck{
				Name:           "config",
				Status:         "fail",
				Summary:        "device-config.json not found",
				Detail:         fmt.Sprintf("path: %s", cfgPath),
				FixHint:        "Run `agy-fairshare enroll --hub <url> --code <code>` first",
				displaySummary: "尚未绑定家庭组（找不到配置文件）",
				displayAction:  "运行 `agy-fairshare enroll --hub <Hub地址> --code <邀请码>` 完成绑定",
			}
		}
		return nil, nil, DoctorCheck{
			Name:           "config",
			Status:         "fail",
			Summary:        "failed to load device-config.json",
			Detail:         err.Error(),
			displaySummary: "配置文件读取失败",
			displayAction:  "运行 `agy-fairshare doctor --verbose` 查看详细错误信息",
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
			displaySummary: "设备凭证文件读取失败",
			displayAction:  "运行 `agy-fairshare doctor --verbose` 查看详细错误信息",
		}
	}

	if len(cfg.Groups) == 0 {
		return cfg, tokens, DoctorCheck{
			Name:           "config",
			Status:         "fail",
			Summary:        "0 bound family groups configured",
			FixHint:        "Run `agy-fairshare enroll --hub <url> --code <code>`",
			displaySummary: "已初始化但未绑定任何家庭组",
			displayAction:  "运行 `agy-fairshare enroll --hub <Hub地址> --code <邀请码>`",
		}
	}

	revStore, revErr := spool.NewRevocationStore(dataDir)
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
		if revErr == nil && revStore != nil {
			if (hasTok && (revStore.IsRevoked(bKey, tok) || revStore.IsRevoked(g.GroupID, tok))) ||
				(!hasTok && (revStore.HasEntry(bKey) || revStore.HasEntry(g.GroupID))) {
				revokedGroups = append(revokedGroups, g.GroupID)
			}
		}
		redacted := make([]string, 0, len(g.AccountFilter.FamilyEmails))
		for _, em := range g.AccountFilter.FamilyEmails {
			if r := RedactEmail(em); r != "" {
				redacted = append(redacted, r)
			}
		}
		groupSummaries = append(groupSummaries, fmt.Sprintf("%s (emails=%d %v, t3=%d, trusted=%v)",
			g.GroupID, len(redacted), redacted, len(g.AccountFilter.T3Instances), g.AccountFilter.TrustedClients))
	}

	if len(revokedGroups) > 0 {
		return cfg, tokens, DoctorCheck{
			Name:           "config",
			Status:         "fail",
			Summary:        fmt.Sprintf("%d group(s) loaded; REVOKED device token for %v", len(cfg.Groups), revokedGroups),
			Detail:         strings.Join(groupSummaries, "; "),
			FixHint:        "Re-enroll the revoked group(s) with a fresh enroll code from Web UI",
			displaySummary: fmt.Sprintf("设备凭证已被管理员吊销 (%s)", strings.Join(revokedGroups, ", ")),
			displayAction:  "在网页端「设备管理」重新生成邀请码，再运行 `agy-fairshare enroll` 重新绑定",
		}
	}
	if len(missingTokens) > 0 {
		return cfg, tokens, DoctorCheck{
			Name:           "config",
			Status:         "fail",
			Summary:        fmt.Sprintf("%d group(s) loaded; missing device token for %v", len(cfg.Groups), missingTokens),
			Detail:         strings.Join(groupSummaries, "; "),
			FixHint:        "Re-enroll missing group(s) via `agy-fairshare enroll`",
			displaySummary: fmt.Sprintf("缺少设备凭证 (%s)", strings.Join(missingTokens, ", ")),
			displayAction:  "运行 `agy-fairshare enroll` 重新绑定缺失凭证的家庭组",
		}
	}

	return cfg, tokens, DoctorCheck{
		Name:           "config",
		Status:         "ok",
		Summary:        fmt.Sprintf("%d bound group(s) loaded; tokens present, 0 revoked", len(cfg.Groups)),
		Detail:         strings.Join(groupSummaries, "; "),
		displaySummary: fmt.Sprintf("已绑定 %d 个家庭组 (%s) · 凭证正常", len(cfg.Groups), strings.Join(groupIDs, ", ")),
	}
}

func checkAppClient(homeDir, goos string, groups []config.GroupBinding, rt *router.Router) (DoctorCheck, bool) {
	paths := collectAppStoragePaths(homeDir, goos, groups)
	for _, p := range paths {
		if _, err := os.Stat(p); err == nil {
			hint, readErr := parser.ReadAppStorageHint(p)
			if readErr != nil {
				return DoctorCheck{
					Name:           "client_app",
					Status:         "warn",
					Summary:        fmt.Sprintf("app_storage.json found but unreadable (%v)", readErr),
					Detail:         "path: " + p,
					displaySummary: "检测到客户端，但账号文件无法读取",
					displayAction:  "运行 `agy-fairshare doctor --verbose` 查看账号文件读取错误",
				}, true
			}
			redacted := RedactEmail(hint.Email)
			if redacted == "" {
				redacted = "none"
			}
			matched, _ := rt.RouteVerified("antigravity-app", hint.Email, "", hint.IsGcpTos)
			matchLabel := "unmatched"
			if matched != nil {
				matchLabel = "group=" + matched.GroupID
			} else if hint.IsGcpTos {
				matchLabel = "ignored (GCP ToS enterprise account)"
			}
			status := "ok"
			if hint.Email == "" {
				status = "info"
			} else if matched == nil {
				status = "info"
			}
			return DoctorCheck{
				Name:           "client_app",
				Status:         status,
				Summary:        fmt.Sprintf("email=%s gcp_tos=%v (%s)", redacted, hint.IsGcpTos, matchLabel),
				Detail:         "path: " + p,
				displaySummary: formatAccountSummaryCN(hint.Email, matched, hint.IsGcpTos),
			}, true
		}
	}

	brainDir := filepath.Join(homeDir, ".gemini", "antigravity", "brain")
	if st, err := os.Stat(brainDir); err == nil && st.IsDir() {
		return DoctorCheck{
			Name:           "client_app",
			Status:         "warn",
			Summary:        "Antigravity brain directory exists, but app_storage.json was not found",
			Detail:         "checked: " + strings.Join(paths, ", "),
			displaySummary: "检测到对话目录，但尚未找到登录账号文件",
			displayAction:  "请先打开 Antigravity App 登录一次账号",
		}, false
	}

	return DoctorCheck{
		Name:           "client_app",
		Status:         "info",
		Summary:        "Antigravity App not detected",
		displaySummary: "未检测到安装",
	}, false
}

func checkIDEClient(homeDir, goos string, groups []config.GroupBinding, rt *router.Router, appExists, pluginInstalled bool) DoctorCheck {
	paths := collectIDEVSCDBPaths(homeDir, goos, groups)
	for _, p := range paths {
		if _, err := os.Stat(p); err == nil {
			hint, readErr := parser.ReadIDEVSCDBHint(p)
			redacted := RedactEmail(hint.Email)
			if redacted == "" {
				redacted = "none"
			}
			matched, _ := rt.RouteVerified("antigravity-ide", hint.Email, "", hint.IsGcpTos)
			matchLabel := "unmatched"
			if matched != nil {
				matchLabel = "group=" + matched.GroupID
			} else if hint.IsGcpTos {
				matchLabel = "ignored (GCP ToS enterprise account)"
			}

			if appExists && !pluginInstalled {
				detail := fmt.Sprintf("path: %s; both Antigravity App and IDE are present without native PreInvocation plugin", p)
				if readErr != nil {
					detail = fmt.Sprintf("%s (vscdb read note: %v)", detail, readErr)
				}
				return DoctorCheck{
					Name:           "client_ide",
					Status:         "warn",
					Summary:        fmt.Sprintf("email=%s gcp_tos=%v (%s); App+IDE both present without plugin", redacted, hint.IsGcpTos, matchLabel),
					Detail:         detail,
					FixHint:        "Run `agy-fairshare install-plugin` so per-turn account markers disambiguate App vs IDE",
					displaySummary: fmt.Sprintf("%s（与 App 共存但未装防串账插件）", formatAccountSummaryCN(hint.Email, matched, hint.IsGcpTos)),
					displayAction:  "运行 `agy-fairshare install-plugin`，防止 App 与 IDE 切换账号时混算",
				}
			}

			if readErr != nil {
				return DoctorCheck{
					Name:           "client_ide",
					Status:         "warn",
					Summary:        fmt.Sprintf("state.vscdb found but unreadable (%v)", readErr),
					Detail:         "path: " + p,
					displaySummary: "检测到 IDE，但登录状态文件无法读取",
					displayAction:  "运行 `agy-fairshare doctor --verbose` 查看 state.vscdb 读取错误",
				}
			}
			status := "ok"
			if hint.Email == "" || matched == nil {
				status = "info"
			}
			return DoctorCheck{
				Name:           "client_ide",
				Status:         status,
				Summary:        fmt.Sprintf("email=%s gcp_tos=%v (%s)", redacted, hint.IsGcpTos, matchLabel),
				Detail:         "path: " + p,
				displaySummary: formatAccountSummaryCN(hint.Email, matched, hint.IsGcpTos),
			}
		}
	}

	return DoctorCheck{
		Name:           "client_ide",
		Status:         "info",
		Summary:        "Antigravity IDE not detected",
		displaySummary: "未检测到安装",
	}
}

func checkCLIClient(homeDir, goos string, cfg *config.DeviceConfig, groups []config.GroupBinding, rt *router.Router) DoctorCheck {
	tokenPaths := collectCLITokenPaths(homeDir, goos, groups)
	for _, p := range tokenPaths {
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			hint, _ := parser.ReadOAuthTokenHint(p)
			if hint.Email != "" || hint.IsGcpTos {
				redacted := RedactEmail(hint.Email)
				if redacted == "" {
					redacted = "none"
				}
				matched, _ := rt.RouteVerified("antigravity-cli", hint.Email, "", hint.IsGcpTos)
				matchLabel := "unmatched"
				status := "info"
				if matched != nil {
					matchLabel = "group=" + matched.GroupID
					status = "ok"
				} else if hint.IsGcpTos {
					matchLabel = "ignored (GCP ToS enterprise account)"
				}
				return DoctorCheck{
					Name:           "client_cli",
					Status:         status,
					Summary:        fmt.Sprintf("OAuth token found: email=%s gcp_tos=%v (%s)", redacted, hint.IsGcpTos, matchLabel),
					Detail:         "token file: " + p,
					displaySummary: fmt.Sprintf("%s（隔离凭证文件）", formatAccountSummaryCN(hint.Email, matched, hint.IsGcpTos)),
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
			displaySummary: fmt.Sprintf("单账号信任模式 → 计费中 (%s)", strings.Join(trustedGroups, ", ")),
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
			displaySummary: "已检测到命令行会话，但尚未配置账号识别（暂不计费）",
			displayAction: "如需统计 CLI 用量，请二选一配置账号识别：\n" +
				"· 多账号切换：运行 agy 前设置 `export AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`\n" +
				"· 仅用家庭组单账号：运行 `agy-fairshare trust --cli`",
		}
	}

	return DoctorCheck{
		Name:           "client_cli",
		Status:         "info",
		Summary:        "Antigravity CLI not detected",
		displaySummary: "未检测到安装",
	}
}

func checkT3Clients(homeDir, goos string, cfg *config.DeviceConfig, groups []config.GroupBinding, rt *router.Router) DoctorCheck {
	userdataDir := filepath.Join(homeDir, ".t3", "userdata")
	cachesDir := filepath.Join(homeDir, ".t3", "caches")
	skipProxy := true
	if cfg != nil {
		if cfg.T3AutoDiscovery.UserdataDir != "" {
			userdataDir = cfg.T3AutoDiscovery.UserdataDir
		}
		if cfg.T3AutoDiscovery.CachesDir != "" {
			cachesDir = cfg.T3AutoDiscovery.CachesDir
		}
		skipProxy = cfg.T3AutoDiscovery.SkipProxyAndAPIKeyInstances
	}

	instances, err := parser.DiscoverT3Instances(userdataDir, cachesDir, skipProxy)
	if err != nil {
		return DoctorCheck{
			Name:           "client_t3",
			Status:         "warn",
			Summary:        fmt.Sprintf("failed to inspect T3 Code instances: %v", err),
			displaySummary: "读取 T3 Code 实例列表失败",
			displayAction:  "运行 `agy-fairshare doctor --verbose` 查看详细错误",
		}
	}
	if len(instances) == 0 {
		return DoctorCheck{
			Name:           "client_t3",
			Status:         "info",
			Summary:        "no T3 Code Antigravity instances discovered",
			displaySummary: "未检测到 Antigravity 实例",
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

	var lines []string
	var subLines []string
	var fixHints []string
	var cnActions []string
	warnCount := 0
	okCount := 0

	for _, inst := range instances {
		email := inst.AccountEmail
		isGcpTos := inst.IsGcpTos
		hasTokenFile := false
		if inst.OAuthTokenPath != "" {
			if st, statErr := os.Stat(inst.OAuthTokenPath); statErr == nil && !st.IsDir() {
				hasTokenFile = true
				if tokHint, err := parser.ReadOAuthTokenHint(inst.OAuthTokenPath); err == nil {
					if tokHint.Email != "" {
						email = tokHint.Email
					}
					if tokHint.IsGcpTos {
						isGcpTos = true
					}
				}
			}
		}

		label := fmt.Sprintf("%s (%s)", inst.DisplayName, inst.InstanceID)
		if hasTokenFile && (email != "" || isGcpTos) {
			redacted := RedactEmail(email)
			if redacted == "" {
				redacted = "none"
			}
			matched, _ := rt.RouteVerified("t3-code", email, inst.InstanceID, isGcpTos)
			matchLabel := "unmatched"
			if matched != nil {
				matchLabel = "group=" + matched.GroupID
			} else if isGcpTos {
				matchLabel = "ignored (GCP ToS)"
			}
			lines = append(lines, fmt.Sprintf("%s: ok (token file, email=%s, gcp_tos=%v, %s)", label, redacted, isGcpTos, matchLabel))
			subLines = append(subLines, fmt.Sprintf("%s: %s", label, formatAccountSummaryCN(email, matched, isGcpTos)))
			okCount++
			continue
		}

		if email != "" {
			redacted := RedactEmail(email)
			matched, _ := rt.RouteVerified("t3-code", email, inst.InstanceID, isGcpTos)
			matchLabel := "unmatched"
			if matched != nil {
				matchLabel = "group=" + matched.GroupID
			}
			lines = append(lines, fmt.Sprintf("%s: ok (email=%s, %s)", label, redacted, matchLabel))
			subLines = append(subLines, fmt.Sprintf("%s: %s", label, formatAccountSummaryCN(email, matched, isGcpTos)))
			okCount++
			continue
		}

		if gid, trusted := trustedMap[inst.InstanceID]; trusted {
			lines = append(lines, fmt.Sprintf("%s: ok (single-account trusted instance, group=%s)", label, gid))
			subLines = append(subLines, fmt.Sprintf("%s: 单账号信任 → 计费中 (%s)", label, gid))
			okCount++
			continue
		}

		warnCount++
		lines = append(lines, fmt.Sprintf(
			"%s: warn (no OAuth token file & not in t3_instances; HasFileTokenStorageEnv=%v)",
			label, inst.HasFileTokenStorageEnv,
		))
		subLines = append(subLines, fmt.Sprintf("%s: ! 未配置账号识别（暂不计费）", label))
		fixHints = append(fixHints, fmt.Sprintf(
			"For %s: set AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 in T3 provider env OR run `agy-fairshare trust --t3 %s`",
			inst.InstanceID, inst.InstanceID,
		))
		cnActions = append(cnActions, fmt.Sprintf(
			"实例 %s 需二选一配置账号识别：\n· 多账号：在 T3 该 Provider 环境变量添加 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`\n· 单账号：运行 `agy-fairshare trust --t3 %s`",
			label, inst.InstanceID,
		))
	}

	status := "ok"
	dispSummary := fmt.Sprintf("%d/%d 个实例已就绪", okCount, len(instances))
	if warnCount > 0 {
		status = "warn"
		dispSummary = fmt.Sprintf("%d/%d 个实例已就绪，%d 个待配置账号识别", okCount, len(instances), warnCount)
	}
	return DoctorCheck{
		Name:            "client_t3",
		Status:          status,
		Summary:         fmt.Sprintf("%d instance(s) discovered (%d ready, %d need account attribution)", len(instances), okCount, warnCount),
		Detail:          strings.Join(lines, "\n"),
		FixHint:         strings.Join(fixHints, "; "),
		displaySummary:  dispSummary,
		displaySubLines: subLines,
		displayAction:   strings.Join(cnActions, "\n"),
	}
}

func checkPluginStatus(st PluginStatus, dataDir string) DoctorCheck {
	turnPath := filepath.Join(dataDir, "turn-accounts.jsonl")
	_, turnErr := os.Stat(turnPath)
	turnStatus := "absent"
	if turnErr == nil {
		turnStatus = "present"
	}

	if st.Installed {
		dispSummary := fmt.Sprintf("已安装 v%s（生效中，首次对话后自动生成归属记录）", st.Version)
		if turnErr == nil {
			dispSummary = fmt.Sprintf("已安装 v%s（已记录逐轮账号归属）", st.Version)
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
		displaySummary: "未安装（同时用 App 和 IDE 切换账号时易串账）",
		displayAction:  "运行 `agy-fairshare install-plugin` 安装防串账插件",
	}
}

func checkServiceStatus(ctx context.Context, mgr *ServiceManager) DoctorCheck {
	st := mgr.Status(ctx)
	if st.Running {
		summary := fmt.Sprintf("%s running", st.ServiceName)
		dispSummary := "运行中"
		if st.PID > 0 {
			summary = fmt.Sprintf("%s running (pid=%d)", st.ServiceName, st.PID)
			dispSummary = fmt.Sprintf("运行中 (PID %d)", st.PID)
		} else if st.Detail != "" && !strings.HasPrefix(strings.ToLower(st.Detail), "running") {
			summary = fmt.Sprintf("%s running (%s)", st.ServiceName, st.Detail)
		}
		dispAction := ""
		if st.LingerHint != "" {
			dispAction = "Linux 退出登录后保持后台运行：" + st.LingerHint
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
			displaySummary: "已安装但未运行",
			displayAction:  "运行 `agy-fairshare service start` 启动后台采集服务",
		}
	}
	return DoctorCheck{
		Name:           "service",
		Status:         "warn",
		Summary:        fmt.Sprintf("%s not installed (%s)", st.ServiceName, st.Detail),
		FixHint:        "Run `agy-fairshare service install`",
		displaySummary: "未安装（关闭终端后不会自动上报）",
		displayAction:  "运行 `agy-fairshare service install` 开启开机自启",
	}
}

func checkHubAndSpool(ctx context.Context, cfg *config.DeviceConfig, _ *config.TokenStore, dataDir string, httpClient *http.Client) DoctorCheck {
	if cfg == nil || len(cfg.Groups) == 0 {
		return DoctorCheck{
			Name:           "hub",
			Status:         "info",
			Summary:        "skipped Hub check (no enrolled groups)",
			displaySummary: "未检查（尚未绑定家庭组）",
		}
	}

	if httpClient == nil {
		if c := syncer.NewClient(""); c != nil && c.HTTPClient != nil {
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

		proxyLabel := formatHubProxyLabel(hubURL)

		reqCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
		req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, hubURL+"/v1/health", nil)
		if err != nil {
			cancel()
			hubErrs = append(hubErrs, fmt.Sprintf("%s (%s): %v", hubURL, proxyLabel, err))
			continue
		}
		start := time.Now()
		resp, err := httpClient.Do(req)
		elapsed := time.Since(start)
		if err != nil {
			cancel()
			hubErrs = append(hubErrs, fmt.Sprintf("%s (%s) unreachable: %v", hubURL, proxyLabel, err))
			continue
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
		_ = resp.Body.Close()
		cancel()
		if readErr != nil {
			hubErrs = append(hubErrs, fmt.Sprintf("%s (%s) read error: %v", hubURL, proxyLabel, readErr))
			continue
		}
		if resp.StatusCode != http.StatusOK {
			hubErrs = append(hubErrs, fmt.Sprintf("%s (%s) HTTP %d", hubURL, proxyLabel, resp.StatusCode))
			continue
		}
		var health struct {
			OK      bool   `json:"ok"`
			Version string `json:"version"`
		}
		if err := json.Unmarshal(body, &health); err != nil || !health.OK {
			hubErrs = append(hubErrs, fmt.Sprintf("%s (%s) invalid health payload", hubURL, proxyLabel))
			continue
		}
		latencies = append(latencies, elapsed.Milliseconds())
		hubDetails = append(hubDetails, fmt.Sprintf("%s ok (v%s, %dms, %s)", hubURL, health.Version, elapsed.Milliseconds(), proxyLabel))
	}

	pendingCount := 0
	if sp, err := spool.NewSpool(dataDir); err == nil {
		if pendingGroups, err := sp.PendingGroups(); err == nil {
			for _, pg := range pendingGroups {
				if n, err := sp.Len(pg); err == nil {
					pendingCount += n
				}
			}
		}
	}

	latestWatermark := ""
	latestWatermarkCN := "暂无同步记录"
	if wm, err := spool.NewWatermarkStore(dataDir); err == nil {
		var maxTS time.Time
		for _, g := range cfg.Groups {
			for _, key := range []string{config.BindingKey(g.HubURL, g.GroupID), g.GroupID} {
				if ts, ok := wm.Get(key); ok && ts.After(maxTS) {
					maxTS = ts
				}
			}
		}
		if !maxTS.IsZero() {
			latestWatermark = maxTS.UTC().Format("2006-01-02T15:04:05Z")
			latestWatermarkCN = maxTS.Local().Format("2006-01-02 15:04")
		}
	}
	wmLabel := latestWatermark
	if wmLabel == "" {
		wmLabel = "none"
	}

	queueCN := "队列已清空"
	if pendingCount > 0 {
		queueCN = fmt.Sprintf("待补传 %d 条", pendingCount)
	}

	if len(hubErrs) > 0 {
		return DoctorCheck{
			Name:           "hub",
			Status:         "fail",
			Summary:        fmt.Sprintf("Hub health failed (%d error(s)); spool_pending=%d; watermark=%s", len(hubErrs), pendingCount, wmLabel),
			Detail:         strings.Join(append(hubErrs, hubDetails...), "; "),
			FixHint:        "Verify Hub URL, network connectivity, and TLS trust",
			displaySummary: fmt.Sprintf("无法连接 Hub · %s · 最近同步 %s", queueCN, latestWatermarkCN),
			displayAction:  "检查 Hub 地址与网络连通性；未开 TUN 时开启系统代理即可自动识别；若已开 TUN 且同时开启 Tailscale 仍超时，请检查代理 DNS/规则是否命中 workers.dev（加 --verbose 查看报错与代理模式）",
		}
	}

	connCN := fmt.Sprintf("%d 个 Hub 连接正常", len(hubDetails))
	if len(latencies) == 1 {
		connCN = fmt.Sprintf("连接正常 (%dms)", latencies[0])
	}
	return DoctorCheck{
		Name:           "hub",
		Status:         "ok",
		Summary:        fmt.Sprintf("%d Hub(s) healthy; spool_pending=%d; watermark=%s", len(hubDetails), pendingCount, wmLabel),
		Detail:         strings.Join(hubDetails, "; "),
		displaySummary: fmt.Sprintf("%s · %s · 最近同步 %s", connCN, queueCN, latestWatermarkCN),
	}
}

func formatHubProxyLabel(hubURL string) string {
	u, err := url.Parse(hubURL)
	if err != nil {
		return "proxy=direct"
	}
	p, source, err := syncer.ResolveProxyForURL(u)
	if err != nil {
		return "proxy=invalid"
	}
	if p == nil || source == "direct" {
		return "proxy=direct"
	}
	redacted := syncer.RedactProxyURL(p)
	if redacted == "" {
		return "proxy=" + source
	}
	return fmt.Sprintf("proxy=%s:%s", source, redacted)
}

func collectAppStoragePaths(homeDir, goos string, groups []config.GroupBinding) []string {
	var paths []string
	seen := make(map[string]struct{})
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		if _, ok := seen[p]; !ok {
			seen[p] = struct{}{}
			paths = append(paths, p)
		}
	}
	for _, g := range groups {
		if g.AccountFilter.AppStoragePath != nil {
			add(*g.AccountFilter.AppStoragePath)
		}
	}
	def := config.DefaultAccountFilter(homeDir, goos, nil, nil)
	if def.AppStoragePath != nil {
		add(*def.AppStoragePath)
	}
	return paths
}

func collectIDEVSCDBPaths(homeDir, goos string, groups []config.GroupBinding) []string {
	var paths []string
	seen := make(map[string]struct{})
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		if _, ok := seen[p]; !ok {
			seen[p] = struct{}{}
			paths = append(paths, p)
		}
	}
	for _, g := range groups {
		if g.AccountFilter.IDEVSCDBPath != nil {
			add(*g.AccountFilter.IDEVSCDBPath)
		}
	}
	def := config.DefaultAccountFilter(homeDir, goos, nil, nil)
	if def.IDEVSCDBPath != nil {
		add(*def.IDEVSCDBPath)
	}
	return paths
}

func collectCLITokenPaths(homeDir, goos string, groups []config.GroupBinding) []string {
	var paths []string
	seen := make(map[string]struct{})
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		if _, ok := seen[p]; !ok {
			seen[p] = struct{}{}
			paths = append(paths, p)
		}
	}
	for _, g := range groups {
		for _, p := range g.AccountFilter.CLIOAuthTokenPaths {
			add(p)
		}
	}
	def := config.DefaultAccountFilter(homeDir, goos, nil, nil)
	for _, p := range def.CLIOAuthTokenPaths {
		add(p)
	}
	return paths
}
