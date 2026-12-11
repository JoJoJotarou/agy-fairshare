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
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/i18n"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/syncer"
)

func cmdRun(args []string, flagLang string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("run", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var (
		configFlag string
		once       bool
	)
	fs.StringVar(&configFlag, "config", "", "Path to config.json")
	fs.BoolVar(&once, "once", false, "Run a single scan, flush, anchor, and state poll cycle then exit")

	if err := fs.Parse(args); err != nil {
		return 2
	}
	lang := resolveLang(flagLang, configFlag)

	cfgPath, err := resolveConfigPath(configFlag)
	if err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyErrPrefix, err))
		return 1
	}

	dataDir := filepath.Dir(cfgPath)
	// P0-3: Acquire cross-process exclusive lock before loading or mutating shared data dir.
	lock, err := fsutil.TryAcquireLock(fsutil.DataDirLockPath(dataDir))
	if err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyErrPrefix, err))
		return 1
	}
	defer func() { _ = lock.Release() }()

	cfg, err := config.LoadConfig(cfgPath)
	if err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyErrLoadConfig, err))
		return 1
	}
	lang = resolveLangWithConfig(flagLang, cfg)

	if len(cfg.Groups) == 0 {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyRunErrNoGroups))
		return 1
	}
	tokens, err := config.LoadTokens(config.TokensPathForConfig(cfgPath))
	if err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyErrLoadTokens, err))
		return 1
	}

	client := newClientFunc()
	client.SetConfigProxy(cfg.ProxyURL)

	logPath := filepath.Join(dataDir, "logs", "collector.log")
	daemon, err := syncer.NewDaemon(cfg, tokens, dataDir,
		syncer.WithClient(client),
		syncer.WithLogFile(logPath, syncer.DefaultMaxLogBytes),
		syncer.WithConfigPath(cfgPath),
	)
	if err != nil {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyRunErrInitDaemon, err))
		return 1
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if once {
		if err := daemon.RunOnce(ctx); err != nil {
			fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyRunErrOnceFailed, err))
			return 1
		}
		fmt.Fprintln(stdout, i18n.T(lang, i18n.KeyRunOnceDone))
		warnUnmatchedBindings(cfg, lang, stderr)
		return 0
	}

	pidPath := filepath.Join(dataDir, "state", "collector.pid")
	if err := fsutil.WriteFileAtomic(pidPath, []byte(strconv.Itoa(os.Getpid())+"\n"), 0o600); err == nil {
		defer func() { _ = os.Remove(pidPath) }()
	}

	fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyRunDaemonStart, len(cfg.Groups)))
	if err := daemon.Run(ctx); err != nil && !errors.Is(err, context.Canceled) {
		fmt.Fprintln(stderr, i18n.T(lang, i18n.KeyRunDaemonStop, err))
		return 1
	}
	return 0
}
