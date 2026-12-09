package cli

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"syscall"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/syncer"
)

func cmdRun(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("run", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		configFlag string
		once       bool
	)
	fs.StringVar(&configFlag, "config", "", "Path to device-config.json")
	fs.BoolVar(&once, "once", false, "Run a single scan, flush, anchor, and state poll cycle then exit")

	if err := fs.Parse(args); err != nil {
		return 2
	}

	cfgPath, err := resolveConfigPath(configFlag)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}

	dataDir := filepath.Dir(cfgPath)
	// P0-3: Acquire cross-process exclusive lock before loading or mutating shared data dir.
	lock, err := fsutil.TryAcquireLock(fsutil.DataDirLockPath(dataDir))
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	defer func() { _ = lock.Release() }()

	cfg, err := config.LoadConfig(cfgPath)
	if err != nil {
		fmt.Fprintf(stderr, "load config failed: %v\n", err)
		return 1
	}
	if len(cfg.Groups) == 0 {
		fmt.Fprintln(stderr, "no enrolled groups found; run `agy-fairshare enroll` first")
		return 1
	}
	tokens, err := config.LoadTokens(config.TokensPathForConfig(cfgPath))
	if err != nil {
		fmt.Fprintf(stderr, "load tokens failed: %v\n", err)
		return 1
	}

	logPath := filepath.Join(dataDir, "logs", "collector.log")
	daemon, err := syncer.NewDaemon(cfg, tokens, dataDir,
		syncer.WithClient(newClientFunc()),
		syncer.WithLogFile(logPath, syncer.DefaultMaxLogBytes),
		syncer.WithConfigPath(cfgPath),
	)
	if err != nil {
		fmt.Fprintf(stderr, "init daemon failed: %v\n", err)
		return 1
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if once {
		if err := daemon.RunOnce(ctx); err != nil {
			fmt.Fprintf(stderr, "run --once failed: %v\n", err)
			return 1
		}
		fmt.Fprintln(stdout, "Sync pass completed.")
		warnUnmatchedBindings(cfg, stderr)
		return 0
	}

	pidPath := filepath.Join(dataDir, "collector.pid")
	if err := fsutil.WriteFileAtomic(pidPath, []byte(strconv.Itoa(os.Getpid())+"\n"), 0o600); err == nil {
		defer func() { _ = os.Remove(pidPath) }()
	}

	fmt.Fprintf(stderr, "[agy-fairshare] starting collector daemon for %d group(s)\n", len(cfg.Groups))
	if err := daemon.Run(ctx); err != nil && !errors.Is(err, context.Canceled) {
		fmt.Fprintf(stderr, "daemon stopped: %v\n", err)
		return 1
	}
	return 0
}
