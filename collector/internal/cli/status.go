package cli

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"math"
	"os"
	"strings"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/i18n"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
)

type statusTarget struct {
	raw        []byte
	bindingKey string
}

func cmdStatus(args []string, flagLang string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("status", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		configFlag string
		groupID    string
		jsonOut    bool
		verbose    bool
	)
	fs.StringVar(&configFlag, "config", "", "Path to config.json")
	fs.StringVar(&groupID, "group", "", "Filter to a specific group_id")
	fs.BoolVar(&jsonOut, "json", false, "Output raw JSON state cache (fast path for hooks)")
	fs.BoolVar(&verbose, "verbose", false, "Show raw technical details (IDs, timestamps, raw USD & calibration mode)")
	fs.BoolVar(&verbose, "v", false, "Alias for --verbose")

	if err := fs.Parse(args); err != nil {
		return 2
	}

	// Ultra-fast direct path when AGY_FAIRSHARE_STATE is set and no --group filter is requested.
	if envPath := strings.TrimSpace(os.Getenv("AGY_FAIRSHARE_STATE")); envPath != "" && groupID == "" && configFlag == "" {
		lang := i18n.Detect(flagLang, "")
		raw, err := os.ReadFile(envPath)
		if err != nil {
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyStatusErrReadCache, envPath, err))
			return 1
		}
		return renderStatusPayload([]statusTarget{{raw: raw}}, jsonOut, verbose, lang, stdout, stderr)
	}

	cfgPath, err := resolveConfigPath(configFlag)
	if err != nil {
		lang := i18n.Detect(flagLang, "")
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyErrPrefix, err))
		return 1
	}

	// Read-only path: device-config.json and state-cache-*.json are updated atomically
	// via temp-file rename, so status MUST NOT acquire the exclusive daemon write lock.
	cfg, err := config.LoadConfig(cfgPath)
	if err != nil {
		lang := i18n.Detect(flagLang, "")
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyErrLoadConfig, err))
		return 1
	}
	lang := resolveLangWithConfig(flagLang, cfg)

	var targets []config.GroupBinding
	if groupID != "" {
		g := cfg.FindGroup(groupID)
		if g == nil {
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyStatusErrGroupNotFound, groupID))
			return 1
		}
		targets = []config.GroupBinding{*g}
	} else {
		targets = cfg.Groups
	}

	if len(targets) == 0 {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyStatusErrNoGroups))
		return 1
	}

	payloads := make([]statusTarget, 0, len(targets))
	for _, g := range targets {
		raw, err := os.ReadFile(g.StateCachePath)
		if err != nil {
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyStatusErrStateUnavail, g.GroupID, err))
			continue
		}
		payloads = append(payloads, statusTarget{
			raw:        raw,
			bindingKey: config.BindingKey(g.HubURL, g.GroupID),
		})
	}
	if len(payloads) == 0 {
		return 1
	}

	return renderStatusPayload(payloads, jsonOut, verbose, lang, stdout, stderr)
}

func renderStatusPayload(targets []statusTarget, jsonOut, verbose bool, lang i18n.Lang, stdout, stderr io.Writer) int {
	if jsonOut {
		if len(targets) == 1 {
			trimmed := strings.TrimSpace(string(targets[0].raw))
			fmt.Fprintln(stdout, trimmed)
			return 0
		}
		items := make([]json.RawMessage, 0, len(targets))
		for _, t := range targets {
			items = append(items, json.RawMessage(strings.TrimSpace(string(t.raw))))
		}
		enc := json.NewEncoder(stdout)
		enc.SetIndent("", "  ")
		if err := enc.Encode(items); err != nil {
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyStatusErrEncodeJSON, err))
			return 1
		}
		return 0
	}

	now := nowFunc()
	for i, tgt := range targets {
		var st model.LocalStateCache
		if err := json.Unmarshal(tgt.raw, &st); err != nil {
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyStatusErrParseCache, err))
			return 1
		}
		if i > 0 {
			fmt.Fprintln(stdout, "")
		}

		groupDisplay := strings.TrimSpace(st.GroupName)
		if groupDisplay == "" {
			groupDisplay = st.GroupID
		}
		memberDisplay := strings.TrimSpace(st.UserID)
		if memberDisplay == "" {
			memberDisplay = "-"
		}

		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyStatusHeader, groupDisplay, memberDisplay))
		if strings.TrimSpace(st.AdvisoryMarkdown) != "" {
			fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyStatusAdvisory, st.AdvisoryMarkdown))
		}

		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyStatusPoolGemini))
		printWindowLine(stdout, lang, i18n.T(lang, i18n.KeyStatusWindow5h), st.Pools.Gemini.W5h, now)
		printWindowLine(stdout, lang, i18n.T(lang, i18n.KeyStatusWindow7d), st.Pools.Gemini.W7d, now)

		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyStatusPoolThirdP))
		printWindowLine(stdout, lang, i18n.T(lang, i18n.KeyStatusWindow5h), st.Pools.ThirdP.W5h, now)
		printWindowLine(stdout, lang, i18n.T(lang, i18n.KeyStatusWindow7d), st.Pools.ThirdP.W7d, now)

		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyStatusFooter, formatRelativeSyncTime(lang, st.SyncedAt, now)))

		if verbose {
			bindingID := tgt.bindingKey
			if bindingID == "" {
				bindingID = st.GroupID
			}
			fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyStatusVerboseHeader))
			fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyStatusVerboseMeta, st.GroupID, bindingID, st.StateVersion, st.Status))
			fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyStatusVerboseTime, st.SyncedAt, st.ValidUntil))
			printVerboseWindowLine(stdout, lang, "Gemini 5h", st.Pools.Gemini.W5h)
			printVerboseWindowLine(stdout, lang, "Gemini 7d", st.Pools.Gemini.W7d)
			printVerboseWindowLine(stdout, lang, "3P 5h", st.Pools.ThirdP.W5h)
			printVerboseWindowLine(stdout, lang, "3P 7d", st.Pools.ThirdP.W7d)
		}
	}
	return 0
}

func printWindowLine(w io.Writer, lang i18n.Lang, label string, win model.WindowSnapshot, now time.Time) {
	var personalPart string
	if win.UserShareProgressPct != nil {
		personalPart = i18n.T(lang, i18n.KeyStatusPersonalUsed, *win.UserShareProgressPct, formatApproxUSD(win.UserRemainingQuotaUSD))
	} else {
		personalPart = i18n.T(lang, i18n.KeyStatusPersonalUnavail)
	}

	var poolPart string
	if win.OfficialRemainingPct != nil {
		poolPart = i18n.T(lang, i18n.KeyStatusPoolLeft, *win.OfficialRemainingPct)
	} else {
		poolPart = i18n.T(lang, i18n.KeyStatusPoolUnknown)
	}

	resetPart := formatResetDuration(lang, win, now)
	tag := formatStatusTag(lang, win.Status)

	fmt.Fprintf(w, "  %s%s · %s · %s%s\n", padDisplayCols(label, 13), personalPart, poolPart, resetPart, tag)
}

func printVerboseWindowLine(w io.Writer, lang i18n.Lang, label string, win model.WindowSnapshot) {
	capSrc := strings.TrimSpace(win.CapSource)
	if capSrc == "" {
		capSrc = "preset"
	}
	status := strings.TrimSpace(win.Status)
	if status == "" {
		status = "OK"
	}
	fmt.Fprintln(w, i18n.T(lang, i18n.KeyStatusVerboseWindow,
		label, win.CapUSD, capSrc, win.UserQuotaUSD, win.UserAPIUSD, win.UserRemainingQuotaUSD, win.UserFairSharePct, status))
}

func formatStatusTag(lang i18n.Lang, status string) string {
	switch status {
	case "WARN_80", "WARN_95":
		return i18n.T(lang, i18n.KeyStatusTagWarn)
	case "OVER_100", "OVER_REPEAT":
		return i18n.T(lang, i18n.KeyStatusTagOver)
	default:
		return ""
	}
}

func formatApproxUSD(v float64) string {
	if v <= 0 {
		return "$0"
	}
	if v >= 100 {
		return fmt.Sprintf("$%.0f", v)
	}
	if v >= 10 {
		if math.Abs(v-math.Round(v)) < 0.05 {
			return fmt.Sprintf("$%.0f", v)
		}
		return fmt.Sprintf("$%.1f", v)
	}
	if math.Abs(v-math.Round(v)) < 0.005 {
		return fmt.Sprintf("$%.0f", v)
	}
	return fmt.Sprintf("$%.2f", v)
}

func formatResetDuration(lang i18n.Lang, win model.WindowSnapshot, now time.Time) string {
	if win.ResetAt == nil || strings.TrimSpace(*win.ResetAt) == "" {
		if win.Idle {
			return i18n.T(lang, i18n.KeyStatusResetIdle)
		}
		return i18n.T(lang, i18n.KeyStatusResetNotStarted)
	}
	raw := strings.TrimSpace(*win.ResetAt)
	t, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil {
		return raw
	}
	dur := t.Sub(now)
	if dur <= 0 {
		return i18n.T(lang, i18n.KeyStatusResetSoon)
	}
	if dur >= 24*time.Hour {
		days := int(dur / (24 * time.Hour))
		hours := int((dur % (24 * time.Hour)) / time.Hour)
		if hours > 0 {
			return i18n.T(lang, i18n.KeyStatusResetDaysHours, days, hours)
		}
		return i18n.T(lang, i18n.KeyStatusResetDays, days)
	}
	if dur >= time.Hour {
		hours := int(dur / time.Hour)
		mins := int((dur % time.Hour) / time.Minute)
		return i18n.T(lang, i18n.KeyStatusResetHoursMins, hours, mins)
	}
	mins := int(dur / time.Minute)
	if mins < 1 {
		mins = 1
	}
	return i18n.T(lang, i18n.KeyStatusResetMins, mins)
}

func formatRelativeSyncTime(lang i18n.Lang, syncedAt string, now time.Time) string {
	raw := strings.TrimSpace(syncedAt)
	if raw == "" {
		return i18n.T(lang, i18n.KeyStatusSyncedUnknown)
	}
	t, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil {
		return raw
	}
	dur := now.Sub(t)
	if dur < time.Minute {
		return i18n.T(lang, i18n.KeyStatusSyncedJustNow)
	}
	if dur < time.Hour {
		return i18n.T(lang, i18n.KeyStatusSyncedMinsAgo, int(dur/time.Minute))
	}
	if dur < 24*time.Hour {
		return i18n.T(lang, i18n.KeyStatusSyncedHoursAgo, int(dur/time.Hour))
	}
	return i18n.T(lang, i18n.KeyStatusSyncedDaysAgo, int(dur/(24*time.Hour)))
}

func padDisplayCols(s string, targetCols int) string {
	cols := 0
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
			cols += 2
		} else {
			cols++
		}
	}
	if cols >= targetCols {
		return s + " "
	}
	return s + strings.Repeat(" ", targetCols-cols)
}
