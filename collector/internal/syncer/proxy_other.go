//go:build !darwin && !windows

package syncer

func loadSystemProxy() systemProxyConfig {
	return systemProxyConfig{}
}
