package cli

import (
	"context"
	"flag"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/lifecycle"
)

func cmdService(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprintln(stderr, "error: service subcommand required (install|uninstall|start|stop|restart|status|logs)")
		return 2
	}
	if args[0] == "help" || args[0] == "-h" || args[0] == "--help" {
		fmt.Fprintln(stdout, "Usage: agy-fairshare service <install|uninstall|start|stop|restart|status|logs> [--config <path>] [-n <lines>]")
		return 0
	}

	fs := flag.NewFlagSet("service", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		configFlag string
		lines      int
	)
	fs.StringVar(&configFlag, "config", "", "Path to device-config.json")
	fs.IntVar(&lines, "n", 100, "Number of log lines to display for `service logs`")

	action := ""
	parseArgs := args
	if !strings.HasPrefix(args[0], "-") {
		action = args[0]
		parseArgs = args[1:]
	}
	if err := fs.Parse(parseArgs); err != nil {
		return 2
	}
	if action == "" {
		if fs.NArg() == 0 {
			fmt.Fprintln(stderr, "error: service subcommand required (install|uninstall|start|stop|restart|status|logs)")
			return 2
		}
		action = fs.Arg(0)
	}

	cfgPath, err := resolveConfigPath(configFlag)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}

	mgr := lifecycle.NewServiceManager(newServiceDepsFunc(cfgPath))
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	switch action {
	case "install":
		res, err := mgr.Install(ctx)
		if err != nil {
			fmt.Fprintf(stderr, "service install failed: %v\n", err)
			return 1
		}
		fmt.Fprintf(stdout, "Installed and started %s service (%s)\n", res.ServiceName, res.OS)
		fmt.Fprintf(stdout, "  Unit: %s\n", res.UnitPath)
		fmt.Fprintf(stdout, "  Log:  %s\n", res.LogPath)
		if res.LingerHint != "" {
			fmt.Fprintf(stdout, "  Hint: %s\n", res.LingerHint)
		}
		return 0
	case "uninstall":
		if err := mgr.Uninstall(ctx); err != nil {
			fmt.Fprintf(stderr, "service uninstall failed: %v\n", err)
			return 1
		}
		fmt.Fprintf(stdout, "Uninstalled %s service\n", mgr.ServiceName())
		return 0
	case "start":
		if err := mgr.Start(ctx); err != nil {
			fmt.Fprintf(stderr, "service start failed: %v\n", err)
			return 1
		}
		fmt.Fprintf(stdout, "Started %s service\n", mgr.ServiceName())
		return 0
	case "stop":
		if err := mgr.Stop(ctx); err != nil {
			fmt.Fprintf(stderr, "service stop failed: %v\n", err)
			return 1
		}
		fmt.Fprintf(stdout, "Stopped %s service\n", mgr.ServiceName())
		return 0
	case "restart":
		if err := mgr.Restart(ctx); err != nil {
			fmt.Fprintf(stderr, "service restart failed: %v\n", err)
			return 1
		}
		fmt.Fprintf(stdout, "Restarted %s service\n", mgr.ServiceName())
		return 0
	case "status":
		st := mgr.Status(ctx)
		fmt.Fprintf(stdout, "Service:   %s (%s)\n", st.ServiceName, st.OS)
		fmt.Fprintf(stdout, "Installed: %v\n", st.Installed)
		fmt.Fprintf(stdout, "Running:   %v\n", st.Running)
		if st.PID > 0 {
			fmt.Fprintf(stdout, "PID:       %d\n", st.PID)
		}
		fmt.Fprintf(stdout, "Unit:      %s\n", st.UnitPath)
		fmt.Fprintf(stdout, "Log:       %s\n", st.LogPath)
		if st.Detail != "" {
			fmt.Fprintf(stdout, "Detail:    %s\n", st.Detail)
		}
		if st.LingerHint != "" {
			fmt.Fprintf(stdout, "Hint:      %s\n", st.LingerHint)
		}
		return 0
	case "logs":
		out, err := mgr.ReadLogs(lines)
		if err != nil {
			fmt.Fprintf(stderr, "service logs failed: %v\n", err)
			return 1
		}
		if out == "" {
			fmt.Fprintf(stdout, "No logs found at %s\n", mgr.LogPath())
			return 0
		}
		fmt.Fprint(stdout, out)
		return 0
	default:
		fmt.Fprintf(stderr, "unknown service action %q (expected install|uninstall|start|stop|restart|status|logs)\n", action)
		return 2
	}
}
