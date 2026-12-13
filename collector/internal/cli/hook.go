package cli

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/identity"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/spool"
)

type preInvocationHookInput struct {
	ConversationID  string `json:"conversationId"`
	TranscriptPath  string `json:"transcriptPath"`
	InitialNumSteps int    `json:"initialNumSteps"`
	HookEventName   string `json:"hookEventName"`
}

type hookInjectOutput struct {
	InjectSteps []hookInjectStep `json:"injectSteps"`
}

// NOTE: Use `errorMessage` (without `terminationBehavior: "terminate"`) rather than
// `systemMessage.metadata.user_markdown` or bare `systemMessage`:
//   - `metadata.user_markdown` triggers an upstream panic in Antigravity 2.38.0
//     (`utils.ScrubInternalFields`: "type mismatch: cannot convert string to message").
//   - Bare `systemMessage` is collapsed behind an opaque "Hook Json PreInvocation >" row.
//   - `errorMessage` (non-terminating) renders expanded directly to the user with 0 model tokens
//     and allows the turn to proceed normally. It is skipped for antigravity-cli so non-interactive
//     `agy -p` runs never receive a non-zero exit code.
type hookInjectStep struct {
	ErrorMessage *hookErrorMessage `json:"errorMessage,omitempty"`
}

type hookErrorMessage struct {
	UserMessage string `json:"userMessage"`
}

func writeEmptyHookResponse(stdout io.Writer) int {
	_, _ = fmt.Fprintln(stdout, "{}")
	return 0
}

func cmdHook(args []string, stdin io.Reader, stdout, _ io.Writer) int {
	if len(args) == 0 || args[0] != "pre-invocation" {
		return writeEmptyHookResponse(stdout)
	}
	return cmdHookPreInvocation(args[1:], stdin, stdout)
}

func cmdHookPreInvocation(args []string, stdin io.Reader, stdout io.Writer) int {
	fs := flag.NewFlagSet("hook pre-invocation", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var configFlag string
	fs.StringVar(&configFlag, "config", "", "Path to config.json")
	if err := fs.Parse(args); err != nil {
		return writeEmptyHookResponse(stdout)
	}

	var input preInvocationHookInput
	hasInput := false
	if stdin != nil {
		rawStdin, err := io.ReadAll(io.LimitReader(stdin, 1<<20))
		if err != nil {
			return writeEmptyHookResponse(stdout)
		}
		trimmedStdin := bytes.TrimSpace(rawStdin)
		if len(trimmedStdin) > 0 {
			if err := json.Unmarshal(trimmedStdin, &input); err != nil {
				return writeEmptyHookResponse(stdout)
			}
			hasInput = true
		}
	}

	statePath := ""
	dataDir := ""
	hookClientApp := ""
	if hasInput {
		if cfgPath, err := resolveConfigPath(configFlag); err == nil {
			dataDir = filepath.Dir(cfgPath)
			if cfg, err := config.LoadConfig(cfgPath); err == nil {
				resolver := identity.NewResolver()
				clientApp, hint, isT3, transientErr := resolveHookIdentity(resolver, cfg, input.TranscriptPath)
				hookClientApp = clientApp

				var target *config.GroupBinding
				var verified bool
				if clientApp != "" {
					target, verified = identity.NewRouter(cfg.Groups).RouteVerified(clientApp, hint.AccountEmail, hint.T3InstanceID, hint.IsGcpTos)
					if target != nil {
						statePath = strings.TrimSpace(target.StateCachePath)
					}
				}

				// Keep hook O(1) append-only (NEVER call CompactIfNeeded here).
				// Record explicit "none" cutoff on empty/non-family/untrusted states so
				// same-window account switches never stick to a prior family account.
				if !isT3 && strings.TrimSpace(input.TranscriptPath) != "" {
					offset := int64(0)
					if st, statErr := os.Stat(input.TranscriptPath); statErr == nil && !st.IsDir() {
						offset = st.Size()
					}
					if turnStore, storeErr := spool.NewTurnAccountStore(dataDir); storeErr == nil {
						nowTS := time.Now().UTC().Format("2006-01-02T15:04:05Z")
						if !transientErr && target != nil && hint.AccountEmail != "" {
							_, _ = turnStore.RecordIfChanged(spool.TurnAccountMarker{
								Path:     input.TranscriptPath,
								Offset:   offset,
								Step:     input.InitialNumSteps,
								Account:  hint.AccountEmail,
								Client:   clientApp,
								IsGcpTos: hint.IsGcpTos,
								TS:       nowTS,
							})
						} else if !transientErr && target != nil && verified && hint.AccountEmail == "" && !hint.IsGcpTos {
							_, _ = turnStore.RecordIfChanged(spool.TurnAccountMarker{
								Path:       input.TranscriptPath,
								Offset:     offset,
								Step:       input.InitialNumSteps,
								Client:     clientApp,
								TrustedCLI: true,
								BindingID:  config.BindingKey(target.HubURL, target.GroupID),
								TS:         nowTS,
							})
						} else {
							_, _ = turnStore.RecordNoneForClient(input.TranscriptPath, offset, input.InitialNumSteps, clientApp, nowTS)
						}
					}
				}
			}
		}
	}
	if statePath == "" {
		statePath = strings.TrimSpace(os.Getenv("AGY_FAIRSHARE_STATE"))
	}
	if statePath == "" {
		return writeEmptyHookResponse(stdout)
	}

	rawState, err := os.ReadFile(statePath)
	if err != nil {
		return writeEmptyHookResponse(stdout)
	}
	var st model.LocalStateCache
	if err := json.Unmarshal(rawState, &st); err != nil {
		return writeEmptyHookResponse(stdout)
	}

	// Skip injecting errorMessage for Antigravity CLI so non-interactive `agy -p`
	// never exits with a non-zero status code; CLI users can use `/statusline`.
	if hookClientApp == "antigravity-cli" {
		return writeEmptyHookResponse(stdout)
	}

	groupKey := strings.TrimSpace(st.GroupID)
	if groupKey == "" {
		groupKey = statePath
	}

	switch st.Status {
	case "WARN_80", "WARN_95":
		if st.AdvisoryMarkdown == "" {
			return writeEmptyHookResponse(stdout)
		}
		// Deduplicate WARN_80 / WARN_95: show once per tier per window reset cycle.
		if dataDir != "" && !claimHookWarnOnce(dataDir, groupKey, st) {
			return writeEmptyHookResponse(stdout)
		}
		return writeHookAdvisory(stdout, formatHookAdvisoryMessage(st))

	case "OVER_100", "OVER_REPEAT":
		if st.AdvisoryMarkdown == "" {
			return writeEmptyHookResponse(stdout)
		}
		// OVER_100 / OVER_REPEAT: show on every turn so over-quota spend stays visible.
		return writeHookAdvisory(stdout, formatHookAdvisoryMessage(st))

	default:
		// Clear seen marker once back to OK so a future WARN_80 in a new cycle fires cleanly.
		if dataDir != "" {
			clearHookWarnSeen(dataDir, groupKey)
		}
	}
	return writeEmptyHookResponse(stdout)
}

type hookAdvisorySeenEntry struct {
	Status   string `json:"status"`
	CycleKey string `json:"cycle_key"`
}

func hookAdvisorySeenPath(dataDir string) string {
	return filepath.Join(dataDir, "state", "hook-seen.json")
}

func hookAdvisoryCycleKey(st model.LocalStateCache) string {
	type winEntry struct {
		label string
		win   model.WindowSnapshot
	}
	all := []winEntry{
		{"g5h", st.Pools.Gemini.W5h},
		{"g7d", st.Pools.Gemini.W7d},
		{"3p5h", st.Pools.ThirdP.W5h},
		{"3p7d", st.Pools.ThirdP.W7d},
	}

	var matched []string
	var fallback []string
	for _, item := range all {
		reset := "none"
		if item.win.ResetAt != nil && strings.TrimSpace(*item.win.ResetAt) != "" {
			reset = strings.TrimSpace(*item.win.ResetAt)
		}
		if item.win.Status == st.Status {
			matched = append(matched, item.label+":"+reset)
		}
		if reset != "none" {
			fallback = append(fallback, item.label+":"+reset)
		}
	}
	if len(matched) > 0 {
		return strings.Join(matched, "|")
	}
	if len(fallback) > 0 {
		return "all|" + strings.Join(fallback, "|")
	}
	return "static"
}

// claimHookWarnOnce tracks once-per-cycle hook advisories on a best-effort lock-free basis
// to preserve the <50ms PreInvocation hook budget without contending on the daemon lock.
func claimHookWarnOnce(dataDir, groupKey string, st model.LocalStateCache) bool {
	seenPath := hookAdvisorySeenPath(dataDir)
	seen := make(map[string]hookAdvisorySeenEntry)
	if raw, err := os.ReadFile(seenPath); err == nil {
		_ = json.Unmarshal(raw, &seen)
	}
	cycleKey := hookAdvisoryCycleKey(st)
	if prev, ok := seen[groupKey]; ok && prev.Status == st.Status && prev.CycleKey == cycleKey {
		return false
	}
	if len(seen) >= 200 {
		seen = make(map[string]hookAdvisorySeenEntry)
	}
	seen[groupKey] = hookAdvisorySeenEntry{
		Status:   st.Status,
		CycleKey: cycleKey,
	}
	if raw, err := json.Marshal(seen); err == nil {
		_ = fsutil.WriteFileAtomic(seenPath, append(raw, '\n'), 0o600)
	}
	return true
}

func clearHookWarnSeen(dataDir, groupKey string) {
	seenPath := hookAdvisorySeenPath(dataDir)
	raw, err := os.ReadFile(seenPath)
	if err != nil {
		return
	}
	seen := make(map[string]hookAdvisorySeenEntry)
	if err := json.Unmarshal(raw, &seen); err != nil {
		return
	}
	if _, ok := seen[groupKey]; !ok {
		return
	}
	delete(seen, groupKey)
	if out, err := json.Marshal(seen); err == nil {
		_ = fsutil.WriteFileAtomic(seenPath, append(out, '\n'), 0o600)
	}
}

func formatHookAdvisoryMessage(st model.LocalStateCache) string {
	msg := strings.TrimSpace(st.AdvisoryMarkdown)
	if msg == "" {
		return ""
	}
	switch st.Status {
	case "WARN_80", "WARN_95":
		if strings.HasPrefix(msg, "🟠") {
			return msg
		}
		return "🟠 " + msg
	case "OVER_100", "OVER_REPEAT":
		if strings.HasPrefix(msg, "🔴") {
			return msg
		}
		return "🔴 " + msg
	default:
		return msg
	}
}

func writeHookAdvisory(stdout io.Writer, msg string) int {
	out := hookInjectOutput{
		InjectSteps: []hookInjectStep{{
			ErrorMessage: &hookErrorMessage{
				UserMessage: msg,
			},
		}},
	}
	rawOut, err := json.Marshal(out)
	if err != nil {
		return writeEmptyHookResponse(stdout)
	}
	_, _ = fmt.Fprintln(stdout, string(rawOut))
	return 0
}

func resolveHookIdentity(resolver *identity.Resolver, cfg *config.DeviceConfig, transcriptPath string) (clientApp string, hint identity.Hint, isT3 bool, transientErr bool) {
	trimmedPath := strings.TrimSpace(transcriptPath)
	if trimmedPath == "" || cfg == nil {
		return "", identity.Hint{}, false, false
	}

	// 1. Check all configured/discovered T3 Code homes FIRST so custom T3CODE_HOME / --base-dir
	//    paths are accurately resolved as t3-code and never fall through to "/antigravity/".
	if src := resolveT3HookSource(resolver, cfg, trimmedPath); src.ClientApp != "" {
		h, tErr := resolver.Resolve(cfg, src)
		return "t3-code", h, true, tErr
	}

	slashedLower := strings.ToLower(filepath.ToSlash(filepath.Clean(trimmedPath)))
	switch {
	case strings.Contains(slashedLower, "/.t3/userdata/"),
		strings.Contains(slashedLower, "/providers/antigravity/") && strings.Contains(slashedLower, "/antigravity-acp/"):
		// Structural T3 Code fallback (e.g. unconfigured custom T3CODE_HOME): never misclassify
		// as antigravity-app or write bogus turn-accounts markers.
		return "t3-code", identity.Hint{}, true, false

	case strings.Contains(slashedLower, "/antigravity-cli/"):
		h, tErr := resolver.Resolve(cfg, identity.Source{ClientApp: "antigravity-cli", RootPath: trimmedPath})
		return "antigravity-cli", h, false, tErr

	case strings.Contains(slashedLower, "/antigravity-ide/"):
		h, tErr := resolver.Resolve(cfg, identity.Source{ClientApp: "antigravity-ide", RootPath: trimmedPath})
		return "antigravity-ide", h, false, tErr

	case strings.Contains(slashedLower, "/antigravity/"):
		isVSCode := os.Getenv("VSCODE_IPC_HOOK") != "" ||
			os.Getenv("VSCODE_PID") != "" ||
			strings.EqualFold(os.Getenv("TERM_PROGRAM"), "vscode")
		clientApp = "antigravity-app"
		if isVSCode {
			clientApp = "antigravity-ide"
		}
		h, tErr := resolver.Resolve(cfg, identity.Source{ClientApp: clientApp, RootPath: trimmedPath})
		return clientApp, h, false, tErr
	}

	// Fallback: match against configured WatchRoots if non-standard path layout is used.
	cleanTx := filepath.Clean(trimmedPath)
	for _, wr := range cfg.WatchRoots {
		if !wr.Enabled || strings.TrimSpace(wr.Path) == "" {
			continue
		}
		cleanRoot := filepath.Clean(wr.Path)
		if cleanTx == cleanRoot || strings.HasPrefix(cleanTx, cleanRoot+string(filepath.Separator)) {
			h, tErr := resolver.Resolve(cfg, identity.Source{ClientApp: wr.ClientApp, RootPath: cleanRoot})
			return wr.ClientApp, h, wr.ClientApp == "t3-code", tErr
		}
	}

	return "", identity.Hint{}, false, false
}

func resolveT3HookSource(resolver *identity.Resolver, cfg *config.DeviceConfig, transcriptPath string) identity.Source {
	if cfg == nil || !cfg.T3AutoDiscovery.Enabled {
		return identity.Source{}
	}
	cleanTx := filepath.Clean(transcriptPath)
	for _, home := range cfg.T3AutoDiscovery.ResolveHomes(os.Getenv("T3CODE_HOME")) {
		instances, err := resolver.DiscoverT3Instances(
			home.UserdataDir,
			home.CachesDir,
			cfg.T3AutoDiscovery.SkipProxyAndAPIKeyInstances,
		)
		if err != nil {
			continue
		}
		for _, inst := range instances {
			cleanBrain := filepath.Clean(inst.BrainDir)
			if cleanTx == cleanBrain || strings.HasPrefix(cleanTx, cleanBrain+string(filepath.Separator)) {
				return identity.Source{
					ClientApp:      "t3-code",
					T3InstanceID:   inst.InstanceID,
					OAuthTokenPath: inst.OAuthTokenPath,
					AccountEmail:   inst.AccountEmail,
					IsGcpTos:       inst.IsGcpTos,
				}
			}
		}
	}
	return identity.Source{}
}
