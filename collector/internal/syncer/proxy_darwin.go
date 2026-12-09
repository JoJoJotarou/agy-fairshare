//go:build darwin

package syncer

import (
	"context"
	"os"
	"os/exec"
	"time"
)

func loadSystemProxy() systemProxyConfig {
	bin := "scutil"
	if _, err := os.Stat("/usr/sbin/scutil"); err == nil {
		bin = "/usr/sbin/scutil"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 1*time.Second)
	defer cancel()

	out, err := exec.CommandContext(ctx, bin, "--proxy").Output()
	if err != nil {
		return systemProxyConfig{}
	}
	return parseMacOSScutilProxy(string(out))
}
