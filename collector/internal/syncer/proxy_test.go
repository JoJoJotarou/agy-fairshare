package syncer

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func resetProxyTestHooks(t *testing.T) {
	t.Helper()
	origLoad := loadSystemProxyFunc
	origNow := proxyNowFunc
	clearProxyEnv := func() {
		for _, k := range []string{
			"HTTPS_PROXY", "https_proxy",
			"HTTP_PROXY", "http_proxy",
			"ALL_PROXY", "all_proxy",
			"NO_PROXY", "no_proxy",
		} {
			t.Setenv(k, "")
		}
	}
	clearProxyEnv()

	resetCache := func() {
		systemProxyCacheMu.Lock()
		systemProxyCache.valid = false
		systemProxyCache.loadedAt = time.Time{}
		systemProxyCache.cfg = systemProxyConfig{}
		systemProxyCacheMu.Unlock()
	}
	resetCache()

	t.Cleanup(func() {
		loadSystemProxyFunc = origLoad
		proxyNowFunc = origNow
		resetCache()
	})
}

func TestParseMacOSScutilProxy(t *testing.T) {
	raw := `
<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
    2 : <local>
  }
  FTPPassive : 1
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7892
  HTTPSProxy : ::1
  SOCKSEnable : 1
  SOCKSPort : 7891
  SOCKSProxy : [::1]
}
`
	cfg := parseMacOSScutilProxy(raw)
	if cfg.HTTPProxy != "http://127.0.0.1:7890" {
		t.Fatalf("unexpected HTTPProxy: %q", cfg.HTTPProxy)
	}
	if cfg.HTTPSProxy != "http://[::1]:7892" {
		t.Fatalf("unexpected HTTPSProxy (expected HTTP CONNECT with IPv6 brackets): %q", cfg.HTTPSProxy)
	}
	if cfg.SOCKSProxy != "socks5://[::1]:7891" {
		t.Fatalf("unexpected SOCKSProxy: %q", cfg.SOCKSProxy)
	}
	wantBypass := []string{"*.local", "169.254/16", "<local>"}
	if !reflect.DeepEqual(cfg.Bypass, wantBypass) {
		t.Fatalf("unexpected Bypass: got %v, want %v", cfg.Bypass, wantBypass)
	}

	disabledRaw := `
<dictionary> {
  ExceptionsList : <array> { }
  HTTPEnable : 0
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 0
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 1
  SOCKSPort : 1080
  SOCKSProxy :
}
`
	disabled := parseMacOSScutilProxy(disabledRaw)
	if disabled.HTTPProxy != "" || disabled.HTTPSProxy != "" || disabled.SOCKSProxy != "" || len(disabled.Bypass) != 0 {
		t.Fatalf("expected disabled/invalid scutil entries to be ignored, got %+v", disabled)
	}
}

func TestParseWindowsInternetSettings(t *testing.T) {
	if got := parseWindowsInternetSettings(0, "127.0.0.1:7890", "*.local"); got.HTTPProxy != "" || got.HTTPSProxy != "" {
		t.Fatalf("expected empty config when ProxyEnable=0, got %+v", got)
	}
	if got := parseWindowsInternetSettings(1, "   ", "*.local"); got.HTTPProxy != "" || got.HTTPSProxy != "" {
		t.Fatalf("expected empty config when ProxyServer is blank, got %+v", got)
	}

	single := parseWindowsInternetSettings(1, "127.0.0.1:7890", "localhost; 127.* ; <local> ;")
	if single.HTTPProxy != "http://127.0.0.1:7890" || single.HTTPSProxy != "http://127.0.0.1:7890" || single.SOCKSProxy != "" {
		t.Fatalf("unexpected single-proxy parse: %+v", single)
	}
	if !reflect.DeepEqual(single.Bypass, []string{"localhost", "127.*", "<local>"}) {
		t.Fatalf("unexpected Bypass: %v", single.Bypass)
	}

	singleHTTPS := parseWindowsInternetSettings(1, "http://127.0.0.1:8080", "")
	if singleHTTPS.HTTPProxy != "http://127.0.0.1:8080" || singleHTTPS.HTTPSProxy != "http://127.0.0.1:8080" {
		t.Fatalf("unexpected explicit http single-proxy parse: %+v", singleHTTPS)
	}

	singleSOCKS := parseWindowsInternetSettings(1, "socks5://127.0.0.1:7891", "")
	if singleSOCKS.SOCKSProxy != "socks5://127.0.0.1:7891" || singleSOCKS.HTTPProxy != "" || singleSOCKS.HTTPSProxy != "" {
		t.Fatalf("unexpected socks5 single-proxy parse: %+v", singleSOCKS)
	}

	perScheme := parseWindowsInternetSettings(1, "http=127.0.0.1:7890;https=127.0.0.1:7892;socks=127.0.0.1:7891", "*.internal;10.0.0.0/8")
	if perScheme.HTTPProxy != "http://127.0.0.1:7890" ||
		perScheme.HTTPSProxy != "http://127.0.0.1:7892" ||
		perScheme.SOCKSProxy != "socks5://127.0.0.1:7891" {
		t.Fatalf("unexpected per-scheme parse: %+v", perScheme)
	}
	if !reflect.DeepEqual(perScheme.Bypass, []string{"*.internal", "10.0.0.0/8"}) {
		t.Fatalf("unexpected per-scheme Bypass: %v", perScheme.Bypass)
	}
}

func TestMatchesBypassRule(t *testing.T) {
	tests := []struct {
		name  string
		host  string
		rules []string
		want  bool
	}{
		{name: "wildcard all", host: "hub.workers.dev", rules: []string{"*"}, want: true},
		{name: "local single label", host: "intranet", rules: []string{"<local>"}, want: true},
		{name: "local rejects dotted", host: "intranet.corp", rules: []string{"<local>"}, want: false},
		{name: "local rejects ipv6", host: "fe80::1", rules: []string{"<local>"}, want: false},
		{name: "exact case-insensitive", host: "Hub.Workers.Dev", rules: []string{"hub.workers.dev"}, want: true},
		{name: "bare domain suffix matches sub", host: "api.workers.dev", rules: []string{"workers.dev"}, want: true},
		{name: "bare domain avoids suffix collision", host: "evilworkers.dev", rules: []string{"workers.dev"}, want: false},
		{name: "star domain matches sub", host: "my.local", rules: []string{"*.local"}, want: true},
		{name: "star domain no bare match", host: "local", rules: []string{"*.local"}, want: false},
		{name: "dot domain matches bare", host: "example.com", rules: []string{".example.com"}, want: true},
		{name: "dot domain matches sub", host: "api.example.com", rules: []string{".example.com"}, want: true},
		{name: "dot domain avoids suffix collision", host: "badexample.com", rules: []string{".example.com"}, want: false},
		{name: "wildcard prefix ip", host: "192.168.1.55", rules: []string{"192.168.*"}, want: true},
		{name: "wildcard 127", host: "127.0.0.2", rules: []string{"127.*"}, want: true},
		{name: "wildcard non match", host: "192.169.1.55", rules: []string{"192.168.*"}, want: false},
		{name: "standard cidr match", host: "10.20.30.40", rules: []string{"10.0.0.0/8"}, want: true},
		{name: "standard cidr ipv6", host: "fd12::1", rules: []string{"fd00::/8"}, want: true},
		{name: "shorthand macos cidr 169.254/16 match", host: "169.254.12.34", rules: []string{"169.254/16"}, want: true},
		{name: "shorthand macos cidr 169.254/16 miss", host: "169.253.12.34", rules: []string{"169.254/16"}, want: false},
		{name: "shorthand macos cidr 10/8 match", host: "10.1.2.3", rules: []string{"10/8"}, want: true},
		{name: "shorthand macos cidr 192.168.1/24 match", host: "192.168.1.99", rules: []string{"192.168.1/24"}, want: true},
		{name: "shorthand macos cidr 192.168.1/24 miss", host: "192.168.2.99", rules: []string{"192.168.1/24"}, want: false},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := matchesBypassRule(tc.host, tc.rules); got != tc.want {
				t.Fatalf("matchesBypassRule(%q, %v) = %v, want %v", tc.host, tc.rules, got, tc.want)
			}
		})
	}
}

func TestResolveProxyForURL_PrecedenceAndSystemFallback(t *testing.T) {
	resetProxyTestHooks(t)

	loadSystemProxyFunc = func() systemProxyConfig {
		return systemProxyConfig{
			HTTPProxy:  "http://127.0.0.1:17890",
			HTTPSProxy: "http://127.0.0.1:17892",
			SOCKSProxy: "socks5://127.0.0.1:17891",
			Bypass:     []string{"*.local", "169.254/16"},
		}
	}

	// 1. Nil / empty host -> direct
	if p, src, err := ResolveProxyForURL(nil); err != nil || p != nil || src != "direct" {
		t.Fatalf("nil URL: got (%v, %q, %v)", p, src, err)
	}
	if p, src, err := ResolveProxyForURL(&url.URL{Scheme: "https"}); err != nil || p != nil || src != "direct" {
		t.Fatalf("empty host: got (%v, %q, %v)", p, src, err)
	}

	// 2. Loopback always bypasses even when HTTPS_PROXY and system proxy are set
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:9999")
	for _, raw := range []string{
		"http://127.0.0.1:8080/v1/health",
		"https://localhost:8443/v1/health",
		"http://[::1]:9000/v1/health",
		"http://127.0.0.2:8080/v1/health",
	} {
		u, _ := url.Parse(raw)
		if p, src, err := ResolveProxyForURL(u); err != nil || p != nil || src != "direct" {
			t.Fatalf("loopback %s should bypass proxy, got (%v, %q, %v)", raw, p, src, err)
		}
	}

	// 3. Explicit env proxy wins over OS system proxy (including scheme-less host:port)
	t.Setenv("HTTPS_PROXY", "127.0.0.1:8888")
	hubURL, _ := url.Parse("https://hub.workers.dev/v1/health")
	p, src, err := ResolveProxyForURL(hubURL)
	if err != nil || src != "env" || p == nil || p.String() != "http://127.0.0.1:8888" {
		t.Fatalf("env HTTPS_PROXY: got (%v, %q, %v)", p, src, err)
	}

	// 4. NO_PROXY overrides env proxy
	t.Setenv("NO_PROXY", "*.workers.dev")
	if p, src, err := ResolveProxyForURL(hubURL); err != nil || p != nil || src != "direct" {
		t.Fatalf("NO_PROXY override of env: got (%v, %q, %v)", p, src, err)
	}

	// 5. NO_PROXY=* overrides OS system proxy even with no *_PROXY env vars
	t.Setenv("HTTPS_PROXY", "")
	t.Setenv("NO_PROXY", "*")
	if p, src, err := ResolveProxyForURL(hubURL); err != nil || p != nil || src != "direct" {
		t.Fatalf("NO_PROXY=* override of system: got (%v, %q, %v)", p, src, err)
	}
	t.Setenv("NO_PROXY", "")

	// 6. When HTTP_PROXY is set alone (HTTPS_PROXY/ALL_PROXY unset), https URL MUST fall back to OS system proxy!
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:7777")
	if p, src, err := ResolveProxyForURL(hubURL); err != nil || src != "system" || p == nil || p.String() != "http://127.0.0.1:17892" {
		t.Fatalf("HTTP_PROXY only for https should fall back to system proxy, got (%v, %q, %v)", p, src, err)
	}
	httpEnvURL, _ := url.Parse("http://example.com/test")
	if p, src, err := ResolveProxyForURL(httpEnvURL); err != nil || src != "env" || p == nil || p.String() != "http://127.0.0.1:7777" {
		t.Fatalf("HTTP_PROXY for http should use env proxy, got (%v, %q, %v)", p, src, err)
	}
	t.Setenv("HTTP_PROXY", "")

	// 7. ALL_PROXY fallback when scheme-specific proxy unset
	t.Setenv("ALL_PROXY", "socks5://127.0.0.1:7891")
	if p, src, err := ResolveProxyForURL(hubURL); err != nil || src != "env" || p == nil || p.String() != "socks5://127.0.0.1:7891" {
		t.Fatalf("ALL_PROXY fallback: got (%v, %q, %v)", p, src, err)
	}
	t.Setenv("ALL_PROXY", "")

	// 8. System proxy resolution & bypass rules
	p, src, err = ResolveProxyForURL(hubURL)
	if err != nil || src != "system" || p == nil || p.String() != "http://127.0.0.1:17892" {
		t.Fatalf("system https proxy: got (%v, %q, %v)", p, src, err)
	}
	httpURL, _ := url.Parse("http://example.com/test")
	p, src, err = ResolveProxyForURL(httpURL)
	if err != nil || src != "system" || p == nil || p.String() != "http://127.0.0.1:17890" {
		t.Fatalf("system http proxy: got (%v, %q, %v)", p, src, err)
	}
	bypassedURL, _ := url.Parse("https://printer.local/status")
	if p, src, err := ResolveProxyForURL(bypassedURL); err != nil || p != nil || src != "direct" {
		t.Fatalf("system bypass *.local: got (%v, %q, %v)", p, src, err)
	}
}

func TestResolveProxyForURL_SystemSchemeFallbacks(t *testing.T) {
	resetProxyTestHooks(t)
	hubURL, _ := url.Parse("https://hub.workers.dev/v1/health")
	httpURL, _ := url.Parse("http://example.com/v1/health")

	// HTTPS falls back to SOCKSProxy when HTTPSProxy empty
	loadSystemProxyFunc = func() systemProxyConfig {
		return systemProxyConfig{
			HTTPProxy:  "http://127.0.0.1:7890",
			SOCKSProxy: "socks5://127.0.0.1:7891",
		}
	}
	if p, src, err := ResolveProxyForURL(hubURL); err != nil || src != "system" || p == nil || p.String() != "socks5://127.0.0.1:7891" {
		t.Fatalf("https->socks fallback: got (%v, %q, %v)", p, src, err)
	}

	// HTTPS falls back to HTTPProxy when both HTTPSProxy and SOCKSProxy empty
	systemProxyCacheMu.Lock()
	systemProxyCache.valid = false
	systemProxyCacheMu.Unlock()
	loadSystemProxyFunc = func() systemProxyConfig {
		return systemProxyConfig{
			HTTPProxy: "http://127.0.0.1:7890",
		}
	}
	if p, src, err := ResolveProxyForURL(hubURL); err != nil || src != "system" || p == nil || p.String() != "http://127.0.0.1:7890" {
		t.Fatalf("https->http fallback: got (%v, %q, %v)", p, src, err)
	}

	// HTTP falls back to SOCKSProxy when HTTPProxy empty
	systemProxyCacheMu.Lock()
	systemProxyCache.valid = false
	systemProxyCacheMu.Unlock()
	loadSystemProxyFunc = func() systemProxyConfig {
		return systemProxyConfig{
			SOCKSProxy: "socks5://127.0.0.1:7891",
		}
	}
	if p, src, err := ResolveProxyForURL(httpURL); err != nil || src != "system" || p == nil || p.String() != "socks5://127.0.0.1:7891" {
		t.Fatalf("http->socks fallback: got (%v, %q, %v)", p, src, err)
	}
}

func TestResolveProxyForURL_TTLCacheAndConcurrency(t *testing.T) {
	resetProxyTestHooks(t)

	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	var nowMu sync.Mutex
	proxyNowFunc = func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return now
	}

	var loadCount atomic.Int32
	loadSystemProxyFunc = func() systemProxyConfig {
		n := loadCount.Add(1)
		if n == 1 {
			return systemProxyConfig{HTTPSProxy: "http://127.0.0.1:7890"}
		}
		return systemProxyConfig{HTTPSProxy: "http://127.0.0.1:7899"}
	}

	target, _ := url.Parse("https://hub.workers.dev/v1/health")

	// Concurrent burst within TTL should load exactly once.
	var wg sync.WaitGroup
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			p, src, err := ResolveProxyForURL(target)
			if err != nil || src != "system" || p == nil || p.String() != "http://127.0.0.1:7890" {
				t.Errorf("unexpected cached resolve: (%v, %q, %v)", p, src, err)
			}
		}()
	}
	wg.Wait()
	if got := loadCount.Load(); got != 1 {
		t.Fatalf("expected 1 system proxy load within TTL, got %d", got)
	}

	// At +4s still cached.
	nowMu.Lock()
	now = now.Add(4 * time.Second)
	nowMu.Unlock()
	p, _, _ := ResolveProxyForURL(target)
	if loadCount.Load() != 1 || p.String() != "http://127.0.0.1:7890" {
		t.Fatalf("expected cache hit at +4s, loads=%d url=%v", loadCount.Load(), p)
	}

	// At +5s cache expires and reloads.
	nowMu.Lock()
	now = now.Add(1 * time.Second)
	nowMu.Unlock()
	p, src, err := ResolveProxyForURL(target)
	if err != nil || src != "system" || p == nil || p.String() != "http://127.0.0.1:7899" {
		t.Fatalf("expected refreshed proxy at +5s, got (%v, %q, %v)", p, src, err)
	}
	if got := loadCount.Load(); got != 2 {
		t.Fatalf("expected 2 loads after TTL expiry, got %d", got)
	}
}

func TestRedactProxyURL(t *testing.T) {
	if got := RedactProxyURL(nil); got != "" {
		t.Fatalf("expected empty string for nil, got %q", got)
	}
	u, _ := url.Parse("http://alice:supersecret@127.0.0.1:7890/secret/path?token=123#frag")
	if got := RedactProxyURL(u); got != "http://127.0.0.1:7890" {
		t.Fatalf("expected http://127.0.0.1:7890, got %q", got)
	}
	v6, _ := url.Parse("socks5://user:pass@[::1]:7891/foo")
	if got := RedactProxyURL(v6); got != "socks5://[::1]:7891" {
		t.Fatalf("expected socks5://[::1]:7891, got %q", got)
	}
}

func TestNewClient_ConfiguresDefaultProxyAndLoopbackBypass(t *testing.T) {
	resetProxyTestHooks(t)

	c := NewClient("")
	tr, ok := c.HTTPClient.Transport.(*http.Transport)
	if !ok || tr == nil || tr.Proxy == nil {
		t.Fatalf("expected NewClient to configure *http.Transport with non-nil Proxy func, got %#v", c.HTTPClient.Transport)
	}

	// Also verify AGY_FAIRSHARE_CA_CERT preserves tr.Proxy != nil.
	certPath := writeSelfSignedTestCertPEM(t)
	t.Setenv("AGY_FAIRSHARE_CA_CERT", certPath)
	cWithCA := NewClient("0.2.0")
	trCA, ok := cWithCA.HTTPClient.Transport.(*http.Transport)
	if !ok || trCA == nil || trCA.Proxy == nil || trCA.TLSClientConfig == nil || trCA.TLSClientConfig.RootCAs == nil {
		t.Fatalf("expected CA cert client to preserve Proxy func and RootCAs, got %#v", cWithCA.HTTPClient.Transport)
	}

	// Verify loopback httptest.Server still connects directly even with unreachable proxy configured.
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:1")
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer srv.Close()

	resp, err := c.HTTPClient.Get(srv.URL)
	if err != nil {
		t.Fatalf("expected loopback httptest.Server to bypass proxy and succeed, got %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 OK, got %d", resp.StatusCode)
	}
}

func writeSelfSignedTestCertPEM(t *testing.T) string {
	t.Helper()
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "agy-fairshare-test-ca"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature,
		IsCA:         true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		t.Fatal(err)
	}
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	path := filepath.Join(t.TempDir(), "test-ca.pem")
	if err := os.WriteFile(path, pemBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestResolveProxyForURL_NoProxyWithPort(t *testing.T) {
	resetProxyTestHooks(t)
	loadSystemProxyFunc = func() systemProxyConfig { return systemProxyConfig{} }

	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:8888")
	t.Setenv("NO_PROXY", "hub.workers.dev:8443")

	u8443, _ := url.Parse("https://hub.workers.dev:8443/v1/health")
	if p, src, err := ResolveProxyForURL(u8443); err != nil || p != nil || src != "direct" {
		t.Fatalf("expected NO_PROXY host:8443 to bypass :8443, got (%v, %q, %v)", p, src, err)
	}

	u443, _ := url.Parse("https://hub.workers.dev/v1/health")
	if p, src, err := ResolveProxyForURL(u443); err != nil || src != "env" || p == nil || p.String() != "http://127.0.0.1:8888" {
		t.Fatalf("expected NO_PROXY host:8443 NOT to bypass default :443, got (%v, %q, %v)", p, src, err)
	}

	t.Setenv("NO_PROXY", "hub.workers.dev:443")
	if p, src, err := ResolveProxyForURL(u443); err != nil || p != nil || src != "direct" {
		t.Fatalf("expected NO_PROXY host:443 to bypass implicit https :443, got (%v, %q, %v)", p, src, err)
	}
}

func TestClient_CACertErrorsAndErrorBodyTruncation(t *testing.T) {
	resetProxyTestHooks(t)

	// 1. Missing AGY_FAIRSHARE_CA_CERT file -> explicit error recorded and returned.
	t.Setenv("AGY_FAIRSHARE_CA_CERT", filepath.Join(t.TempDir(), "missing-ca.pem"))
	cMissing := NewClient("0.1.0")
	if cMissing.CACertError() == nil {
		t.Fatalf("expected non-nil CACertError for missing CA cert file")
	}
	if _, err := cMissing.FetchState(context.Background(), "https://hub.example.com", "tok", ""); err == nil || !strings.Contains(err.Error(), "AGY_FAIRSHARE_CA_CERT") {
		t.Fatalf("expected FetchState to surface AGY_FAIRSHARE_CA_CERT error, got %v", err)
	}

	// 2. Invalid PEM content in AGY_FAIRSHARE_CA_CERT -> explicit parse error.
	badPEM := filepath.Join(t.TempDir(), "bad-ca.pem")
	if err := os.WriteFile(badPEM, []byte("not a pem cert"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AGY_FAIRSHARE_CA_CERT", badPEM)
	cBadPEM := NewClient("0.1.0")
	if cBadPEM.CACertError() == nil || !strings.Contains(cBadPEM.CACertError().Error(), "no valid PEM") {
		t.Fatalf("expected PEM parse error in CACertError, got %v", cBadPEM.CACertError())
	}
	t.Setenv("AGY_FAIRSHARE_CA_CERT", "")

	// 3. HTTP error response bodies > 512 bytes are truncated to at most 512 bytes + suffix.
	hugeBody := strings.Repeat("E", 4096)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "Bearer bad" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(hugeBody))
			return
		}
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(hugeBody))
	}))
	defer srv.Close()

	c := NewClient("0.1.0")
	c.AllowInsecureLoopback = true

	_, err := c.FetchState(context.Background(), srv.URL, "ok", "")
	var statusErr *HTTPStatusError
	if !errors.As(err, &statusErr) {
		t.Fatalf("expected *HTTPStatusError, got %v", err)
	}
	if len(statusErr.Body) > maxErrorBodyBytes+32 || !strings.HasSuffix(statusErr.Body, "...(truncated)") {
		t.Fatalf("expected HTTP 500 body truncated to <=512 bytes + suffix, got len=%d", len(statusErr.Body))
	}

	_, err = c.FetchState(context.Background(), srv.URL, "bad", "")
	if !errors.Is(err, ErrUnauthorized) || len(err.Error()) > maxErrorBodyBytes+128 {
		t.Fatalf("expected truncated ErrUnauthorized, got len=%d err=%v", len(err.Error()), err)
	}
}

func TestValidateConfigProxy(t *testing.T) {
	cases := []struct {
		raw     string
		want    string
		wantErr bool
	}{
		{raw: "", want: ""},
		{raw: "   ", want: ""},
		{raw: "direct", want: "direct"},
		{raw: " DIRECT ", want: "direct"},
		{raw: "127.0.0.1:7890", want: "http://127.0.0.1:7890"},
		{raw: "http://127.0.0.1:7890", want: "http://127.0.0.1:7890"},
		{raw: "https://proxy.example.com:8443", want: "https://proxy.example.com:8443"},
		{raw: "socks5://127.0.0.1:7891", want: "socks5://127.0.0.1:7891"},
		{raw: "socks5h://127.0.0.1:7891", want: "socks5h://127.0.0.1:7891"},
		{raw: "socks://127.0.0.1:7891", want: "socks5://127.0.0.1:7891"},
		{raw: "ftp://127.0.0.1:21", wantErr: true},
		{raw: "http://", wantErr: true},
		{raw: ":7890", wantErr: true},
		{raw: "http://proxy.example.com:0", wantErr: true},
		{raw: "http://proxy.example.com:99999", wantErr: true},
	}

	for _, tc := range cases {
		got, err := ValidateConfigProxy(tc.raw)
		if tc.wantErr {
			if err == nil {
				t.Errorf("ValidateConfigProxy(%q) expected error, got %q", tc.raw, got)
			}
			continue
		}
		if err != nil {
			t.Errorf("ValidateConfigProxy(%q) unexpected error: %v", tc.raw, err)
			continue
		}
		if got != tc.want {
			t.Errorf("ValidateConfigProxy(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}
}

func TestResolveProxyForURLWithConfig_Precedence(t *testing.T) {
	resetProxyTestHooks(t)
	loadSystemProxyFunc = func() systemProxyConfig {
		return systemProxyConfig{
			HTTPProxy:  "http://127.0.0.1:17890",
			HTTPSProxy: "http://127.0.0.1:17892",
		}
	}

	hubURL, _ := url.Parse("https://hub.workers.dev/v1/health")

	// 1. Loopback always stays direct even when configProxy and env are set.
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:9999")
	for _, raw := range []string{"http://127.0.0.1:8787", "https://localhost:8443", "http://[::1]:8787"} {
		u, _ := url.Parse(raw)
		if p, src, err := ResolveProxyForURLWithConfig(u, "http://127.0.0.1:7890"); err != nil || p != nil || src != "direct" {
			t.Fatalf("loopback %s should stay direct, got (%v, %q, %v)", raw, p, src, err)
		}
	}

	// 2. Explicit env proxy wins over configProxy.
	if p, src, err := ResolveProxyForURLWithConfig(hubURL, "http://127.0.0.1:7890"); err != nil || src != "env" || p == nil || p.String() != "http://127.0.0.1:9999" {
		t.Fatalf("expected env proxy to beat configProxy, got (%v, %q, %v)", p, src, err)
	}

	// 3. NO_PROXY wins over configProxy.
	t.Setenv("NO_PROXY", "*.workers.dev")
	if p, src, err := ResolveProxyForURLWithConfig(hubURL, "http://127.0.0.1:7890"); err != nil || p != nil || src != "direct" {
		t.Fatalf("expected NO_PROXY to beat configProxy, got (%v, %q, %v)", p, src, err)
	}
	t.Setenv("HTTPS_PROXY", "")
	t.Setenv("NO_PROXY", "")

	// 4. configProxy "direct" (case-insensitive) bypasses OS system proxy.
	if p, src, err := ResolveProxyForURLWithConfig(hubURL, "DIRECT"); err != nil || p != nil || src != "config:direct" {
		t.Fatalf("expected config:direct, got (%v, %q, %v)", p, src, err)
	}

	// 5. Explicit configProxy URL (including scheme-less host:port and socks5h) beats OS system proxy.
	if p, src, err := ResolveProxyForURLWithConfig(hubURL, "127.0.0.1:7890"); err != nil || src != "config" || p == nil || p.String() != "http://127.0.0.1:7890" {
		t.Fatalf("expected config proxy http://127.0.0.1:7890, got (%v, %q, %v)", p, src, err)
	}
	if p, src, err := ResolveProxyForURLWithConfig(hubURL, "socks5h://127.0.0.1:7891"); err != nil || src != "config" || p == nil || p.String() != "socks5h://127.0.0.1:7891" {
		t.Fatalf("expected config proxy socks5h://127.0.0.1:7891, got (%v, %q, %v)", p, src, err)
	}

	// 6. Invalid configProxy surfaces error with source="config".
	if p, src, err := ResolveProxyForURLWithConfig(hubURL, "ftp://127.0.0.1:21"); err == nil || p != nil || src != "config" {
		t.Fatalf("expected invalid configProxy error, got (%v, %q, %v)", p, src, err)
	}

	// 7. Empty configProxy falls back to OS system proxy.
	if p, src, err := ResolveProxyForURLWithConfig(hubURL, ""); err != nil || src != "system" || p == nil || p.String() != "http://127.0.0.1:17892" {
		t.Fatalf("expected system proxy fallback, got (%v, %q, %v)", p, src, err)
	}
}

func TestClient_SetConfigProxy_RoutesAndBypassesMockProxy(t *testing.T) {
	resetProxyTestHooks(t)
	// Point OS system proxy at a closed port so any accidental system-proxy fallback fails.
	loadSystemProxyFunc = func() systemProxyConfig {
		return systemProxyConfig{
			HTTPProxy:  "http://127.0.0.1:1",
			HTTPSProxy: "http://127.0.0.1:1",
		}
	}

	var proxyHits atomic.Int32
	var lastProxiedHost atomic.Value
	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proxyHits.Add(1)
		lastProxiedHost.Store(r.Host)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true,"via":"mock-proxy"}`))
	}))
	defer proxySrv.Close()

	c := NewClient("0.1.0")

	// Route through mock HTTP proxy via SetConfigProxy (without recreating Client/Transport).
	c.SetConfigProxy(proxySrv.URL)
	resp, err := c.HTTPClient.Get("http://hub.example.invalid/v1/health")
	if err != nil {
		t.Fatalf("expected request through SetConfigProxy mock proxy to succeed, got %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 OK from mock proxy, got %d", resp.StatusCode)
	}
	if proxyHits.Load() != 1 {
		t.Fatalf("expected 1 proxy hit, got %d", proxyHits.Load())
	}
	if got, _ := lastProxiedHost.Load().(string); got != "hub.example.invalid" {
		t.Fatalf("expected proxied Host=hub.example.invalid, got %q", got)
	}

	// Switching to "direct" must bypass both the mock proxy AND the broken OS system proxy.
	// Calling Proxy callback directly confirms (nil, nil) without making an external DNS call.
	c.SetConfigProxy("direct")
	tr := c.HTTPClient.Transport.(*http.Transport)
	req, _ := http.NewRequest(http.MethodGet, "https://hub.example.invalid/v1/health", nil)
	gotProxy, err := tr.Proxy(req)
	if err != nil || gotProxy != nil {
		t.Fatalf("expected direct proxy (nil, nil) after SetConfigProxy(\"direct\"), got (%v, %v)", gotProxy, err)
	}
	if proxyHits.Load() != 1 {
		t.Fatalf("expected proxyHits to remain 1 after switching to direct, got %d", proxyHits.Load())
	}
}

func TestParseProxyURL_CredentialSanitizationAndSentinel(t *testing.T) {
	resetProxyTestHooks(t)
	loadSystemProxyFunc = func() systemProxyConfig { return systemProxyConfig{} }

	malformed := []string{
		"http://bob:S3cret-9k2yq1xw@corp-proxy.example:notaport",
		"http://bob:S3cret-9k2yq1xw@corp-proxy.example:80 80",
		"http://bob:S3cret-9k2yq1xw@corp proxy.example:8080",
		"http://bob:S3cret@host:notaport",
		"http://bob:S3cret-9k2yq1xw@corp-proxy.example:99999",
		"ftp://bob:S3cret-9k2yq1xw@corp-proxy.example:8080",
		"http://bob:S3cret-9k2yq1xw@",
		"http://bob:S3cret-9k2yq1xw@[::1",
		"socks://bob:S3cret-9k2yq1xw@corp-proxy.example:notaport",
	}

	hubURL, _ := url.Parse("https://hub.workers.dev/v1/health")

	for _, raw := range malformed {
		if _, err := parseProxyURL(raw, "http"); err == nil || !errors.Is(err, ErrInvalidProxyConfig) {
			t.Fatalf("parseProxyURL(%q): expected ErrInvalidProxyConfig, got %v", raw, err)
		} else if strings.Contains(err.Error(), "bob") || strings.Contains(err.Error(), "S3cret") {
			t.Fatalf("parseProxyURL(%q) leaked credentials in error: %v", raw, err)
		}

		if _, err := ValidateConfigProxy(raw); err == nil || !errors.Is(err, ErrInvalidProxyConfig) {
			t.Fatalf("ValidateConfigProxy(%q): expected ErrInvalidProxyConfig, got %v", raw, err)
		} else if strings.Contains(err.Error(), "bob") || strings.Contains(err.Error(), "S3cret") {
			t.Fatalf("ValidateConfigProxy(%q) leaked credentials in error: %v", raw, err)
		}

		t.Setenv("HTTPS_PROXY", "")
		if _, src, err := ResolveProxyForURLWithConfig(hubURL, raw); err == nil || src != "config" || !errors.Is(err, ErrInvalidProxyConfig) {
			t.Fatalf("ResolveProxyForURLWithConfig(config=%q): expected (config, ErrInvalidProxyConfig), got (%q, %v)", raw, src, err)
		} else if strings.Contains(err.Error(), "bob") || strings.Contains(err.Error(), "S3cret") {
			t.Fatalf("ResolveProxyForURLWithConfig(config=%q) leaked credentials in error: %v", raw, err)
		}

		t.Setenv("HTTPS_PROXY", raw)
		if _, _, err := ResolveProxyForURLWithConfig(hubURL, ""); err == nil || !errors.Is(err, ErrInvalidProxyConfig) {
			t.Fatalf("ResolveProxyForURLWithConfig(env=%q): expected ErrInvalidProxyConfig, got %v", raw, err)
		} else if strings.Contains(err.Error(), "bob") || strings.Contains(err.Error(), "S3cret") {
			t.Fatalf("ResolveProxyForURLWithConfig(env=%q) leaked credentials in error: %v", raw, err)
		}
		t.Setenv("HTTPS_PROXY", "")
	}

	if _, err := parseProxyURL("   ", "http"); err == nil || !errors.Is(err, ErrInvalidProxyConfig) {
		t.Fatalf("parseProxyURL(blank): expected ErrInvalidProxyConfig, got %v", err)
	}
}
