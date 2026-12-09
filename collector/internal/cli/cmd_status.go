package cli

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
)

func cmdStatus(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("status", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		configFlag string
		groupID    string
		jsonOut    bool
	)
	fs.StringVar(&configFlag, "config", "", "Path to device-config.json")
	fs.StringVar(&groupID, "group", "", "Filter to a specific group_id")
	fs.BoolVar(&jsonOut, "json", false, "Output raw JSON state cache (fast path for hooks)")

	if err := fs.Parse(args); err != nil {
		return 2
	}

	// Ultra-fast direct path when AGY_FAIRSHARE_STATE is set and no --group filter is requested.
	if envPath := strings.TrimSpace(os.Getenv("AGY_FAIRSHARE_STATE")); envPath != "" && groupID == "" && configFlag == "" {
		raw, err := os.ReadFile(envPath)
		if err != nil {
			fmt.Fprintf(stderr, "read state cache %q failed: %v\n", envPath, err)
			return 1
		}
		return renderStatusPayload([][]byte{raw}, jsonOut, stdout, stderr)
	}

	cfgPath, err := resolveConfigPath(configFlag)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}

	// Read-only path: device-config.json and state-cache-*.json are updated atomically
	// via temp-file rename, so status MUST NOT acquire the exclusive daemon write lock.
	cfg, err := config.LoadConfig(cfgPath)
	if err != nil {
		fmt.Fprintf(stderr, "load config failed: %v\n", err)
		return 1
	}

	var targets []config.GroupBinding
	if groupID != "" {
		g := cfg.FindGroup(groupID)
		if g == nil {
			fmt.Fprintf(stderr, "group %q not found in config\n", groupID)
			return 1
		}
		targets = []config.GroupBinding{*g}
	} else {
		targets = cfg.Groups
	}

	if len(targets) == 0 {
		fmt.Fprintln(stderr, "no enrolled groups configured")
		return 1
	}

	raws := make([][]byte, 0, len(targets))
	for _, g := range targets {
		raw, err := os.ReadFile(g.StateCachePath)
		if err != nil {
			fmt.Fprintf(stderr, "group %q: state cache unavailable (%v)\n", g.GroupID, err)
			continue
		}
		raws = append(raws, raw)
	}
	if len(raws) == 0 {
		return 1
	}

	return renderStatusPayload(raws, jsonOut, stdout, stderr)
}

func renderStatusPayload(raws [][]byte, jsonOut bool, stdout, stderr io.Writer) int {
	if jsonOut {
		if len(raws) == 1 {
			trimmed := strings.TrimSpace(string(raws[0]))
			fmt.Fprintln(stdout, trimmed)
			return 0
		}
		items := make([]json.RawMessage, 0, len(raws))
		for _, r := range raws {
			items = append(items, json.RawMessage(strings.TrimSpace(string(r))))
		}
		enc := json.NewEncoder(stdout)
		enc.SetIndent("", "  ")
		if err := enc.Encode(items); err != nil {
			fmt.Fprintf(stderr, "encode json: %v\n", err)
			return 1
		}
		return 0
	}

	for i, raw := range raws {
		var st model.LocalStateCache
		if err := json.Unmarshal(raw, &st); err != nil {
			fmt.Fprintf(stderr, "parse state cache: %v\n", err)
			return 1
		}
		if i > 0 {
			fmt.Fprintln(stdout, "")
		}
		fmt.Fprintf(stdout, "Group: %s (%s) | User: %s | Status: %s\n", st.GroupName, st.GroupID, st.UserID, st.Status)
		if st.AdvisoryMarkdown != "" {
			fmt.Fprintf(stdout, "Advisory: %s\n", st.AdvisoryMarkdown)
		}
		printWindowLine(stdout, "Gemini 5h", st.Pools.Gemini.W5h)
		printWindowLine(stdout, "Gemini 7d", st.Pools.Gemini.W7d)
		printWindowLine(stdout, "3P     5h", st.Pools.ThirdP.W5h)
		printWindowLine(stdout, "3P     7d", st.Pools.ThirdP.W7d)
		fmt.Fprintf(stdout, "Synced: %s (v%d)\n", st.SyncedAt, st.StateVersion)
		fmt.Fprintln(stdout, "Note:   USD caps & remaining values are estimated fair-share baselines, not official Google billing.")
	}
	return 0
}

func printWindowLine(w io.Writer, label string, win model.WindowSnapshot) {
	prog := "n/a"
	if win.UserShareProgressPct != nil {
		prog = fmt.Sprintf("%.1f%%", *win.UserShareProgressPct)
	}
	offRem := "n/a"
	if win.OfficialRemainingPct != nil {
		offRem = fmt.Sprintf("%.1f%%", *win.OfficialRemainingPct)
	}
	reset := "idle"
	if win.ResetAt != nil {
		reset = *win.ResetAt
	}
	capSrc := win.CapSource
	if capSrc == "" {
		capSrc = "preset"
	}
	fmt.Fprintf(w, "  %s: %-11s share=%-6s rem=~$%-6.2f cap=~$%.1f(%s) pool_rem=%-6s reset=%s\n",
		label, win.Status, prog, win.UserRemainingQuotaUSD, win.CapUSD, capSrc, offRem, reset)
}
