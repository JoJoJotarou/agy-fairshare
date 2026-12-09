package cli

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/i18n"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/lifecycle"
)

func cmdService(args []string, flagLang string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		lang := resolveLang(flagLang, "")
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyServiceErrActionReq))
		return 2
	}
	if args[0] == "help" || args[0] == "-h" || args[0] == "--help" {
		lang := resolveLang(flagLang, extractConfigFlag(args[1:]))
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyServiceUsage))
		return 0
	}

	fs := flag.NewFlagSet("service", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		configFlag string
		lines      int
		jsonOut    bool
	)
	fs.StringVar(&configFlag, "config", "", "Path to config.json")
	fs.IntVar(&lines, "n", 100, "Number of log lines to display for `service logs`")
	fs.BoolVar(&jsonOut, "json", false, "Output service status as JSON")

	action := ""
	parseArgs := args
	if !strings.HasPrefix(args[0], "-") {
		action = args[0]
		parseArgs = args[1:]
	}
	if err := fs.Parse(parseArgs); err != nil {
		return 2
	}

	lang := resolveLang(flagLang, configFlag)
	if action == "" {
		if fs.NArg() == 0 {
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyServiceErrActionReq))
			return 2
		}
		action = fs.Arg(0)
	}

	cfgPath, err := resolveConfigPath(configFlag)
	if err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyErrPrefix, err))
		return 1
	}

	mgr := lifecycle.NewServiceManager(newServiceDepsFunc(cfgPath))
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	switch action {
	case "install":
		res, err := mgr.Install(ctx)
		if err != nil {
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyServiceErrInstall, err))
			return 1
		}
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyServiceInstalled, res.ServiceName, res.OS))
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyServiceUnitLine, res.UnitPath))
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyServiceLogLine, res.LogPath))
		if res.LingerHint != "" {
			fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyServiceHintLine, res.LingerHint))
		}
		return 0
	case "uninstall":
		if err := mgr.Uninstall(ctx); err != nil {
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyServiceErrUninstall, err))
			return 1
		}
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyServiceUninstalled, mgr.ServiceName()))
		return 0
	case "start":
		if err := mgr.Start(ctx); err != nil {
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyServiceErrStart, err))
			return 1
		}
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyServiceStarted, mgr.ServiceName()))
		return 0
	case "stop":
		if err := mgr.Stop(ctx); err != nil {
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyServiceErrStop, err))
			return 1
		}
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyServiceStopped, mgr.ServiceName()))
		return 0
	case "restart":
		if err := mgr.Restart(ctx); err != nil {
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyServiceErrRestart, err))
			return 1
		}
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyServiceRestarted, mgr.ServiceName()))
		return 0
	case "status":
		st := mgr.Status(ctx)
		if jsonOut {
			enc := json.NewEncoder(stdout)
			enc.SetIndent("", "  ")
			if err := enc.Encode(st); err != nil {
				fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyServiceErrEncodeJSON, err))
				return 1
			}
			return 0
		}
		switch {
		case st.Running && st.PID > 0:
			fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyServiceStatusRunPID, st.PID))
		case st.Running:
			fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyServiceStatusRunning))
		default:
			fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyServiceStatusStopped))
		}
		if st.Enabled {
			fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyServiceAutoStartOn))
		} else {
			fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyServiceAutoStartOff))
		}
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyServiceStatusLogFile, st.LogPath))
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyServiceStatusService, st.ServiceName, st.OS))
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyServiceStatusUnitFile, st.UnitPath))
		if st.Detail != "" {
			fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyServiceStatusDetail, st.Detail))
		}
		if st.LingerHint != "" {
			fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyServiceStatusHint, st.LingerHint))
		}
		return 0
	case "logs":
		out, err := mgr.ReadLogs(lines)
		if err != nil {
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyServiceErrLogs, err))
			return 1
		}
		if out == "" {
			fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyServiceNoLogs, mgr.LogPath()))
			return 0
		}
		fmt.Fprint(stdout, out)
		return 0
	default:
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyServiceErrUnknownAction, action))
		return 2
	}
}
