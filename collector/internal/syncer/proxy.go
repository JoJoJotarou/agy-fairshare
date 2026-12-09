package syncer

import (
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

const systemProxyCacheTTL = 5 * time.Second

type systemProxyConfig struct {
	HTTPProxy  string
	HTTPSProxy string
	SOCKSProxy string
	Bypass     []string
}

var (
	// Injectable hooks for deterministic unit tests.
	loadSystemProxyFunc = loadSystemProxy
	proxyNowFunc        = time.Now

	systemProxyCacheMu sync.Mutex
	systemProxyCache   struct {
		loadedAt time.Time
		valid    bool
		cfg      systemProxyConfig
	}
)

// DefaultProxyFunc returns an http.Transport.Proxy callback that resolves explicit
// environment proxy variables first, then falls back to OS system proxy settings.
func DefaultProxyFunc() func(*http.Request) (*url.URL, error) {
	return func(req *http.Request) (*url.URL, error) {
		if req == nil || req.URL == nil {
			return nil, nil
		}
		p, _, err := ResolveProxyForURL(req.URL)
		return p, err
	}
}

// RedactProxyURL formats a proxy URL as scheme://host, stripping userinfo, path, and query.
// Returns "" for nil URLs.
func RedactProxyURL(u *url.URL) string {
	if u == nil {
		return ""
	}
	if u.Scheme == "" && u.Host == "" {
		return ""
	}
	return (&url.URL{
		Scheme: u.Scheme,
		Host:   u.Host,
	}).String()
}

// ResolveProxyForURL determines the proxy URL (and source: "env", "system", or "direct")
// for target URL u using the precedence:
//  1. nil/empty host -> direct
//  2. loopback host -> always direct
//  3. NO_PROXY / no_proxy match -> direct
//  4. explicit proxy env vars (HTTPS_PROXY/HTTP_PROXY/ALL_PROXY) -> env (or direct if unset for scheme)
//  5. OS system proxy settings (5s TTL cache, subject to Bypass rules) -> system (or direct)
func ResolveProxyForURL(u *url.URL) (proxyURL *url.URL, source string, err error) {
	if u == nil || strings.TrimSpace(u.Host) == "" {
		return nil, "direct", nil
	}
	host := strings.TrimSpace(u.Hostname())
	if host == "" {
		return nil, "direct", nil
	}
	if isLoopbackHost(host) {
		return nil, "direct", nil
	}

	envProxy, decided, envErr := envProxyForURL(u)
	if envErr != nil {
		return nil, "direct", envErr
	}
	if decided {
		if envProxy != nil {
			return envProxy, "env", nil
		}
		return nil, "direct", nil
	}

	cfg := getCachedSystemProxy()
	if matchesBypassRule(host, cfg.Bypass) {
		return nil, "direct", nil
	}

	var rawProxy string
	switch strings.ToLower(strings.TrimSpace(u.Scheme)) {
	case "https":
		switch {
		case cfg.HTTPSProxy != "":
			rawProxy = cfg.HTTPSProxy
		case cfg.SOCKSProxy != "":
			rawProxy = cfg.SOCKSProxy
		case cfg.HTTPProxy != "":
			rawProxy = cfg.HTTPProxy
		}
	case "http":
		switch {
		case cfg.HTTPProxy != "":
			rawProxy = cfg.HTTPProxy
		case cfg.SOCKSProxy != "":
			rawProxy = cfg.SOCKSProxy
		}
	default:
		if cfg.SOCKSProxy != "" {
			rawProxy = cfg.SOCKSProxy
		}
	}
	if rawProxy == "" {
		return nil, "direct", nil
	}

	parsed, err := parseProxyURL(rawProxy, "http")
	if err != nil {
		return nil, "direct", err
	}
	return parsed, "system", nil
}

func envProxyForURL(u *url.URL) (proxyURL *url.URL, decided bool, err error) {
	if noProxy := firstNonEmptyEnv("NO_PROXY", "no_proxy"); noProxy != "" {
		if matchesBypassRule(u.Hostname(), splitBypassCSV(noProxy)) {
			return nil, true, nil
		}
	}

	httpsProxy := firstNonEmptyEnv("HTTPS_PROXY", "https_proxy")
	httpProxy := firstNonEmptyEnv("HTTP_PROXY", "http_proxy")
	allProxy := firstNonEmptyEnv("ALL_PROXY", "all_proxy")
	if httpsProxy == "" && httpProxy == "" && allProxy == "" {
		return nil, false, nil
	}

	var raw string
	switch strings.ToLower(strings.TrimSpace(u.Scheme)) {
	case "https":
		if httpsProxy != "" {
			raw = httpsProxy
		} else if allProxy != "" {
			raw = allProxy
		}
	case "http":
		if httpProxy != "" {
			raw = httpProxy
		} else if allProxy != "" {
			raw = allProxy
		}
	default:
		if allProxy != "" {
			raw = allProxy
		}
	}
	if raw == "" {
		return nil, true, nil
	}

	parsed, err := parseProxyURL(raw, "http")
	if err != nil {
		return nil, true, err
	}
	return parsed, true, nil
}

func firstNonEmptyEnv(keys ...string) string {
	for _, k := range keys {
		if v := strings.TrimSpace(os.Getenv(k)); v != "" {
			return v
		}
	}
	return ""
}

func splitBypassCSV(raw string) []string {
	var out []string
	for _, part := range strings.Split(raw, ",") {
		if trimmed := strings.TrimSpace(part); trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

func getCachedSystemProxy() systemProxyConfig {
	systemProxyCacheMu.Lock()
	defer systemProxyCacheMu.Unlock()

	now := proxyNowFunc()
	if systemProxyCache.valid && !now.Before(systemProxyCache.loadedAt) && now.Sub(systemProxyCache.loadedAt) < systemProxyCacheTTL {
		return systemProxyCache.cfg
	}
	cfg := loadSystemProxyFunc()
	systemProxyCache.cfg = cfg
	systemProxyCache.loadedAt = now
	systemProxyCache.valid = true
	return cfg
}

func parseProxyURL(raw, defaultScheme string) (*url.URL, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, errors.New("empty proxy url")
	}
	if !strings.Contains(trimmed, "://") {
		if defaultScheme == "" {
			defaultScheme = "http"
		}
		trimmed = defaultScheme + "://" + trimmed
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return nil, fmt.Errorf("invalid proxy url: %w", err)
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	if scheme == "socks" {
		scheme = "socks5"
	}
	u.Scheme = scheme
	switch scheme {
	case "http", "https", "socks5", "socks5h":
	default:
		return nil, fmt.Errorf("unsupported proxy scheme %q", u.Scheme)
	}
	if strings.TrimSpace(u.Host) == "" {
		return nil, errors.New("proxy url missing host")
	}
	return u, nil
}

// parseMacOSScutilProxy parses `scutil --proxy` stdout into a systemProxyConfig.
func parseMacOSScutilProxy(output string) systemProxyConfig {
	kv := make(map[string]string)
	var bypass []string
	inExceptions := false

	for _, rawLine := range strings.Split(output, "\n") {
		line := strings.TrimSpace(strings.TrimRight(rawLine, "\r"))
		if line == "" {
			continue
		}
		if inExceptions {
			if line == "}" {
				inExceptions = false
				continue
			}
			if _, val, ok := strings.Cut(line, ":"); ok {
				if item := strings.TrimSpace(val); item != "" {
					bypass = append(bypass, item)
				}
			}
			continue
		}

		key, val, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		key = strings.TrimSpace(key)
		val = strings.TrimSpace(val)
		if key == "ExceptionsList" && strings.Contains(val, "<array>") && strings.Contains(val, "{") {
			if !strings.Contains(val, "}") {
				inExceptions = true
			}
			continue
		}
		kv[key] = val
	}

	buildURL := func(enableKey, hostKey, portKey, defaultScheme string) string {
		if kv[enableKey] != "1" {
			return ""
		}
		host := strings.TrimSpace(kv[hostKey])
		if host == "" {
			return ""
		}
		port, err := strconv.Atoi(strings.TrimSpace(kv[portKey]))
		if err != nil || port <= 0 || port > 65535 {
			return ""
		}
		if strings.Contains(host, "://") {
			u, parseErr := url.Parse(host)
			if parseErr != nil || strings.TrimSpace(u.Host) == "" {
				return ""
			}
			if u.Port() == "" {
				u.Host = net.JoinHostPort(strings.Trim(u.Hostname(), "[]"), strconv.Itoa(port))
			}
			return u.String()
		}
		cleanHost := strings.TrimSuffix(strings.TrimPrefix(host, "["), "]")
		return defaultScheme + "://" + net.JoinHostPort(cleanHost, strconv.Itoa(port))
	}

	return systemProxyConfig{
		HTTPProxy:  buildURL("HTTPEnable", "HTTPProxy", "HTTPPort", "http"),
		HTTPSProxy: buildURL("HTTPSEnable", "HTTPSProxy", "HTTPSPort", "http"),
		SOCKSProxy: buildURL("SOCKSEnable", "SOCKSProxy", "SOCKSPort", "socks5"),
		Bypass:     bypass,
	}
}

// parseWindowsInternetSettings parses Windows HKCU Internet Settings registry values
// into a systemProxyConfig.
func parseWindowsInternetSettings(proxyEnable uint32, proxyServer, proxyOverride string) systemProxyConfig {
	if proxyEnable == 0 || strings.TrimSpace(proxyServer) == "" {
		return systemProxyConfig{}
	}

	var cfg systemProxyConfig
	for _, part := range strings.Split(proxyOverride, ";") {
		if trimmed := strings.TrimSpace(part); trimmed != "" {
			cfg.Bypass = append(cfg.Bypass, trimmed)
		}
	}

	for _, seg := range strings.Split(proxyServer, ";") {
		seg = strings.TrimSpace(seg)
		if seg == "" {
			continue
		}
		if k, v, ok := strings.Cut(seg, "="); ok && !strings.ContainsAny(k, ":/@") {
			proto := strings.ToLower(strings.TrimSpace(k))
			addr := strings.TrimSpace(v)
			if addr == "" {
				continue
			}
			switch proto {
			case "http":
				if u, err := parseProxyURL(addr, "http"); err == nil {
					cfg.HTTPProxy = u.String()
				}
			case "https":
				// Windows "https=" without scheme uses HTTP CONNECT.
				if u, err := parseProxyURL(addr, "http"); err == nil {
					cfg.HTTPSProxy = u.String()
				}
			case "socks", "socks5", "socks5h":
				if u, err := parseProxyURL(addr, "socks5"); err == nil {
					cfg.SOCKSProxy = u.String()
				}
			}
			continue
		}

		u, err := parseProxyURL(seg, "http")
		if err != nil {
			continue
		}
		switch u.Scheme {
		case "socks5", "socks5h":
			cfg.SOCKSProxy = u.String()
		default:
			cfg.HTTPProxy = u.String()
			cfg.HTTPSProxy = u.String()
		}
	}

	return cfg
}

// matchesBypassRule reports whether host matches any proxy bypass/NO_PROXY rule.
func matchesBypassRule(host string, rules []string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	if splitHost, _, err := net.SplitHostPort(h); err == nil {
		h = splitHost
	}
	h = strings.TrimSuffix(strings.TrimPrefix(h, "["), "]")
	if h == "" {
		return false
	}

	ipHost := h
	if zoneIdx := strings.IndexByte(ipHost, '%'); zoneIdx >= 0 {
		ipHost = ipHost[:zoneIdx]
	}
	hostIP := net.ParseIP(ipHost)
	isIPv6 := (hostIP != nil && hostIP.To4() == nil) || strings.Contains(h, ":")

	for _, rawRule := range rules {
		rule := strings.ToLower(strings.TrimSpace(rawRule))
		if rule == "" {
			continue
		}
		if rule == "*" {
			return true
		}
		if rule == "<local>" {
			if !strings.Contains(h, ".") && !isIPv6 {
				return true
			}
			continue
		}

		if strings.Contains(rule, "/") {
			if _, ipNet, err := net.ParseCIDR(rule); err == nil {
				if hostIP != nil && ipNet.Contains(hostIP) {
					return true
				}
				continue
			}
			if ipNet := parseShorthandIPv4CIDR(rule); ipNet != nil {
				if hostIP != nil && ipNet.Contains(hostIP) {
					return true
				}
				continue
			}
		}

		cleanRule := strings.TrimSuffix(strings.TrimPrefix(rule, "["), "]")
		if ruleIP := net.ParseIP(cleanRule); ruleIP != nil {
			if hostIP != nil && ruleIP.Equal(hostIP) {
				return true
			}
			continue
		}

		if strings.HasPrefix(rule, ".") {
			bare := strings.TrimPrefix(rule, ".")
			if bare != "" && (h == bare || strings.HasSuffix(h, rule)) {
				return true
			}
			continue
		}

		if strings.Contains(rule, "*") {
			if wildcardMatch(rule, h) {
				return true
			}
			continue
		}

		if h == cleanRule || (hostIP == nil && strings.HasSuffix(h, "."+cleanRule)) {
			return true
		}
	}
	return false
}

func parseShorthandIPv4CIDR(rule string) *net.IPNet {
	addrPart, maskPart, ok := strings.Cut(rule, "/")
	if !ok || addrPart == "" || maskPart == "" {
		return nil
	}
	prefixLen, err := strconv.Atoi(maskPart)
	if err != nil || prefixLen < 0 || prefixLen > 32 {
		return nil
	}
	parts := strings.Split(addrPart, ".")
	if len(parts) < 1 || len(parts) > 4 {
		return nil
	}
	var octets [4]byte
	for i, p := range parts {
		if p == "" {
			return nil
		}
		v, err := strconv.Atoi(p)
		if err != nil || v < 0 || v > 255 {
			return nil
		}
		octets[i] = byte(v)
	}
	ip := net.IPv4(octets[0], octets[1], octets[2], octets[3])
	mask := net.CIDRMask(prefixLen, 32)
	return &net.IPNet{
		IP:   ip.Mask(mask),
		Mask: mask,
	}
}

func wildcardMatch(pattern, s string) bool {
	parts := strings.Split(pattern, "*")
	if len(parts) == 1 {
		return pattern == s
	}
	if !strings.HasPrefix(s, parts[0]) {
		return false
	}
	s = s[len(parts[0]):]
	for i := 1; i < len(parts)-1; i++ {
		idx := strings.Index(s, parts[i])
		if idx < 0 {
			return false
		}
		s = s[idx+len(parts[i]):]
	}
	return strings.HasSuffix(s, parts[len(parts)-1])
}
