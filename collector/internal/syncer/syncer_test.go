package syncer

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/spool"
)

func newTestClient(agentVersion string) *Client {
	c := NewClient(agentVersion)
	c.AllowInsecureLoopback = true
	return c
}

func TestClient_EnrollAndIngestChunkingWithRejected(t *testing.T) {
	var mu sync.Mutex
	var batchSizes []int
	var maxBodySeen int

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/enroll":
			var req model.EnrollRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			if req.EnrollCode != "code-1234567890abcdef" {
				http.Error(w, `{"error":"unauthorized","message":"bad code"}`, http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(model.EnrollResponse{
				GroupID:     "home-ultra",
				UserID:      "alice",
				DeviceID:    req.DeviceID,
				DeviceToken: "tok-home-ultra-secret",
				EnrolledAt:  "2026-12-07T04:00:00Z",
			})

		case "/v1/ingest":
			if r.Header.Get("Authorization") != "Bearer tok-home-ultra-secret" {
				http.Error(w, `{"error":"unauthorized","message":"bad token"}`, http.StatusUnauthorized)
				return
			}
			body, _ := io.ReadAll(r.Body)
			if len(body) > MaxIngestBatchBytes {
				http.Error(w, `{"error":"payload_too_large","message":"too large"}`, http.StatusRequestEntityTooLarge)
				return
			}
			var batch model.IngestBatch
			if err := json.Unmarshal(body, &batch); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			if len(batch.Events) > MaxIngestBatchEvents {
				http.Error(w, `{"error":"payload_too_large","message":"too many events"}`, http.StatusRequestEntityTooLarge)
				return
			}

			mu.Lock()
			batchSizes = append(batchSizes, len(batch.Events))
			if len(body) > maxBodySeen {
				maxBodySeen = len(body)
			}
			batchNum := len(batchSizes)
			mu.Unlock()

			// Simulate 1 partial rejected item in the first batch while accepting the rest.
			var rejected []model.IngestRejectedItem
			accepted := len(batch.Events)
			if batchNum == 1 {
				evID := batch.Events[0].EventID
				rejected = []model.IngestRejectedItem{
					{Index: 0, EventID: &evID, ErrorCode: "future_timestamp", Message: "event_ts too far in future"},
				}
				accepted--
			}

			_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
				AcceptedCount:  accepted,
				DuplicateCount: 0,
				IgnoredCount:   0,
				Rejected:       rejected,
				ServerTimeUTC:  "2026-12-07T14:30:01Z",
				ClockSkewMs:    -15,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	client := newTestClient("0.1.0-test")
	ctx := context.Background()

	// 1. Test enroll.
	enr, err := client.Enroll(ctx, srv.URL, model.EnrollRequest{
		GroupID:    "home-ultra",
		EnrollCode: "code-1234567890abcdef",
		DeviceID:   "alice-mbp",
		OS:         "macos",
	})
	if err != nil {
		t.Fatalf("Enroll failed: %v", err)
	}
	if enr.GroupID != "home-ultra" || enr.UserID != "alice" || enr.DeviceToken != "tok-home-ultra-secret" {
		t.Fatalf("unexpected enroll response: %+v", enr)
	}

	// 2. Test ingest chunking over 450 events (must chunk into 100 + 100 + 100 + 100 + 50, all <=256KB).
	events := make([]model.UsageEvent, 450)
	for i := range events {
		events[i] = makeSampleUsageEvent(i + 1)
	}

	summary, err := client.IngestEvents(ctx, srv.URL, enr.DeviceToken, events, time.Date(2026, 12, 7, 14, 30, 0, 0, time.UTC), false)
	if err != nil {
		t.Fatalf("IngestEvents failed: %v", err)
	}
	if summary.BatchesSent != 5 {
		t.Fatalf("expected 5 batches, got %d (sizes=%v)", summary.BatchesSent, batchSizes)
	}
	if summary.AcceptedCount != 449 || len(summary.Rejected) != 1 || summary.Rejected[0].ErrorCode != "future_timestamp" {
		t.Fatalf("unexpected summary: %+v", summary)
	}
	if maxBodySeen > MaxIngestBatchBytes {
		t.Fatalf("batch body exceeded 256KB: %d", maxBodySeen)
	}
}

func TestClient_HTTPSEnforcementAndRedirectProtection(t *testing.T) {
	ctx := context.Background()

	// 1. Default production client MUST reject http:// including loopback!
	prodClient := NewClient("0.1.0")
	for _, bad := range []string{
		"http://hub.example.com",
		"http://127.0.0.1:8080",
		"http://localhost:8080",
		"http://[::1]:8080",
		"ftp://hub.example.com",
		"https://user:pass@hub.example.com",
	} {
		if _, err := prodClient.FetchState(ctx, bad, "tok", ""); !errors.Is(err, ErrInsecureHubURL) {
			t.Fatalf("expected ErrInsecureHubURL for %q, got %v", bad, err)
		}
	}

	// Even with AllowInsecureLoopback=true, non-loopback http:// MUST still be rejected!
	loopbackClient := newTestClient("0.1.0")
	if _, err := loopbackClient.FetchState(ctx, "http://evil.example.com", "tok", ""); !errors.Is(err, ErrInsecureHubURL) {
		t.Fatalf("expected ErrInsecureHubURL for non-loopback http even when AllowInsecureLoopback=true, got %v", err)
	}

	// 2. Cross-origin redirect MUST be blocked before leaking Authorization Bearer token!
	var attackerReceivedToken atomic.Bool
	attackerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" {
			attackerReceivedToken.Store(true)
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer attackerSrv.Close()

	hubSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, attackerSrv.URL+"/steal", http.StatusFound)
	}))
	defer hubSrv.Close()

	_, err := loopbackClient.FetchState(ctx, hubSrv.URL, "secret-bearer-token", "")
	if !errors.Is(err, ErrRedirectBlocked) {
		t.Fatalf("expected ErrRedirectBlocked on cross-origin redirect, got %v", err)
	}
	if attackerReceivedToken.Load() {
		t.Fatalf("Bearer token leaked to cross-origin redirect target!")
	}

	// 3. HTTPS -> HTTP downgrade redirect MUST be blocked!
	tlsHub := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, attackerSrv.URL+"/downgrade", http.StatusFound)
	}))
	defer tlsHub.Close()

	tlsClient := NewClient("0.1.0")
	tlsClient.HTTPClient = tlsHub.Client()
	tlsClient.HTTPClient.CheckRedirect = nil // verify Client enforces sameOriginRedirectPolicy even if caller clears it!

	_, err = tlsClient.FetchState(ctx, tlsHub.URL, "secret-tls-token", "")
	if !errors.Is(err, ErrRedirectBlocked) {
		t.Fatalf("expected ErrRedirectBlocked on HTTPS->HTTP downgrade, got %v", err)
	}
	if attackerReceivedToken.Load() {
		t.Fatalf("Bearer token leaked on HTTPS->HTTP downgrade!")
	}
}

func TestClient_StrictIngestResponseValidation(t *testing.T) {
	cases := []struct {
		name string
		body string
	}{
		{"empty_object", `{}`},
		{"short_count", `{"accepted_count":1,"duplicate_count":0,"ignored_count":0,"rejected":[]}`},
		{"over_count", `{"accepted_count":3,"duplicate_count":0,"ignored_count":0,"rejected":[]}`},
		{"negative_count", `{"accepted_count":3,"duplicate_count":-1,"ignored_count":0,"rejected":[]}`},
		{"out_of_range_index", `{"accepted_count":1,"duplicate_count":0,"ignored_count":0,"rejected":[{"index":5,"error_code":"invalid_schema","message":"bad"}]}`},
		{"duplicate_index", `{"accepted_count":0,"duplicate_count":0,"ignored_count":0,"rejected":[{"index":0,"error_code":"invalid_schema","message":"a"},{"index":0,"error_code":"invalid_schema","message":"b"}]}`},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()

			c := newTestClient("0.1.0")
			_, err := c.IngestBatch(context.Background(), srv.URL, "tok", model.IngestBatch{
				Events: []model.UsageEvent{makeSampleUsageEvent(1), makeSampleUsageEvent(2)},
			})
			if !errors.Is(err, ErrInvalidIngestResponse) {
				t.Fatalf("case %s: expected ErrInvalidIngestResponse, got %v", tc.name, err)
			}
		})
	}
}

func TestDaemon_ETag304_AtomicStateWrite_And401GroupIsolation(t *testing.T) {
	var revokedCalls atomic.Int32
	var healthyStateCalls atomic.Int32
	var healthyIngestCalls atomic.Int32
	var healthy304Count atomic.Int32
	var anchorSubmitted atomic.Int32

	const healthyETag = `W/"alice-2026-12-07T14:30:00Z-2026-12-07T14:35:00Z"`

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		if auth == "Bearer tok-revoked" {
			revokedCalls.Add(1)
			http.Error(w, `{"error":"unauthorized","message":"device revoked"}`, http.StatusUnauthorized)
			return
		}
		if auth != "Bearer tok-healthy" {
			http.Error(w, `{"error":"unauthorized","message":"unknown token"}`, http.StatusUnauthorized)
			return
		}

		switch r.URL.Path {
		case "/v1/ingest":
			healthyIngestCalls.Add(1)
			var batch model.IngestBatch
			if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
				AcceptedCount: len(batch.Events),
				Rejected:      []model.IngestRejectedItem{},
				ServerTimeUTC: "2026-12-07T14:30:00Z",
				ClockSkewMs:   0,
			})

		case "/v1/anchor":
			var batch model.QuotaAnchorBatch
			if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			for _, a := range batch.Anchors {
				if !a.AccountVerified {
					http.Error(w, "unverified anchor", http.StatusBadRequest)
					return
				}
				if a.PoolID == "gemini" && a.WindowType == "5h" {
					if math.Abs(a.RemainingPct-95.52562236785889) > 1e-12 {
						http.Error(w, "precision lost", http.StatusBadRequest)
						return
					}
				}
			}
			anchorSubmitted.Add(1)
			_ = json.NewEncoder(w).Encode(model.AnchorResponse{
				UpdatedWindows:    len(batch.Anchors),
				IgnoredOutOfOrder: 0,
				ServerTimeUTC:     "2026-12-07T14:30:00Z",
			})

		case "/v1/state":
			healthyStateCalls.Add(1)
			if r.Header.Get("If-None-Match") == healthyETag {
				healthy304Count.Add(1)
				w.Header().Set("ETag", healthyETag)
				w.WriteHeader(http.StatusNotModified)
				return
			}
			w.Header().Set("ETag", healthyETag)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(sampleStateJSON("home-ultra", 95.5, "2026-12-07T14:30:00Z")))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	dir := t.TempDir()
	brainHealthy := filepath.Join(dir, "brain-healthy")
	brainRevoked := filepath.Join(dir, "brain-revoked")
	userdataDir := filepath.Join(dir, "t3-userdata")
	cachesDir := filepath.Join(dir, "t3-caches")
	dataDir := filepath.Join(dir, "data")
	stateHealthy := filepath.Join(dataDir, "state-home-ultra.json")
	stateRevoked := filepath.Join(dataDir, "state-friends-pro.json")

	// Seed a stale state file for friends-pro so we can assert it gets removed on 401!
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(stateRevoked, []byte(`{"stale":true}`), 0o600); err != nil {
		t.Fatal(err)
	}

	// Write T3 settings.json listing eligible china0001-20x and personal-t3.
	if err := os.MkdirAll(userdataDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(userdataDir, "settings.json"), []byte(`{
	  "providerInstances": {
	    "china0001-20x": { "driver": "antigravity", "enabled": true },
	    "personal-t3": { "driver": "antigravity", "enabled": true }
	  }
	}`), 0o600); err != nil {
		t.Fatal(err)
	}

	// Write a verified T3 cache (china0001-20x) and an unverified personal T3 cache (personal-t3).
	if err := os.MkdirAll(cachesDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cachesDir, "china0001-20x.json"), []byte(`{
	  "instanceId": "china0001-20x",
	  "fetchedAt": "2026-12-07T14:30:00Z",
	  "pools": { "gemini": { "5h": { "usedPercent": 4.474377632141113, "resetAt": "2026-12-07T17:07:13Z" } } }
	}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cachesDir, "personal-t3.json"), []byte(`{
	  "instanceId": "personal-t3",
	  "email": "personal@gmail.com",
	  "fetchedAt": "2026-12-07T14:30:00Z",
	  "pools": { "gemini": { "5h": { "usedPercent": 50.0, "resetAt": "2026-12-07T17:07:13Z" } } }
	}`), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		Upload:        config.UploadConfig{DebounceSeconds: 1, MaxBatchSeconds: 5, StatePollSeconds: 30},
		QuotaProbe:    config.QuotaProbeConfig{NormalPollMinutes: 15, LowPoolPollMinutes: 5, T3CacheMinIntervalSeconds: 60, GroupSkipMinutes: 10},
		T3AutoDiscovery: config.T3AutoDiscoveryConfig{
			Enabled:                     true,
			UserdataDir:                 userdataDir,
			CachesDir:                   cachesDir,
			SkipProxyAndAPIKeyInstances: true,
			ReadT3LimitsCache:           true,
		},
		WatchRoots: []config.WatchRoot{
			{SourceRootID: "r_healthy", ClientApp: "antigravity-app", Path: brainHealthy, Enabled: true},
			{SourceRootID: "r_revoked", ClientApp: "antigravity-cli", Path: brainRevoked, Enabled: true},
		},
		Groups: []config.GroupBinding{
			{
				GroupID:        "home-ultra",
				HubURL:         srv.URL,
				UserID:         "alice",
				DeviceID:       "alice-mbp",
				EnrolledAt:     "2026-12-07T04:00:00Z",
				StateCachePath: stateHealthy,
				AccountFilter: config.AccountFilter{
					Enabled:              true,
					FamilyEmails:         []string{"alice@gmail.com"},
					T3Instances:          []string{"china0001-20x"},
					IgnoreGcpTosAccounts: true,
				},
			},
			{
				GroupID:        "friends-pro",
				HubURL:         srv.URL,
				UserID:         "alice",
				DeviceID:       "alice-mbp-pro",
				EnrolledAt:     "2026-12-07T05:00:00Z",
				StateCachePath: stateRevoked,
				AccountFilter: config.AccountFilter{
					Enabled:              true,
					FamilyEmails:         []string{"alice-pro@gmail.com"},
					IgnoreGcpTosAccounts: true,
				},
			},
		},
	}
	tokens := &config.TokenStore{Tokens: map[string]string{
		"home-ultra":  "tok-healthy",
		"friends-pro": "tok-revoked",
	}}

	d, err := NewDaemon(cfg, tokens, dataDir,
		WithClient(newTestClient("0.1.0-test")),
		WithLogger(log.New(io.Discard, "", 0)),
		WithIdentityResolver(func(clientApp, rootPath, t3InstanceID string) IdentityHint {
			if rootPath == brainHealthy {
				return IdentityHint{AccountEmail: "alice@gmail.com"}
			}
			return IdentityHint{AccountEmail: "alice-pro@gmail.com"}
		}),
	)
	if err != nil {
		t.Fatalf("NewDaemon failed: %v", err)
	}

	// Baseline first scan (empty roots initialized).
	d.ScanLogs()

	// Write live usage logs after baseline initialization.
	writeTranscript(t, filepath.Join(brainHealthy, "c1", ".system_generated", "logs", "transcript.jsonl"),
		`{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-carbon","input_tokens":500,"output_tokens":100,"event_ts":"2026-12-07T14:00:00Z"}`+"\n")
	writeTranscript(t, filepath.Join(brainRevoked, "c2", ".system_generated", "logs", "transcript.jsonl"),
		`{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":300,"output_tokens":80,"event_ts":"2026-12-07T14:01:00Z"}`+"\n")

	ctx := context.Background()

	// Pass 1: healthy group ingests + submits verified anchor + fetches state (200);
	// revoked group hits 401 once, deletes stale state cache, and immediately halts!
	if err := d.RunOnce(ctx); err != nil {
		t.Fatalf("RunOnce pass 1 failed: %v", err)
	}
	if !d.IsGroupRevoked("friends-pro") {
		t.Fatalf("expected friends-pro to be marked revoked after 401")
	}
	if _, err := os.Stat(stateRevoked); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected stale state cache for revoked group to be removed, stat err=%v", err)
	}
	if d.IsGroupRevoked("home-ultra") {
		t.Fatalf("healthy group home-ultra must NOT be marked revoked")
	}
	revokedAfterPass1 := revokedCalls.Load()
	if revokedAfterPass1 != 1 {
		t.Fatalf("expected exactly 1 call for revoked group before immediate halt, got %d", revokedAfterPass1)
	}
	if anchorSubmitted.Load() != 1 {
		t.Fatalf("expected exactly 1 verified anchor upload (personal cache must be skipped), got %d", anchorSubmitted.Load())
	}

	// Verify state.json was atomically written with 0600 permissions.
	rawState, err := os.ReadFile(stateHealthy)
	if err != nil {
		t.Fatalf("read written state.json: %v", err)
	}
	if !strings.Contains(string(rawState), `"group_id": "home-ultra"`) {
		t.Fatalf("unexpected state.json content: %s", string(rawState))
	}
	if runtime.GOOS != "windows" {
		st, _ := os.Stat(stateHealthy)
		if st.Mode().Perm() != 0o600 {
			t.Fatalf("expected 0600 permissions on state.json, got %04o", st.Mode().Perm())
		}
	}

	// Append a new usage event for healthy group and run Pass 2 & Pass 3.
	appendTranscript(t, filepath.Join(brainHealthy, "c1", ".system_generated", "logs", "transcript.jsonl"),
		`{"step_index":2,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":800,"output_tokens":200,"event_ts":"2026-12-07T14:10:00Z"}`+"\n")

	if err := d.RunOnce(ctx); err != nil {
		t.Fatalf("RunOnce pass 2 failed: %v", err)
	}
	if err := d.RunOnce(ctx); err != nil {
		t.Fatalf("RunOnce pass 3 failed: %v", err)
	}

	// Revoked group MUST have received ZERO additional requests after pass 1!
	if revokedCalls.Load() != revokedAfterPass1 {
		t.Fatalf("revoked group continued polling! calls before=%d after=%d", revokedAfterPass1, revokedCalls.Load())
	}
	// Healthy group MUST have ingested the new event AND received 304 Not Modified on subsequent state polls!
	if healthyIngestCalls.Load() != 2 {
		t.Fatalf("expected 2 ingest calls for healthy group, got %d", healthyIngestCalls.Load())
	}
	if healthy304Count.Load() < 2 {
		t.Fatalf("expected ETag 304 responses for healthy group, got %d", healthy304Count.Load())
	}
}

func TestDaemon_IDE_PersonalAccountNonLeak_NoAppFallback(t *testing.T) {
	// P0-2: App is logged into family account (alice@gmail.com), while IDE has either:
	// (a) a personal account in ide_vscdb_path, or (b) missing/unreadable ide_vscdb_path.
	// IDE transcripts MUST NEVER borrow App or CLI credentials!
	dir := t.TempDir()
	brainApp := filepath.Join(dir, "brain-app")
	brainIDE := filepath.Join(dir, "brain-ide")
	dataDir := filepath.Join(dir, "data")

	appStoragePath := filepath.Join(dir, "app_storage.json")
	if err := os.WriteFile(appStoragePath, []byte(`{"lastLoginEmail":"alice@gmail.com","lastLoginIsGcpTos":false}`), 0o600); err != nil {
		t.Fatal(err)
	}
	ideVSCDBPath := filepath.Join(dir, "state.vscdb")
	// Case A: IDE logged into personal account (JSON vscdb).
	if err := os.WriteFile(ideVSCDBPath, []byte(`{"antigravityAuthStatus":"{\"email\":\"personal-work@company.com\",\"isGcpTos\":false}"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		WatchRoots: []config.WatchRoot{
			{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brainApp, Enabled: true},
			{SourceRootID: "agy_ide", ClientApp: "antigravity-ide", Path: brainIDE, Enabled: true},
		},
		Groups: []config.GroupBinding{
			{
				GroupID:        "home-ultra",
				HubURL:         "https://hub.example.com",
				UserID:         "alice",
				DeviceID:       "alice-mbp",
				EnrolledAt:     "2026-12-07T04:00:00Z",
				StateCachePath: filepath.Join(dataDir, "state-home-ultra.json"),
				AccountFilter: config.AccountFilter{
					Enabled:              true,
					FamilyEmails:         []string{"alice@gmail.com"},
					IgnoreGcpTosAccounts: true,
					AppStoragePath:       &appStoragePath,
					IDEVSCDBPath:         &ideVSCDBPath,
				},
			},
		},
	}
	tokens := &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}

	d, err := NewDaemon(cfg, tokens, dataDir, WithLogger(log.New(io.Discard, "", 0)))
	if err != nil {
		t.Fatal(err)
	}
	// Baseline roots first.
	d.ScanLogs()

	// Write a live IDE transcript under personal account -> MUST be dropped!
	ideLog := filepath.Join(brainIDE, "ide-conv-1", ".system_generated", "logs", "transcript.jsonl")
	writeTranscript(t, ideLog,
		`{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-carbon","input_tokens":500,"output_tokens":100,"event_ts":"2026-12-07T14:00:00Z"}`+"\n")

	if n := d.ScanLogs(); n != 0 {
		t.Fatalf("expected 0 enqueued events for personal IDE account, got %d", n)
	}

	// Case B: Delete ide_vscdb_path -> IDE MUST still return unknown and NOT borrow App's alice@gmail.com!
	_ = os.Remove(ideVSCDBPath)
	appendTranscript(t, ideLog,
		`{"step_index":2,"source":"MODEL","status":"DONE","model":"gemini-4-carbon","input_tokens":600,"output_tokens":100,"event_ts":"2026-12-07T14:05:00Z"}`+"\n")
	if n := d.ScanLogs(); n != 0 {
		t.Fatalf("expected 0 enqueued events when ide_vscdb_path is missing (must NOT fall back to App!), got %d", n)
	}

	// Meanwhile App transcript IS enqueued using app_storage.json!
	appLog := filepath.Join(brainApp, "app-conv-1", ".system_generated", "logs", "transcript.jsonl")
	writeTranscript(t, appLog,
		`{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":400,"output_tokens":50,"event_ts":"2026-12-07T14:06:00Z"}`+"\n")
	if n := d.ScanLogs(); n != 1 {
		t.Fatalf("expected 1 enqueued event for family App account, got %d", n)
	}
}

func TestDaemon_FirstInstallEOFInit_AndConversationOwnerConflictSuppression(t *testing.T) {
	dir := t.TempDir()
	brainDir := filepath.Join(dir, "brain")
	dataDir := filepath.Join(dir, "data")

	// Pre-existing historical transcript with 1 complete line + 1 partial line BEFORE first install.
	logFile := filepath.Join(brainDir, "conv-hist", ".system_generated", "logs", "transcript.jsonl")
	histLine := `{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":100,"output_tokens":50,"event_ts":"2026-12-01T10:00:00Z"}` + "\n"
	partialLine := `{"step_index":2,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":200`
	writeTranscript(t, logFile, histLine+partialLine)

	currentEmail := "alice@gmail.com"
	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		WatchRoots: []config.WatchRoot{
			{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brainDir, Enabled: true},
		},
		Groups: []config.GroupBinding{
			{
				GroupID:        "home-ultra",
				HubURL:         "https://hub.example.com",
				UserID:         "alice",
				DeviceID:       "alice-mbp",
				EnrolledAt:     "2026-12-07T04:00:00Z",
				StateCachePath: filepath.Join(dataDir, "state-home-ultra.json"),
				AccountFilter: config.AccountFilter{
					Enabled:              true,
					FamilyEmails:         []string{"alice@gmail.com", "bob@gmail.com"},
					IgnoreGcpTosAccounts: true,
				},
			},
		},
	}
	tokens := &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}

	d, err := NewDaemon(cfg, tokens, dataDir,
		WithLogger(log.New(io.Discard, "", 0)),
		WithIdentityResolver(func(clientApp, rootPath, t3InstanceID string) IdentityHint {
			return IdentityHint{AccountEmail: currentEmail}
		}),
	)
	if err != nil {
		t.Fatal(err)
	}

	// 1. First live scan MUST initialize checkpoint at last complete newline boundary and enqueue 0 historical events!
	if n := d.ScanLogs(); n != 0 {
		t.Fatalf("first live scan MUST NOT upload historical lines, got %d enqueued", n)
	}
	cp, ok := d.scan.GetCheckpoint(logFile)
	if !ok || cp.Offset != int64(len(histLine)) {
		t.Fatalf("expected checkpoint initialized at last newline boundary (%d), got ok=%v cp=%+v", len(histLine), ok, cp)
	}

	// 2. Complete the partial line while alice@gmail.com is signed in -> enqueues 1 event AND records alice as owner!
	appendTranscript(t, logFile, `,"output_tokens":60,"event_ts":"2026-12-07T14:00:00Z"}`+"\n")
	if n := d.ScanLogs(); n != 1 {
		t.Fatalf("expected 1 enqueued event after completing partial line, got %d", n)
	}
	owner, hasOwner := d.ConversationOwner("agy_app", "conv-hist")
	if !hasOwner || !owner.MatchesEmail("alice@gmail.com") || owner.Email != "" || owner.GroupID != "home-ultra" {
		t.Fatalf("expected hashed owner alice@gmail.com persisted, got hasOwner=%v owner=%+v", hasOwner, owner)
	}
	if rawScan, err := os.ReadFile(filepath.Join(dataDir, "state", "scan.json")); err != nil || strings.Contains(strings.ToLower(string(rawScan)), "alice@gmail.com") {
		t.Fatalf("state/scan.json must not contain plaintext email: err=%v raw=%s", err, string(rawScan))
	}

	// 3. Switch signed-in account to bob@gmail.com (different owner in same family group!) ->
	//    new lines in alice's conversation MUST be suppressed!
	currentEmail = "bob@gmail.com"
	appendTranscript(t, logFile,
		`{"step_index":3,"source":"MODEL","status":"DONE","model":"gemini-4-carbon","input_tokens":999,"output_tokens":100,"event_ts":"2026-12-07T14:05:00Z"}`+"\n")
	if n := d.ScanLogs(); n != 0 {
		t.Fatalf("expected conflicting owner usage to be suppressed, got %d enqueued", n)
	}

	// 4. Switch back to alice@gmail.com -> step 3 MUST STILL stay suppressed (checkpoint advanced past it!),
	//    while step 4 written now IS enqueued!
	currentEmail = "alice@gmail.com"
	if n := d.ScanLogs(); n != 0 {
		t.Fatalf("expected previously suppressed step 3 to remain skipped, got %d", n)
	}
	appendTranscript(t, logFile,
		`{"step_index":4,"source":"MODEL","status":"DONE","model":"gemini-4-carbon","input_tokens":333,"output_tokens":50,"event_ts":"2026-12-07T14:10:00Z"}`+"\n")
	if n := d.ScanLogs(); n != 1 {
		t.Fatalf("expected step 4 under matching owner alice to be enqueued, got %d", n)
	}
}

func TestDaemon_BackfillDryRunVsRealBackfill_AndOwnershipEnforcement(t *testing.T) {
	var ingestCalls atomic.Int32
	var rollbackCalls atomic.Int32
	var receivedBackfillFlag atomic.Bool
	var receivedWatermark string
	var receivedBackfillIDs []string
	var rolledBackIDs []string
	var receivedEvents []model.UsageEvent
	var mu sync.Mutex

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/ingest" && r.Method == http.MethodPost:
			ingestCalls.Add(1)
			var batch model.IngestBatch
			if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			receivedBackfillFlag.Store(batch.IsBackfill)
			mu.Lock()
			receivedWatermark = batch.LogsFlushedUntil
			receivedBackfillIDs = append(receivedBackfillIDs, batch.BackfillID)
			receivedEvents = append(receivedEvents, batch.Events...)
			mu.Unlock()

			_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
				AcceptedCount: len(batch.Events),
				Rejected:      []model.IngestRejectedItem{},
				ServerTimeUTC: "2026-12-07T15:00:00Z",
				BackfillID:    batch.BackfillID,
			})
		case strings.HasPrefix(r.URL.Path, "/v1/backfill/") && r.Method == http.MethodDelete:
			id := strings.TrimPrefix(r.URL.Path, "/v1/backfill/")
			rollbackCalls.Add(1)
			mu.Lock()
			rolledBackIDs = append(rolledBackIDs, id)
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(model.BackfillRollbackResponse{
				BackfillID:    id,
				DeletedCount:  3,
				ServerTimeUTC: "2026-12-07T15:05:00Z",
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	dir := t.TempDir()
	brainApp := filepath.Join(dir, "brain-app")
	brainCLI := filepath.Join(dir, "brain-cli")
	dataDir := filepath.Join(dir, "data")

	// Owned conversation (3 events: 1 before --since, 2 on/after --since: 10:00 and 12:00).
	ownedFile := filepath.Join(brainApp, "conv-owned", ".system_generated", "logs", "transcript.jsonl")
	writeTranscript(t, ownedFile,
		`{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":100,"output_tokens":50,"event_ts":"2026-12-06T09:00:00Z"}`+"\n"+
			`{"step_index":2,"source":"MODEL","status":"DONE","model":"gemini-4-carbon","input_tokens":200,"output_tokens":60,"event_ts":"2026-12-07T10:00:00Z"}`+"\n"+
			`{"step_index":3,"source":"MODEL","status":"DONE","model":"claude-sonnet-5-5","input_tokens":300,"output_tokens":70,"event_ts":"2026-12-07T12:00:00Z"}`+"\n")

	// Unowned historical conversation (11:00) -> included by default, skipped when OwnedOnly=true!
	unownedFile := filepath.Join(brainApp, "conv-unowned", ".system_generated", "logs", "transcript.jsonl")
	writeTranscript(t, unownedFile,
		`{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-carbon","input_tokens":777,"output_tokens":77,"event_ts":"2026-12-07T11:00:00Z"}`+"\n")

	// Conflicting-owner conversation (owned by bob@gmail.com) -> ALWAYS rejected!
	conflictFile := filepath.Join(brainApp, "conv-bob", ".system_generated", "logs", "transcript.jsonl")
	writeTranscript(t, conflictFile,
		`{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-carbon","input_tokens":888,"output_tokens":88,"event_ts":"2026-12-07T11:30:00Z"}`+"\n")

	// Second source (agy_cli) with 1 unowned event at 10:30 for --source filtering test.
	cliFile := filepath.Join(brainCLI, "conv-cli", ".system_generated", "logs", "transcript.jsonl")
	writeTranscript(t, cliFile,
		`{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":444,"output_tokens":44,"event_ts":"2026-12-07T10:30:00Z"}`+"\n")

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		WatchRoots: []config.WatchRoot{
			{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brainApp, Enabled: true},
			{SourceRootID: "agy_cli", ClientApp: "antigravity-cli", Path: brainCLI, Enabled: true},
		},
		Groups: []config.GroupBinding{
			{
				GroupID:        "home-ultra",
				HubURL:         srv.URL,
				UserID:         "alice",
				DeviceID:       "alice-mbp",
				EnrolledAt:     "2026-12-07T04:00:00Z",
				StateCachePath: filepath.Join(dataDir, "state-home-ultra.json"),
				AccountFilter: config.AccountFilter{
					Enabled:              true,
					FamilyEmails:         []string{"alice@gmail.com", "bob@gmail.com"},
					IgnoreGcpTosAccounts: true,
				},
			},
		},
	}
	tokens := &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok-123"}}

	fixedNow := time.Date(2026, 12, 7, 15, 0, 0, 0, time.UTC)
	d, err := NewDaemon(cfg, tokens, dataDir,
		WithClient(newTestClient("0.1.0-test")),
		WithLogger(log.New(io.Discard, "", 0)),
		WithNowFunc(func() time.Time { return fixedNow }),
		WithIdentityResolver(func(clientApp, rootPath, t3InstanceID string) IdentityHint {
			return IdentityHint{AccountEmail: "alice@gmail.com"}
		}),
	)
	if err != nil {
		t.Fatal(err)
	}

	// Register verified owners for conv-owned (alice) and conv-bob (bob); leave conv-unowned & conv-cli unowned!
	if err := d.RecordConversationOwner("agy_app", "conv-owned", "alice@gmail.com", "home-ultra", fixedNow); err != nil {
		t.Fatal(err)
	}
	if err := d.RecordConversationOwner("agy_app", "conv-bob", "bob@gmail.com", "home-ultra", fixedNow); err != nil {
		t.Fatal(err)
	}

	since := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)
	until := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)

	// 1. OwnedOnly dry-run MUST skip both conv-unowned and conv-bob (2 owned events only) and make zero HTTP calls.
	ownedDry, err := d.Backfill(context.Background(), BackfillOptions{
		Since:     since,
		Sources:   []string{"agy_app"},
		GroupID:   "home-ultra",
		DryRun:    true,
		OwnedOnly: true,
	})
	if err != nil {
		t.Fatalf("owned-only dry-run backfill failed: %v", err)
	}
	if ingestCalls.Load() != 0 {
		t.Fatalf("dry-run made %d HTTP calls, expected 0", ingestCalls.Load())
	}
	if g := ownedDry.Groups["home-ultra"]; g == nil || g.MatchedEvents != 2 || g.SkippedOwnedOnlyFiles != 1 || g.SkippedConflictFiles != 1 {
		t.Fatalf("unexpected owned-only dry-run result: %+v", g)
	}

	// 2. Default dry-run with [10:00, 12:00) + --source agy_app MUST include unowned (11:00),
	//    exclude 12:00 (half-open upper bound), exclude agy_cli (10:30), and still exclude conv-bob!
	segDry, err := d.Backfill(context.Background(), BackfillOptions{
		Since:   since,
		Until:   &until,
		Sources: []string{"agy_app"},
		GroupID: "home-ultra",
		DryRun:  true,
	})
	if err != nil {
		t.Fatalf("segment dry-run backfill failed: %v", err)
	}
	if g := segDry.Groups["home-ultra"]; g == nil || g.MatchedEvents != 2 || len(g.Sources) != 1 || g.Sources[0].OwnedEvents != 1 || g.Sources[0].UnownedEvents != 1 {
		t.Fatalf("unexpected segment dry-run result: %+v", g)
	}

	// 3. Unknown --source or invalid --until <= --since MUST return error.
	if _, err := d.Backfill(context.Background(), BackfillOptions{Since: since, Sources: []string{"nonexistent"}}); err == nil {
		t.Fatalf("expected error for unknown --source")
	}
	if _, err := d.Backfill(context.Background(), BackfillOptions{Since: until, Until: &since}); err == nil {
		t.Fatalf("expected error for --until <= --since")
	}

	// 4. Real backfill for --source agy_app (no --until) MUST include owned(2) + unowned(1) = 3 events,
	//    exclude conv-bob & agy_cli, tag with backfill_id, keep last confirmed watermark, and save local history!
	wmBefore := d.LastConfirmedFlushedUntil("home-ultra")
	realRes, err := d.Backfill(context.Background(), BackfillOptions{
		Since:   since,
		Sources: []string{"agy_app"},
		GroupID: "home-ultra",
		DryRun:  false,
	})
	if err != nil {
		t.Fatalf("real backfill failed: %v", err)
	}
	if ingestCalls.Load() != 1 {
		t.Fatalf("expected 1 ingest batch, got %d", ingestCalls.Load())
	}
	if !receivedBackfillFlag.Load() {
		t.Fatalf("expected is_backfill=true on real backfill batch")
	}
	if receivedWatermark != "2026-12-07T04:00:00Z" {
		t.Fatalf("backfill must send last confirmed watermark (2026-12-07T04:00:00Z), got %q", receivedWatermark)
	}
	if !d.LastConfirmedFlushedUntil("home-ultra").Equal(wmBefore) {
		t.Fatalf("backfill must NOT advance live logs_flushed_until")
	}
	if len(receivedEvents) != 3 {
		t.Fatalf("expected 3 uploaded events (2 owned + 1 unowned), got %d", len(receivedEvents))
	}
	g := realRes.Groups["home-ultra"]
	if g == nil || g.AcceptedCount != 3 || g.UploadedEvents != 3 || !validBackfillIDRe.MatchString(g.BackfillID) {
		t.Fatalf("unexpected real backfill result: %+v", g)
	}
	if len(receivedBackfillIDs) != 1 || receivedBackfillIDs[0] != g.BackfillID {
		t.Fatalf("expected Hub to receive backfill_id %q, got %v", g.BackfillID, receivedBackfillIDs)
	}
	hist := d.ListBackfills("")
	if len(hist) != 1 || hist[0].BackfillID != g.BackfillID || hist[0].AcceptedCount != 3 || hist[0].RolledBackAt != "" {
		t.Fatalf("unexpected local backfill history: %+v", hist)
	}

	// 5. RollbackBackfill MUST call DELETE /v1/backfill/<id> and mark local history rolled back!
	rbRes, err := d.RollbackBackfill(context.Background(), g.BackfillID, "")
	if err != nil {
		t.Fatalf("RollbackBackfill failed: %v", err)
	}
	if rollbackCalls.Load() != 1 || rbRes.DeletedCount != 3 || len(rolledBackIDs) != 1 || rolledBackIDs[0] != g.BackfillID {
		t.Fatalf("unexpected rollback result: %+v calls=%d ids=%v", rbRes, rollbackCalls.Load(), rolledBackIDs)
	}
	histAfter := d.ListBackfills("home-ultra")
	if len(histAfter) != 1 || histAfter[0].RolledBackAt == "" || histAfter[0].DeletedCount != 3 {
		t.Fatalf("expected local backfill record marked rolled back, got %+v", histAfter)
	}
}

func TestDaemon_TranscriptRotationAndInPlaceOverwriteRewind(t *testing.T) {
	dir := t.TempDir()
	brainDir := filepath.Join(dir, "brain")
	dataDir := filepath.Join(dir, "data")

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		WatchRoots:    []config.WatchRoot{{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brainDir, Enabled: true}},
		Groups: []config.GroupBinding{{
			GroupID: "home-ultra", HubURL: "https://hub.example.com", UserID: "alice", DeviceID: "mbp", EnrolledAt: "2026-12-07T04:00:00Z",
			AccountFilter: config.AccountFilter{Enabled: true, FamilyEmails: []string{"alice@gmail.com"}, IgnoreGcpTosAccounts: true},
		}},
	}
	tokens := &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}
	d, err := NewDaemon(cfg, tokens, dataDir,
		WithLogger(log.New(io.Discard, "", 0)),
		WithIdentityResolver(func(clientApp, rootPath, t3InstanceID string) IdentityHint {
			return IdentityHint{AccountEmail: "alice@gmail.com"}
		}),
	)
	if err != nil {
		t.Fatal(err)
	}
	d.ScanLogs() // baseline

	logFile := filepath.Join(brainDir, "conv-rot", ".system_generated", "logs", "transcript.jsonl")
	line1 := `{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":100,"output_tokens":10,"event_ts":"2026-12-07T14:00:00Z"}` + "\n"
	writeTranscript(t, logFile, line1)
	if n := d.ScanLogs(); n != 1 {
		t.Fatalf("expected 1 initial live event, got %d", n)
	}

	// 1. Same-size in-place overwrite -> daemon MUST detect TailFingerprint mismatch and rewind!
	lineOverwrite := `{"step_index":2,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":200,"output_tokens":20,"event_ts":"2026-12-07T14:05:00Z"}` + "\n"
	if len(lineOverwrite) != len(line1) {
		t.Fatalf("length mismatch in test")
	}
	f, err := os.OpenFile(logFile, os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString(lineOverwrite)
	f.Close()

	if n := d.ScanLogs(); n != 1 {
		t.Fatalf("expected 1 event after same-size in-place overwrite rewind, got %d", n)
	}

	// 2. Rotate via rename with a larger file (keep old fd open on Unix / move aside on Windows to guarantee new FileID) -> MUST rewind!
	if runtime.GOOS != "windows" {
		oldFD, err := os.Open(logFile)
		if err != nil {
			t.Fatal(err)
		}
		defer oldFD.Close()
	}

	tmp := filepath.Join(filepath.Dir(logFile), "transcript.new.jsonl")
	writeTranscript(t, tmp,
		`{"step_index":3,"source":"MODEL","status":"DONE","model":"gemini-4-carbon","input_tokens":300,"output_tokens":30,"event_ts":"2026-12-07T14:10:00Z"}`+"\n"+
			`{"step_index":4,"source":"MODEL","status":"DONE","model":"gemini-4-carbon","input_tokens":400,"output_tokens":40,"event_ts":"2026-12-07T14:11:00Z"}`+"\n")
	if runtime.GOOS == "windows" {
		if err := os.Rename(logFile, logFile+".old"); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Rename(tmp, logFile); err != nil {
		t.Fatal(err)
	}
	if n := d.ScanLogs(); n != 2 {
		t.Fatalf("expected 2 events after rotated file rewind, got %d", n)
	}
}

func TestDaemon_LogsFlushedUntilWatermark_MultiChunkAnchorAndFailure(t *testing.T) {
	var mu sync.Mutex
	var ingestWatermarks []string
	var anchorWatermarks []string
	var failNextIngest atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/ingest":
			if failNextIngest.Load() {
				http.Error(w, "temporary outage", http.StatusServiceUnavailable)
				return
			}
			var batch model.IngestBatch
			_ = json.NewDecoder(r.Body).Decode(&batch)
			mu.Lock()
			ingestWatermarks = append(ingestWatermarks, batch.LogsFlushedUntil)
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
				AcceptedCount: len(batch.Events),
				Rejected:      []model.IngestRejectedItem{},
				ServerTimeUTC: "2026-12-07T14:30:00Z",
			})
		case "/v1/anchor":
			var batch model.QuotaAnchorBatch
			_ = json.NewDecoder(r.Body).Decode(&batch)
			mu.Lock()
			anchorWatermarks = append(anchorWatermarks, batch.LogsFlushedUntil)
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(model.AnchorResponse{UpdatedWindows: len(batch.Anchors), ServerTimeUTC: "2026-12-07T14:30:00Z"})
		case "/v1/state":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(sampleStateJSON("home-ultra", 90.0, "2026-12-07T14:30:00Z")))
		}
	}))
	defer srv.Close()

	dir := t.TempDir()
	brainDir := filepath.Join(dir, "brain")
	userdataDir := filepath.Join(dir, "userdata")
	cachesDir := filepath.Join(dir, "caches")
	dataDir := filepath.Join(dir, "data")

	_ = os.MkdirAll(userdataDir, 0o755)
	_ = os.MkdirAll(cachesDir, 0o755)
	_ = os.WriteFile(filepath.Join(userdataDir, "settings.json"), []byte(`{"providerInstances":{"china0001-20x":{"driver":"antigravity","enabled":true}}}`), 0o600)
	_ = os.WriteFile(filepath.Join(cachesDir, "china0001-20x.json"), []byte(`{"instanceId":"china0001-20x","fetchedAt":"2026-12-07T14:15:00Z","pools":{"gemini":{"5h":{"usedPercent":5.0,"resetAt":"2026-12-07T18:00:00Z"}}}}`), 0o600)

	curTime := time.Date(2026, 12, 7, 14, 15, 0, 0, time.UTC)
	cfg := &config.DeviceConfig{
		SchemaVersion:   model.SchemaVersion,
		OS:              "macos",
		Upload:          config.UploadConfig{DebounceSeconds: 1, MaxBatchSeconds: 5, StatePollSeconds: 60},
		QuotaProbe:      config.QuotaProbeConfig{NormalPollMinutes: 15, LowPoolPollMinutes: 5, T3CacheMinIntervalSeconds: 60, GroupSkipMinutes: 10},
		T3AutoDiscovery: config.T3AutoDiscoveryConfig{Enabled: true, UserdataDir: userdataDir, CachesDir: cachesDir, SkipProxyAndAPIKeyInstances: true, ReadT3LimitsCache: true},
		WatchRoots:      []config.WatchRoot{{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brainDir, Enabled: true}},
		Groups: []config.GroupBinding{{
			GroupID: "home-ultra", HubURL: srv.URL, UserID: "alice", DeviceID: "mbp", EnrolledAt: "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state-home-ultra.json"),
			AccountFilter:  config.AccountFilter{Enabled: true, FamilyEmails: []string{"alice@gmail.com"}, T3Instances: []string{"china0001-20x"}, IgnoreGcpTosAccounts: true},
		}},
	}
	tokens := &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}

	d, err := NewDaemon(cfg, tokens, dataDir,
		WithClient(newTestClient("0.1.0")),
		WithLogger(log.New(io.Discard, "", 0)),
		WithNowFunc(func() time.Time { return curTime }),
		WithIdentityResolver(func(clientApp, rootPath, t3InstanceID string) IdentityHint {
			return IdentityHint{AccountEmail: "alice@gmail.com"}
		}),
	)
	if err != nil {
		t.Fatal(err)
	}
	d.ScanLogs() // baseline

	// 1. Anchor-only upload BEFORE any live flush MUST send enrolled watermark (04:00:00Z) and NOT advance it!
	if err := d.ScanAndSubmitT3Anchors(context.Background(), true); err != nil {
		t.Fatalf("anchor upload failed: %v", err)
	}
	if len(anchorWatermarks) != 1 || anchorWatermarks[0] != "2026-12-07T04:00:00Z" {
		t.Fatalf("expected anchor watermark 2026-12-07T04:00:00Z, got %v", anchorWatermarks)
	}
	if got := d.LastConfirmedFlushedUntil("home-ultra").Format("2006-01-02T15:04:05Z"); got != "2026-12-07T04:00:00Z" {
		t.Fatalf("anchor upload must NOT advance live watermark, got %s", got)
	}

	// 2. Write 250 events (> 100 max batch size -> 3 chunks: 100 + 100 + 50!).
	curTime = time.Date(2026, 12, 7, 14, 20, 0, 0, time.UTC)
	var sb strings.Builder
	for i := 1; i <= 250; i++ {
		fmt.Fprintf(&sb, `{"step_index":%d,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":%d,"output_tokens":10,"event_ts":"2026-12-07T14:19:00Z"}`+"\n", i, 100+i)
	}
	writeTranscript(t, filepath.Join(brainDir, "conv-big", ".system_generated", "logs", "transcript.jsonl"), sb.String())
	if n := d.ScanLogs(); n != 250 {
		t.Fatalf("expected 250 scanned events, got %d", n)
	}

	// 3. First attempt fails (503) -> watermark MUST NOT advance and FlushDueGroups MUST return error!
	failNextIngest.Store(true)
	curTime = time.Date(2026, 12, 7, 14, 25, 0, 0, time.UTC) // advance clock AFTER scan!
	if err := d.FlushDueGroups(context.Background(), true); err == nil {
		t.Fatalf("expected error on 503 flush failure")
	}
	if got := d.LastConfirmedFlushedUntil("home-ultra").Format("2006-01-02T15:04:05Z"); got != "2026-12-07T04:00:00Z" {
		t.Fatalf("failed flush must NOT advance watermark, got %s", got)
	}

	// 4. Retry succeeds: chunks 1 & 2 (100 events each) MUST send old confirmed watermark (04:00:00Z),
	//    chunk 3 (final 50 events) MUST send scannedAt (14:20:00Z, NOT upload time 14:25:00Z!)
	failNextIngest.Store(false)
	if err := d.FlushDueGroups(context.Background(), true); err != nil {
		t.Fatalf("flush retry failed: %v", err)
	}
	if len(ingestWatermarks) != 3 {
		t.Fatalf("expected 3 ingest chunks, got %d (%v)", len(ingestWatermarks), ingestWatermarks)
	}
	if ingestWatermarks[0] != "2026-12-07T04:00:00Z" || ingestWatermarks[1] != "2026-12-07T04:00:00Z" {
		t.Fatalf("intermediate chunks 1 & 2 must send last confirmed watermark 04:00:00Z, got %v", ingestWatermarks)
	}
	if ingestWatermarks[2] != "2026-12-07T14:20:00Z" {
		t.Fatalf("final chunk 3 must send scannedAt 14:20:00Z (NOT 14:25:00Z), got %s", ingestWatermarks[2])
	}
	if got := d.LastConfirmedFlushedUntil("home-ultra").Format("2006-01-02T15:04:05Z"); got != "2026-12-07T14:20:00Z" {
		t.Fatalf("confirmed watermark should advance to 14:20:00Z after full flush, got %s", got)
	}
}

func TestDaemon_T3AnchorIgnoresProxyAndUnlistedCaches_PreservesGcpTos(t *testing.T) {
	var submittedCount atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/anchor" {
			submittedCount.Add(1)
			_ = json.NewEncoder(w).Encode(model.AnchorResponse{UpdatedWindows: 1, ServerTimeUTC: "2026-12-07T14:30:00Z"})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	dir := t.TempDir()
	userdataDir := filepath.Join(dir, "userdata")
	cachesDir := filepath.Join(dir, "caches")
	dataDir := filepath.Join(dir, "data")
	_ = os.MkdirAll(userdataDir, 0o755)
	_ = os.MkdirAll(cachesDir, 0o755)

	// Configure settings.json with:
	// - proxy-inst (proxyUrl -> EXCLUDED even though cache file exists & is in t3_instances!)
	// - gcp-inst (eligible driver, but its OAuth token has isGcpTos=true -> DROPPED!)
	// - unlisted-rogue (NOT in settings.json at all, even though cache file exists -> IGNORED!)
	// - eligible-ok (eligible + family email -> SUBMITTED!)
	_ = os.WriteFile(filepath.Join(userdataDir, "settings.json"), []byte(`{
	  "providerInstances": {
	    "proxy-inst": { "driver": "antigravity", "enabled": true, "proxyUrl": "http://127.0.0.1:8080" },
	    "gcp-inst": { "driver": "antigravity", "enabled": true },
	    "eligible-ok": { "driver": "antigravity", "enabled": true }
	  }
	}`), 0o600)

	// Write OAuth token with isGcpTos=true for gcp-inst!
	gcpHash := sha256Hex("gcp-inst")
	gcpTokPath := filepath.Join(userdataDir, "providers", "antigravity", gcpHash, "antigravity-acp", "antigravity-oauth-token")
	_ = os.MkdirAll(filepath.Dir(gcpTokPath), 0o755)
	_ = os.WriteFile(gcpTokPath, []byte(`{"id_token_email":"alice@gmail.com","is_gcp_tos":true}`), 0o600)

	// Write cache files for all 4 instances!
	for _, id := range []string{"proxy-inst", "gcp-inst", "unlisted-rogue", "eligible-ok"} {
		body := fmt.Sprintf(`{"instanceId":%q,"fetchedAt":"2026-12-07T14:30:00Z","pools":{"gemini":{"5h":{"usedPercent":10.0,"resetAt":"2026-12-07T18:00:00Z"}}}}`, id)
		_ = os.WriteFile(filepath.Join(cachesDir, id+".json"), []byte(body), 0o600)
	}

	cfg := &config.DeviceConfig{
		SchemaVersion:   model.SchemaVersion,
		OS:              "macos",
		QuotaProbe:      config.QuotaProbeConfig{NormalPollMinutes: 15, LowPoolPollMinutes: 5, T3CacheMinIntervalSeconds: 60, GroupSkipMinutes: 10},
		T3AutoDiscovery: config.T3AutoDiscoveryConfig{Enabled: true, UserdataDir: userdataDir, CachesDir: cachesDir, SkipProxyAndAPIKeyInstances: true, ReadT3LimitsCache: true},
		Groups: []config.GroupBinding{{
			GroupID: "home-ultra", HubURL: srv.URL, UserID: "alice", DeviceID: "mbp", EnrolledAt: "2026-12-07T04:00:00Z",
			AccountFilter: config.AccountFilter{
				Enabled:              true,
				FamilyEmails:         []string{"alice@gmail.com"},
				T3Instances:          []string{"proxy-inst", "gcp-inst", "unlisted-rogue", "eligible-ok"},
				IgnoreGcpTosAccounts: true,
			},
		}},
	}
	tokens := &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}

	d, err := NewDaemon(cfg, tokens, dataDir,
		WithClient(newTestClient("0.1.0")),
		WithLogger(log.New(io.Discard, "", 0)),
	)
	if err != nil {
		t.Fatal(err)
	}

	if err := d.ScanAndSubmitT3Anchors(context.Background(), true); err != nil {
		t.Fatalf("ScanAndSubmitT3Anchors failed: %v", err)
	}
	if submittedCount.Load() != 1 {
		t.Fatalf("expected ONLY 1 anchor (eligible-ok), got %d", submittedCount.Load())
	}
}

func TestDaemon_Ingest413Split_FutureTimestampRetention_PermanentQuarantine_Malformed200NoAck(t *testing.T) {
	var mode atomic.Int32 // 0=malformed200, 1=413-split-gt2, 2=partial-rejects
	var mu sync.Mutex
	var batchSizes []int

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/state" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(sampleStateJSON("home-ultra", 85.0, "2026-12-07T14:30:00Z")))
			return
		}
		if r.URL.Path != "/v1/ingest" {
			http.NotFound(w, r)
			return
		}
		var batch model.IngestBatch
		_ = json.NewDecoder(r.Body).Decode(&batch)
		mu.Lock()
		batchSizes = append(batchSizes, len(batch.Events))
		mu.Unlock()

		switch mode.Load() {
		case 0:
			// Malformed empty 200 `{}` -> MUST fail and NOT ack!
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{}`))
		case 1:
			// Simulate HTTP 413 whenever len(events) > 2, AND also reject event #4 as 413 even at size 1!
			if len(batch.Events) > 2 {
				http.Error(w, "too large", http.StatusRequestEntityTooLarge)
				return
			}
			if len(batch.Events) == 1 && batch.Events[0].EventID == fmt.Sprintf("%064x", 4) {
				http.Error(w, "single oversized event", http.StatusRequestEntityTooLarge)
				return
			}
			if len(batch.Events) == 2 && (batch.Events[0].EventID == fmt.Sprintf("%064x", 4) || batch.Events[1].EventID == fmt.Sprintf("%064x", 4)) {
				http.Error(w, "contains oversized event", http.StatusRequestEntityTooLarge)
				return
			}
			_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
				AcceptedCount: len(batch.Events),
				Rejected:      []model.IngestRejectedItem{},
				ServerTimeUTC: "2026-12-07T14:30:00Z",
			})
		case 2:
			// Event 0: accepted, Event 1: future_timestamp (retryable!), Event 2: invalid_event (quarantine!)
			var rej []model.IngestRejectedItem
			accepted := 0
			for i, ev := range batch.Events {
				id := ev.EventID
				switch ev.EventID {
				case fmt.Sprintf("%064x", 102):
					rej = append(rej, model.IngestRejectedItem{Index: i, EventID: &id, ErrorCode: "future_timestamp", Message: "clock ahead"})
				case fmt.Sprintf("%064x", 103):
					rej = append(rej, model.IngestRejectedItem{Index: i, EventID: &id, ErrorCode: "invalid_event", Message: "bad schema"})
				default:
					accepted++
				}
			}
			_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
				AcceptedCount: accepted,
				Rejected:      rej,
				ServerTimeUTC: "2026-12-07T14:30:00Z",
			})
		}
	}))
	defer srv.Close()

	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		Upload:        config.UploadConfig{DebounceSeconds: 1, MaxBatchSeconds: 5, StatePollSeconds: 60},
		Groups: []config.GroupBinding{{
			GroupID: "home-ultra", HubURL: srv.URL, UserID: "alice", DeviceID: "mbp", EnrolledAt: "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state-home-ultra.json"),
			AccountFilter:  config.AccountFilter{Enabled: true, FamilyEmails: []string{"alice@gmail.com"}, IgnoreGcpTosAccounts: true},
		}},
	}
	tokens := &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}
	d, err := NewDaemon(cfg, tokens, dataDir,
		WithClient(newTestClient("0.1.0")),
		WithLogger(log.New(io.Discard, "", 0)),
	)
	if err != nil {
		t.Fatal(err)
	}

	// Enqueue 4 events directly into spool.
	evs := []model.UsageEvent{makeSampleUsageEvent(1), makeSampleUsageEvent(2), makeSampleUsageEvent(3), makeSampleUsageEvent(4)}
	if err := d.Spool().Enqueue("home-ultra", evs); err != nil {
		t.Fatal(err)
	}

	// 1. Malformed HTTP 200 `{}` -> RunOnce MUST return error and spool MUST still have all 4 events!
	mode.Store(0)
	if err := d.RunOnce(context.Background()); err == nil {
		t.Fatalf("expected RunOnce to fail on malformed HTTP 200 {}")
	}
	if n, _ := d.Spool().Len("home-ultra"); n != 4 {
		t.Fatalf("expected all 4 events preserved on malformed 200, got %d", n)
	}

	// 2. HTTP 413 split -> 4 splits to 2 + 2; second half splits to 1 (accepted) + 1 (oversized event #4 quarantined)!
	mode.Store(1)
	if err := d.FlushDueGroups(context.Background(), true); err != nil {
		t.Fatalf("413 split flush failed: %v", err)
	}
	if n, _ := d.Spool().Len("home-ultra"); n != 0 {
		t.Fatalf("expected spool drained after 413 split + oversized quarantine, got %d", n)
	}
	qPath, _ := d.Spool().QuarantinePath("home-ultra")
	qRaw, err := os.ReadFile(qPath)
	if err != nil || !strings.Contains(string(qRaw), "payload_too_large") || !strings.Contains(string(qRaw), fmt.Sprintf("%064x", 4)) {
		t.Fatalf("expected oversized event #4 quarantined, err=%v raw=%s", err, string(qRaw))
	}

	// 3. Partial rejections: 101 accepted, 102 future_timestamp (retained in spool!), 103 invalid_event (quarantined & acked!).
	mode.Store(2)
	if err := d.Spool().Enqueue("home-ultra", []model.UsageEvent{
		makeSampleUsageEvent(101),
		makeSampleUsageEvent(102),
		makeSampleUsageEvent(103),
	}); err != nil {
		t.Fatal(err)
	}
	if err := d.FlushDueGroups(context.Background(), true); err != nil {
		t.Fatalf("partial rejection flush failed: %v", err)
	}
	rem, err := d.Spool().Peek("home-ultra", 10, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(rem) != 1 || rem[0].EventID != fmt.Sprintf("%064x", 102) {
		t.Fatalf("expected ONLY future_timestamp event 102 retained in spool, got %+v", rem)
	}
	qRaw, err = os.ReadFile(qPath)
	if err != nil || !strings.Contains(string(qRaw), "invalid_event") || !strings.Contains(string(qRaw), fmt.Sprintf("%064x", 103)) {
		t.Fatalf("expected permanently invalid event 103 quarantined, err=%v raw=%s", err, string(qRaw))
	}
}

func TestDaemon_Persistent401HaltAcrossRestart_AutoClearsOnNewToken_AndPostWriteETagCommit(t *testing.T) {
	var oldTokenCalls atomic.Int32
	var newTokenCalls atomic.Int32
	var stateCalls atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		if auth == "Bearer tok-revoked-v1" {
			oldTokenCalls.Add(1)
			http.Error(w, `{"error":"unauthorized"}`, http.StatusUnauthorized)
			return
		}
		if auth == "Bearer tok-reenrolled-v2" {
			newTokenCalls.Add(1)
			stateCalls.Add(1)
			w.Header().Set("ETag", `W/"v2-etag"`)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(sampleStateJSON("home-ultra", 92.0, "2026-12-07T14:30:00Z")))
			return
		}
		http.Error(w, "unknown", http.StatusUnauthorized)
	}))
	defer srv.Close()

	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	statePath := filepath.Join(dataDir, "state-home-ultra.json")
	_ = os.MkdirAll(dataDir, 0o755)
	_ = os.WriteFile(statePath, []byte(`{"stale":true}`), 0o600)

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		Upload:        config.UploadConfig{DebounceSeconds: 1, MaxBatchSeconds: 5, StatePollSeconds: 30},
		Groups: []config.GroupBinding{{
			GroupID: "home-ultra", HubURL: srv.URL, UserID: "alice", DeviceID: "mbp", EnrolledAt: "2026-12-07T04:00:00Z",
			StateCachePath: statePath,
			AccountFilter:  config.AccountFilter{Enabled: true, FamilyEmails: []string{"alice@gmail.com"}, IgnoreGcpTosAccounts: true},
		}},
	}

	// 1. First daemon hits 401 -> persists state/sync.json AND deletes stale state cache!
	d1, err := NewDaemon(cfg, &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok-revoked-v1"}}, dataDir,
		WithClient(newTestClient("0.1.0")),
		WithLogger(log.New(io.Discard, "", 0)),
	)
	if err != nil {
		t.Fatal(err)
	}
	_ = d1.RunOnce(context.Background())
	if !d1.IsGroupRevoked("home-ultra") || oldTokenCalls.Load() != 1 {
		t.Fatalf("expected 1 call + revoked, got revoked=%v calls=%d", d1.IsGroupRevoked("home-ultra"), oldTokenCalls.Load())
	}
	if _, err := os.Stat(statePath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected stale state cache deleted on 401")
	}

	// 2. Restart daemon with SAME revoked token -> MUST make ZERO network calls!
	d2, err := NewDaemon(cfg, &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok-revoked-v1"}}, dataDir,
		WithClient(newTestClient("0.1.0")),
		WithLogger(log.New(io.Discard, "", 0)),
	)
	if err != nil {
		t.Fatal(err)
	}
	if !d2.IsGroupRevoked("home-ultra") {
		t.Fatalf("expected revoked state loaded from state/sync.json on restart")
	}
	_ = d2.RunOnce(context.Background())
	if oldTokenCalls.Load() != 1 {
		t.Fatalf("restarted daemon made network call for persistently revoked token! calls=%d", oldTokenCalls.Load())
	}

	// 3. Re-enroll with a NEW token -> revocation MUST auto-clear!
	//    Also test post-write ETag commit: point StateCachePath to an existing directory so WriteFileAtomic FAILS!
	unwritableStatePath := filepath.Join(dataDir, "is-a-directory")
	_ = os.MkdirAll(unwritableStatePath, 0o755)
	cfgBadWrite := *cfg
	cfgBadWrite.Groups = append([]config.GroupBinding(nil), cfg.Groups...)
	cfgBadWrite.Groups[0].StateCachePath = unwritableStatePath

	d3, err := NewDaemon(&cfgBadWrite, &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok-reenrolled-v2"}}, dataDir,
		WithClient(newTestClient("0.1.0")),
		WithLogger(log.New(io.Discard, "", 0)),
	)
	if err != nil {
		t.Fatal(err)
	}
	if d3.IsGroupRevoked("home-ultra") {
		t.Fatalf("expected revocation auto-cleared when new token is provided")
	}
	d3.PollStates(context.Background(), true)
	if newTokenCalls.Load() != 1 {
		t.Fatalf("expected state poll call with new token, got %d", newTokenCalls.Load())
	}
	// Because WriteStateAtomic failed on directory path, ETag MUST NOT have been committed!
	if gotETag := d3.GroupETag("home-ultra"); gotETag != "" {
		t.Fatalf("ETag MUST NOT be committed when WriteStateAtomic fails, got %q", gotETag)
	}

	// Now fix StateCachePath to a writable file -> ETag commits after write succeeds!
	d4, err := NewDaemon(cfg, &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok-reenrolled-v2"}}, dataDir,
		WithClient(newTestClient("0.1.0")),
		WithLogger(log.New(io.Discard, "", 0)),
	)
	if err != nil {
		t.Fatal(err)
	}
	d4.PollStates(context.Background(), true)
	if gotETag := d4.GroupETag("home-ultra"); gotETag != `W/"v2-etag"` {
		t.Fatalf("expected ETag committed after successful WriteStateAtomic, got %q", gotETag)
	}
}

func TestDaemon_AgyUsageFallbackProbeSchedulingAndVerification(t *testing.T) {
	var anchorCalls atomic.Int32
	var probeCalls atomic.Int32
	var sawDeadline atomic.Bool
	remainingPctToReturn := 80.0

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/anchor" {
			var batch model.QuotaAnchorBatch
			_ = json.NewDecoder(r.Body).Decode(&batch)
			for _, a := range batch.Anchors {
				if !a.AccountVerified || a.Source != "agy_cli" {
					http.Error(w, "invalid cli anchor", http.StatusBadRequest)
					return
				}
			}
			anchorCalls.Add(1)
			_ = json.NewEncoder(w).Encode(model.AnchorResponse{UpdatedWindows: len(batch.Anchors), ServerTimeUTC: "2026-12-07T14:30:00Z"})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	agyBin := "/usr/local/bin/agy"
	curEmail := "personal@gmail.com"
	curTime := time.Date(2026, 12, 7, 14, 0, 0, 0, time.UTC)

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		QuotaProbe: config.QuotaProbeConfig{
			NormalPollMinutes:         15,
			LowPoolPollMinutes:        5,
			T3CacheMinIntervalSeconds: 120,
			GroupSkipMinutes:          10,
		},
		WatchRoots: []config.WatchRoot{
			{SourceRootID: "agy_cli", ClientApp: "antigravity-cli", Path: filepath.Join(dir, "cli-brain"), Enabled: true, AgyBinaryPath: &agyBin},
		},
		Groups: []config.GroupBinding{{
			GroupID: "home-ultra", HubURL: srv.URL, UserID: "alice", DeviceID: "mbp", EnrolledAt: "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state-home-ultra.json"),
			AccountFilter:  config.AccountFilter{Enabled: true, FamilyEmails: []string{"alice@gmail.com"}, IgnoreGcpTosAccounts: true},
		}},
	}
	tokens := &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}

	d, err := NewDaemon(cfg, tokens, dataDir,
		WithClient(newTestClient("0.1.0")),
		WithLogger(log.New(io.Discard, "", 0)),
		WithNowFunc(func() time.Time { return curTime }),
		WithIdentityResolver(func(clientApp, rootPath, t3InstanceID string) IdentityHint {
			return IdentityHint{AccountEmail: curEmail}
		}),
		WithCommandRunner(func(ctx context.Context, binaryPath string, args ...string) ([]byte, error) {
			if dl, ok := ctx.Deadline(); ok && time.Until(dl) <= 16*time.Second {
				sawDeadline.Store(true)
			}
			probeCalls.Add(1)
			return []byte(fmt.Sprintf(`{"email":"alice@gmail.com","windows":[{"pool_id":"gemini","window_type":"5h","remaining_pct":%.1f,"reset_at":"2026-12-07T18:00:00Z"}]}`, remainingPctToReturn)), nil
		}),
	)
	if err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()

	// 1. Personal account -> MUST NOT run subprocess or submit anchor!
	if err := d.ProbeCLIQuotaAnchors(ctx, false); err != nil {
		t.Fatal(err)
	}
	if probeCalls.Load() != 0 || anchorCalls.Load() != 0 {
		t.Fatalf("expected 0 probe/anchor calls for personal account, got probe=%d anchor=%d", probeCalls.Load(), anchorCalls.Load())
	}

	// 2. Switch to verified family account -> first probe runs with 15s timeout and submits verified anchor!
	curEmail = "alice@gmail.com"
	if err := d.ProbeCLIQuotaAnchors(ctx, false); err != nil {
		t.Fatal(err)
	}
	if probeCalls.Load() != 1 || anchorCalls.Load() != 1 || !sawDeadline.Load() {
		t.Fatalf("expected 1 probe + 1 anchor + 15s timeout, got probe=%d anchor=%d deadline=%v", probeCalls.Load(), anchorCalls.Load(), sawDeadline.Load())
	}

	// 3. 5 minutes later (within group_skip_minutes=10 and normal_poll_minutes=15) -> SKIPPED!
	curTime = curTime.Add(5 * time.Minute)
	if err := d.ProbeCLIQuotaAnchors(ctx, false); err != nil {
		t.Fatal(err)
	}
	if probeCalls.Load() != 1 {
		t.Fatalf("expected skip within group_skip_minutes/normal_poll_minutes, got %d probes", probeCalls.Load())
	}

	// 4. 12 minutes after probe 1 (past group_skip_minutes=10, still < normal_poll_minutes=15 at 80% remaining) -> STILL SKIPPED!
	curTime = curTime.Add(7 * time.Minute) // t + 12m
	if err := d.ProbeCLIQuotaAnchors(ctx, false); err != nil {
		t.Fatal(err)
	}
	if probeCalls.Load() != 1 {
		t.Fatalf("expected skip before normal_poll_minutes=15 when pool is 80%%, got %d probes", probeCalls.Load())
	}

	// 5. 16 minutes after probe 1 -> runs probe 2, which reports LOW POOL (15% <= 20%)!
	remainingPctToReturn = 15.0
	curTime = curTime.Add(4 * time.Minute) // t + 16m
	if err := d.ProbeCLIQuotaAnchors(ctx, false); err != nil {
		t.Fatal(err)
	}
	if probeCalls.Load() != 2 || anchorCalls.Load() != 2 {
		t.Fatalf("expected probe 2 at t+16m, got probe=%d anchor=%d", probeCalls.Load(), anchorCalls.Load())
	}

	// 6. Now lower group_skip_minutes to 3 so we can observe low_pool_poll_minutes=5 directly!
	d.cfg.QuotaProbe.GroupSkipMinutes = 3
	// At +4m (< low_pool_poll_minutes=5) -> skipped!
	curTime = curTime.Add(4 * time.Minute)
	if err := d.ProbeCLIQuotaAnchors(ctx, false); err != nil {
		t.Fatal(err)
	}
	if probeCalls.Load() != 2 {
		t.Fatalf("expected skip at +4m (< low_pool_poll_minutes=5), got %d", probeCalls.Load())
	}
	// At +5m (== low_pool_poll_minutes=5, well under normal_poll_minutes=15!) -> MUST RUN!
	// Drop remaining_pct so the changed snapshot is uploaded immediately (not throttled as a <15m no-op).
	remainingPctToReturn = 12.0
	curTime = curTime.Add(1 * time.Minute)
	if err := d.ProbeCLIQuotaAnchors(ctx, false); err != nil {
		t.Fatal(err)
	}
	if probeCalls.Load() != 3 || anchorCalls.Load() != 3 {
		t.Fatalf("expected low-pool probe 3 at +5m, got probe=%d anchor=%d", probeCalls.Load(), anchorCalls.Load())
	}
}

func makeSampleUsageEvent(idx int) model.UsageEvent {
	return model.UsageEvent{
		SchemaVersion:       model.SchemaVersion,
		EventID:             fmt.Sprintf("%064x", idx),
		OS:                  "macos",
		ClientApp:           "antigravity-app",
		Model:               "gemini-4-carbon-high",
		InputTokens:         1000 + int64(idx),
		CacheReadTokens:     5000,
		CacheCreationTokens: 0,
		OutputTokens:        300,
		EventTS:             "2026-12-07T14:20:00Z",
	}
}

func sampleStateJSON(groupID string, remPct float64, obsAt string) string {
	return fmt.Sprintf(`{
	  "schema_version": "2.1.0",
	  "group_id": %q,
	  "group_name": "Home Ultra",
	  "state_version": 7,
	  "synced_at": %q,
	  "valid_until": "2026-12-07T14:35:00Z",
	  "user_id": "alice",
	  "status": "OK",
	  "advisory_markdown": "All good",
	  "members_online": [],
	  "pools": {
	    "gemini": {
	      "member_7d_exhausted": false,
	      "w5h": {"idle":false,"cap_usd":150,"cap_source":"preset","official_remaining_pct":%.1f,"logged_group_used_pct":4.5,"unexplained_pct":0,"tail_borrow_open":false,"shared_borrow_usd":0,"reset_at":null,"observed_at":%q,"user_api_usd":1,"user_quota_usd":3,"user_pool_pct":2,"user_fair_share_pct":33.33,"user_share_progress_pct":6,"user_remaining_quota_usd":47,"remaining_reason":"normal","status":"OK"},
	      "w7d": {"idle":false,"cap_usd":600,"cap_source":"preset","official_remaining_pct":98,"logged_group_used_pct":2,"unexplained_pct":0,"tail_borrow_open":false,"shared_borrow_usd":0,"reset_at":null,"observed_at":%q,"user_api_usd":1,"user_quota_usd":3,"user_pool_pct":0.5,"user_fair_share_pct":33.33,"user_share_progress_pct":1.5,"user_remaining_quota_usd":197,"remaining_reason":"normal","status":"OK"}
	    },
	    "3p": {
	      "member_7d_exhausted": false,
	      "w5h": {"idle":true,"cap_usd":12.5,"cap_source":"preset","official_remaining_pct":100,"logged_group_used_pct":0,"unexplained_pct":0,"tail_borrow_open":false,"shared_borrow_usd":0,"reset_at":null,"observed_at":%q,"user_api_usd":0,"user_quota_usd":0,"user_pool_pct":0,"user_fair_share_pct":33.33,"user_share_progress_pct":0,"user_remaining_quota_usd":4.17,"remaining_reason":"normal","status":"OK"},
	      "w7d": {"idle":true,"cap_usd":25,"cap_source":"preset","official_remaining_pct":100,"logged_group_used_pct":0,"unexplained_pct":0,"tail_borrow_open":false,"shared_borrow_usd":0,"reset_at":null,"observed_at":%q,"user_api_usd":0,"user_quota_usd":0,"user_pool_pct":0,"user_fair_share_pct":33.33,"user_share_progress_pct":0,"user_remaining_quota_usd":8.33,"remaining_reason":"normal","status":"OK"}
	    }
	  }
	}`, groupID, obsAt, remPct, obsAt, obsAt, obsAt, obsAt)
}

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func writeTranscript(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func appendTranscript(t *testing.T, path, content string) {
	t.Helper()
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err := f.WriteString(content); err != nil {
		t.Fatal(err)
	}
}

func TestDaemon_TurnAccountMarkers_MixedConversationsScanLogsAndBackfill(t *testing.T) {
	dir := t.TempDir()
	brainApp := filepath.Join(dir, "brain-app")
	dataDir := filepath.Join(dir, "data")
	appStoragePath := filepath.Join(dir, "app_storage.json")

	// Currently logged-in account is personal (to prove markers work even when instantaneous account != family!).
	if err := os.WriteFile(appStoragePath, []byte(`{"agy.onboarding.lastLoginUsername":"personal@gmail.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		WatchRoots: []config.WatchRoot{
			{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brainApp, Enabled: true},
		},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         "https://hub.example.com",
			UserID:         "alice",
			DeviceID:       "alice-mbp",
			EnrolledAt:     "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state-home-ultra.json"),
			AccountFilter: config.AccountFilter{
				Enabled:              true,
				FamilyEmails:         []string{"alice@gmail.com"},
				IgnoreGcpTosAccounts: true,
				AppStoragePath:       &appStoragePath,
			},
		}},
	}
	tokens := &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}

	d, err := NewDaemon(cfg, tokens, dataDir, WithLogger(log.New(io.Discard, "", 0)))
	if err != nil {
		t.Fatal(err)
	}
	// Baseline root.
	d.ScanLogs()

	turnStore, err := spool.NewTurnAccountStore(dataDir)
	if err != nil {
		t.Fatal(err)
	}

	// Conversation 1: family -> personal -> family (all written during an offline gap before ScanLogs runs).
	conv1 := filepath.Join(brainApp, "conv-fpf", ".system_generated", "logs", "transcript.jsonl")
	line1 := `{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":101,"output_tokens":10,"event_ts":"2026-12-08T01:00:00Z"}` + "\n"
	line2 := `{"step_index":2,"source":"MODEL","status":"DONE","model":"gemini-4-carbon","input_tokens":202,"output_tokens":20,"event_ts":"2026-12-08T01:05:00Z"}` + "\n"
	line3 := `{"step_index":3,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":303,"output_tokens":30,"event_ts":"2026-12-08T01:10:00Z"}` + "\n"

	_, _ = turnStore.RecordIfChanged(spool.TurnAccountMarker{Path: conv1, Offset: 0, Step: 1, Account: "alice@gmail.com", TS: "2026-12-08T01:00:00Z"})
	_, _ = turnStore.RecordIfChanged(spool.TurnAccountMarker{Path: conv1, Offset: int64(len(line1)), Step: 2, Account: "personal@gmail.com", TS: "2026-12-08T01:05:00Z"})
	_, _ = turnStore.RecordIfChanged(spool.TurnAccountMarker{Path: conv1, Offset: int64(len(line1) + len(line2)), Step: 3, Account: "alice@gmail.com", TS: "2026-12-08T01:10:00Z"})
	writeTranscript(t, conv1, line1+line2+line3)

	// Conversation 2: personal -> family -> personal (also while instantaneous account is personal!).
	conv2 := filepath.Join(brainApp, "conv-pfp", ".system_generated", "logs", "transcript.jsonl")
	p1 := `{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-carbon","input_tokens":404,"output_tokens":40,"event_ts":"2026-12-08T02:00:00Z"}` + "\n"
	p2 := `{"step_index":2,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":505,"output_tokens":50,"event_ts":"2026-12-08T02:05:00Z"}` + "\n"
	p3 := `{"step_index":3,"source":"MODEL","status":"DONE","model":"gemini-4-carbon","input_tokens":606,"output_tokens":60,"event_ts":"2026-12-08T02:10:00Z"}` + "\n"

	_, _ = turnStore.RecordIfChanged(spool.TurnAccountMarker{Path: conv2, Offset: 0, Step: 1, Account: "personal@gmail.com", TS: "2026-12-08T02:00:00Z"})
	_, _ = turnStore.RecordIfChanged(spool.TurnAccountMarker{Path: conv2, Offset: int64(len(p1)), Step: 2, Account: "alice@gmail.com", TS: "2026-12-08T02:05:00Z"})
	_, _ = turnStore.RecordIfChanged(spool.TurnAccountMarker{Path: conv2, Offset: int64(len(p1) + len(p2)), Step: 3, Account: "personal@gmail.com", TS: "2026-12-08T02:10:00Z"})
	writeTranscript(t, conv2, p1+p2+p3)

	// ScanLogs MUST attribute ONLY the 3 family turns (101, 303, 505) and drop all 3 personal turns (202, 404, 606)!
	if n := d.ScanLogs(); n != 3 {
		t.Fatalf("expected 3 family events from mixed conversations in ScanLogs, got %d", n)
	}
	spooled, err := d.Spool().Peek("home-ultra", 10, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(spooled) != 3 {
		t.Fatalf("expected 3 spooled events, got %d", len(spooled))
	}
	gotTokens := map[int64]bool{}
	for _, ev := range spooled {
		gotTokens[ev.InputTokens] = true
	}
	for _, want := range []int64{101, 303, 505} {
		if !gotTokens[want] {
			t.Fatalf("missing expected family turn input_tokens=%d in spool: %+v", want, spooled)
		}
	}
	for _, forbid := range []int64{202, 404, 606} {
		if gotTokens[forbid] {
			t.Fatalf("personal turn input_tokens=%d leaked into spool!", forbid)
		}
	}
	// Static state/scan.json owner MUST NOT be recorded for marker-tracked conversations.
	if _, hasOwner := d.ConversationOwner("agy_app", "conv-fpf"); hasOwner {
		t.Fatalf("expected no static conversation owner recorded for marker-tracked conversation")
	}

	// Backfill (1) while currently logged-in account is PERSONAL -> MUST still recover the exact 3 family turns!
	since := time.Date(2026, 12, 8, 0, 0, 0, 0, time.UTC)
	bfPersonal, err := d.Backfill(context.Background(), BackfillOptions{
		Since:     since,
		DryRun:    true,
		OwnedOnly: true,
	})
	if err != nil {
		t.Fatalf("Backfill under personal login failed: %v", err)
	}
	if g := bfPersonal.Groups["home-ultra"]; g == nil || g.MatchedEvents != 3 || g.Sources[0].OwnedEvents != 3 {
		t.Fatalf("expected 3 owned family events in Backfill under personal login, got %+v", g)
	}

	// Backfill (2) while currently logged-in account is FAMILY -> MUST STILL exclude all 3 personal turns!
	if err := os.WriteFile(appStoragePath, []byte(`{"agy.onboarding.lastLoginUsername":"alice@gmail.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	bfFamily, err := d.Backfill(context.Background(), BackfillOptions{
		Since:  since,
		DryRun: true,
	})
	if err != nil {
		t.Fatalf("Backfill under family login failed: %v", err)
	}
	if g := bfFamily.Groups["home-ultra"]; g == nil || g.MatchedEvents != 3 {
		t.Fatalf("expected strictly 3 family events (zero personal leak) in Backfill under family login, got %+v", g)
	}
}

func TestDaemon_TransientMalformedAppStorage_DoesNotAdvanceCheckpointAndRecovers(t *testing.T) {
	dir := t.TempDir()
	brainApp := filepath.Join(dir, "brain-app")
	dataDir := filepath.Join(dir, "data")
	appStoragePath := filepath.Join(dir, "app_storage.json")

	if err := os.WriteFile(appStoragePath, []byte(`{"agy.onboarding.lastLoginUsername":"alice@gmail.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		WatchRoots: []config.WatchRoot{
			{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brainApp, Enabled: true},
		},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         "https://hub.example.com",
			UserID:         "alice",
			DeviceID:       "alice-mbp",
			EnrolledAt:     "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state-home-ultra.json"),
			AccountFilter: config.AccountFilter{
				Enabled:              true,
				FamilyEmails:         []string{"alice@gmail.com"},
				IgnoreGcpTosAccounts: true,
				AppStoragePath:       &appStoragePath,
			},
		}},
	}
	tokens := &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}

	d, err := NewDaemon(cfg, tokens, dataDir, WithLogger(log.New(io.Discard, "", 0)))
	if err != nil {
		t.Fatal(err)
	}

	txFile := filepath.Join(brainApp, "conv-1", ".system_generated", "logs", "transcript.jsonl")
	line1 := `{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":111,"output_tokens":11,"event_ts":"2026-12-08T03:00:00Z"}` + "\n"
	writeTranscript(t, txFile, line1)
	d.ScanLogs() // baseline at line1

	// Write new event while app_storage.json is transiently truncated/corrupt!
	line2 := `{"step_index":2,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":222,"output_tokens":22,"event_ts":"2026-12-08T03:05:00Z"}` + "\n"
	appendTranscript(t, txFile, line2)
	if err := os.WriteFile(appStoragePath, []byte(`{"agy.onboarding.lastLoginUsername":`), 0o600); err != nil {
		t.Fatal(err)
	}

	if n := d.ScanLogs(); n != 0 {
		t.Fatalf("expected 0 events during transient malformed app_storage.json, got %d", n)
	}
	cp, ok := d.scan.GetCheckpoint(txFile)
	if !ok || cp.Offset != int64(len(line1)) {
		t.Fatalf("expected checkpoint NOT to advance past line1 (%d), got ok=%v cp=%+v", len(line1), ok, cp)
	}

	// Restore valid app_storage.json -> next ScanLogs MUST pick up line2!
	if err := os.WriteFile(appStoragePath, []byte(`{"agy.onboarding.lastLoginUsername":"alice@gmail.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if n := d.ScanLogs(); n != 1 {
		t.Fatalf("expected 1 recovered event after valid app_storage.json restored, got %d", n)
	}
	spooled, err := d.Spool().Peek("home-ultra", 10, 0)
	if err != nil || len(spooled) != 1 || spooled[0].InputTokens != 222 {
		t.Fatalf("expected recovered event input_tokens=222, got %+v err=%v", spooled, err)
	}
}

func TestDaemon_TrustedClientsCLIRouting_ScanLogsAndBackfill(t *testing.T) {
	dir := t.TempDir()
	cliRoot := filepath.Join(dir, ".gemini", "antigravity-cli")
	brainCLI := filepath.Join(cliRoot, "brain")
	logDir := filepath.Join(cliRoot, "log")
	dataDir := filepath.Join(dir, "data")
	tokPath := filepath.Join(cliRoot, "antigravity-oauth-token")

	if err := os.MkdirAll(logDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// Put a misleading cli-*.log on disk to prove cli-*.log is never read.
	if err := os.WriteFile(filepath.Join(logDir, "cli-20261208-010000.log"), []byte(
		"I1208 01:00:00.100000 1234 auth.go:10] applyAuthResult: email=personal@gmail.com, authMethod=consumer\n",
	), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		WatchRoots: []config.WatchRoot{
			{SourceRootID: "agy_cli", ClientApp: "antigravity-cli", Path: brainCLI, Enabled: true},
		},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         "https://hub.example.com",
			UserID:         "alice",
			DeviceID:       "alice-mbp",
			EnrolledAt:     "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state-home-ultra.json"),
			AccountFilter: config.AccountFilter{
				Enabled:              true,
				FamilyEmails:         []string{"alice@gmail.com"},
				TrustedClients:       []string{"antigravity-cli"},
				IgnoreGcpTosAccounts: true,
				CLIOAuthTokenPaths:   []string{tokPath},
			},
		}},
	}
	tokens := &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}

	d, err := NewDaemon(cfg, tokens, dataDir, WithLogger(log.New(io.Discard, "", 0)))
	if err != nil {
		t.Fatal(err)
	}
	d.ScanLogs() // baseline root

	cliTx := filepath.Join(brainCLI, "conv-cli-trusted", ".system_generated", "logs", "transcript.jsonl")
	writeTranscript(t, cliTx, "")
	d.ScanLogs() // baseline file

	// 1. No token file + trusted_clients=["antigravity-cli"] -> ScanLogs and Backfill both route verified!
	appendTranscript(t, cliTx,
		`{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":100,"output_tokens":10,"event_ts":"2026-12-08T01:01:00Z"}`+"\n")
	if n := d.ScanLogs(); n != 1 {
		t.Fatalf("expected 1 event via trusted_clients CLI routing in ScanLogs, got %d", n)
	}

	bfTrusted, err := d.Backfill(context.Background(), BackfillOptions{
		Since:  time.Date(2026, 12, 8, 0, 0, 0, 0, time.UTC),
		DryRun: true,
	})
	if err != nil {
		t.Fatalf("Backfill with trusted_clients failed: %v", err)
	}
	if g := bfTrusted.Groups["home-ultra"]; g == nil || g.MatchedEvents != 1 {
		t.Fatalf("expected 1 matched CLI event in Backfill via trusted_clients, got %+v", g)
	}

	// 2. Write a personal email OAuth token -> explicit email overrides trusted_clients and drops!
	if err := os.WriteFile(tokPath, []byte(`{"id_token_email":"personal@gmail.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	appendTranscript(t, cliTx,
		`{"step_index":2,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":200,"output_tokens":20,"event_ts":"2026-12-08T01:02:00Z"}`+"\n")
	if n := d.ScanLogs(); n != 0 {
		t.Fatalf("expected 0 events when explicit personal OAuth token overrides trusted_clients, got %d", n)
	}

	bfPersonal, err := d.Backfill(context.Background(), BackfillOptions{
		Since:  time.Date(2026, 12, 8, 0, 0, 0, 0, time.UTC),
		DryRun: true,
	})
	if err != nil {
		t.Fatalf("Backfill with personal CLI token failed: %v", err)
	}
	if len(bfPersonal.SkippedSources) != 1 || bfPersonal.SkippedSources[0].Reason != "account_unmatched" {
		t.Fatalf("expected agy_cli skipped with account_unmatched, got %+v", bfPersonal.SkippedSources)
	}
}

func TestDaemon_BackfillSkipReasons_CLITokenMissingAndT3TokenMissing(t *testing.T) {
	dir := t.TempDir()
	brainCLI := filepath.Join(dir, "brain-cli")
	brainApp := filepath.Join(dir, "brain-app")
	userdata := filepath.Join(dir, "userdata")
	caches := filepath.Join(dir, "caches")
	dataDir := filepath.Join(dir, "data")
	appStoragePath := filepath.Join(dir, "app_storage.json")

	if err := os.MkdirAll(userdata, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(userdata, "settings.json"), []byte(`{
	  "providerInstances": {
	    "t3-no-token": { "driver": "antigravity", "enabled": true }
	  }
	}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(appStoragePath, []byte(`{"agy.onboarding.lastLoginUsername":"corp@example.com","agy.onboarding.lastLoginIsGcpTos":true}`), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		T3AutoDiscovery: config.T3AutoDiscoveryConfig{
			Enabled:                     true,
			UserdataDir:                 userdata,
			CachesDir:                   caches,
			SkipProxyAndAPIKeyInstances: true,
		},
		WatchRoots: []config.WatchRoot{
			{SourceRootID: "agy_cli", ClientApp: "antigravity-cli", Path: brainCLI, Enabled: true},
			{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brainApp, Enabled: true},
		},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         "https://hub.example.com",
			UserID:         "alice",
			DeviceID:       "alice-mbp",
			EnrolledAt:     "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state-home-ultra.json"),
			AccountFilter: config.AccountFilter{
				Enabled:              true,
				FamilyEmails:         []string{"alice@gmail.com"},
				IgnoreGcpTosAccounts: true,
				AppStoragePath:       &appStoragePath,
				CLIOAuthTokenPaths:   []string{filepath.Join(dir, "missing-oauth-token")},
			},
		}},
	}
	tokens := &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}

	d, err := NewDaemon(cfg, tokens, dataDir, WithLogger(log.New(io.Discard, "", 0)))
	if err != nil {
		t.Fatal(err)
	}

	res, err := d.Backfill(context.Background(), BackfillOptions{
		Since:  time.Date(2026, 12, 8, 0, 0, 0, 0, time.UTC),
		DryRun: true,
	})
	if err != nil {
		t.Fatalf("Backfill failed: %v", err)
	}

	reasons := make(map[string]string, len(res.SkippedSources))
	for _, s := range res.SkippedSources {
		reasons[s.RootID] = s.Reason
	}
	if reasons["agy_cli"] != "cli_token_missing" {
		t.Fatalf("expected agy_cli reason cli_token_missing, got %q (all=%+v)", reasons["agy_cli"], res.SkippedSources)
	}
	if reasons["t3:t3-no-token"] != "t3_token_missing" {
		t.Fatalf("expected t3:t3-no-token reason t3_token_missing, got %q (all=%+v)", reasons["t3:t3-no-token"], res.SkippedSources)
	}
	if reasons["agy_app"] != "gcp_tos_ignored" {
		t.Fatalf("expected agy_app reason gcp_tos_ignored, got %q (all=%+v)", reasons["agy_app"], res.SkippedSources)
	}
}

func TestDaemon_CLITokenEnvForAgy_AndHasCLIOAuthTokenFile(t *testing.T) {
	baseEnv := []string{
		"PATH=/usr/bin",
		"AGY_CLI_FORCE_FILE_TOKEN_STORAGE=0",
		"AGY_ACP_FORCE_FILE_TOKEN_STORAGE=1",
		"AGY_ACP_FORCE_FILE_STORAGE=1",
		"HOME=/Users/alice",
	}

	// 1. forceFileStorage=false strips all token-storage override vars.
	stripped := cliTokenEnvForAgy(baseEnv, false)
	for _, kv := range stripped {
		if strings.HasPrefix(kv, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=") ||
			strings.HasPrefix(kv, "AGY_ACP_FORCE_FILE_TOKEN_STORAGE=") ||
			strings.HasPrefix(kv, "AGY_ACP_FORCE_FILE_STORAGE=") {
			t.Fatalf("expected token storage env vars stripped when forceFileStorage=false, got %v", stripped)
		}
	}
	if len(stripped) != 2 || stripped[0] != "PATH=/usr/bin" || stripped[1] != "HOME=/Users/alice" {
		t.Fatalf("unexpected stripped env: %v", stripped)
	}

	// 2. forceFileStorage=true strips conflicting vars and ensures AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1.
	forced := cliTokenEnvForAgy(baseEnv, true)
	foundForce := false
	for _, kv := range forced {
		if strings.HasPrefix(kv, "AGY_ACP_FORCE_FILE_TOKEN_STORAGE=") || strings.HasPrefix(kv, "AGY_ACP_FORCE_FILE_STORAGE=") {
			t.Fatalf("expected ACP token storage vars stripped, got %v", forced)
		}
		if kv == "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1" {
			foundForce = true
		} else if strings.HasPrefix(kv, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=") {
			t.Fatalf("unexpected AGY_CLI_FORCE_FILE_TOKEN_STORAGE value: %q", kv)
		}
	}
	if !foundForce {
		t.Fatalf("expected AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 in forced env: %v", forced)
	}

	// 3. hasCLIOAuthTokenFile checks for non-empty regular files.
	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	tokPath := filepath.Join(dir, "antigravity-oauth-token")
	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         "https://hub.example.com",
			UserID:         "alice",
			DeviceID:       "mbp",
			EnrolledAt:     "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state-home-ultra.json"),
			AccountFilter: config.AccountFilter{
				Enabled:            true,
				FamilyEmails:       []string{"alice@gmail.com"},
				CLIOAuthTokenPaths: []string{tokPath},
			},
		}},
	}
	d, err := NewDaemon(cfg, &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}, dataDir, WithLogger(log.New(io.Discard, "", 0)))
	if err != nil {
		t.Fatal(err)
	}
	if d.hasCLIOAuthTokenFile() {
		t.Fatalf("expected hasCLIOAuthTokenFile() == false when token file does not exist")
	}

	// 0-byte token file -> false.
	if err := os.WriteFile(tokPath, []byte{}, 0o600); err != nil {
		t.Fatal(err)
	}
	if d.hasCLIOAuthTokenFile() {
		t.Fatalf("expected hasCLIOAuthTokenFile() == false for 0-byte file")
	}

	// Non-empty regular token file -> true.
	if err := os.WriteFile(tokPath, []byte(`{"id_token_email":"alice@gmail.com"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if !d.hasCLIOAuthTokenFile() {
		t.Fatalf("expected hasCLIOAuthTokenFile() == true for non-empty regular token file")
	}
}

func TestDaemon_ScanLogsSpoolBackpressurePreservesCursorUntilDrained(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/ingest":
			var batch model.IngestBatch
			_ = json.NewDecoder(r.Body).Decode(&batch)
			_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
				AcceptedCount: len(batch.Events),
				ServerTimeUTC: "2026-12-08T10:00:00Z",
			})
		case "/v1/state":
			w.WriteHeader(http.StatusNotModified)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	dir := t.TempDir()
	brainApp := filepath.Join(dir, "brain-app")
	dataDir := filepath.Join(dir, "data")
	convDir := filepath.Join(brainApp, "conv-bp", ".system_generated", "logs")
	if err := os.MkdirAll(convDir, 0o755); err != nil {
		t.Fatal(err)
	}
	logFile := filepath.Join(convDir, "transcript.jsonl")
	if err := os.WriteFile(logFile, []byte(""), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		Upload:        config.UploadConfig{DebounceSeconds: 1, MaxBatchSeconds: 1, StatePollSeconds: 60},
		WatchRoots:    []config.WatchRoot{{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brainApp, Enabled: true}},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         srv.URL,
			UserID:         "alice",
			DeviceID:       "mbp",
			EnrolledAt:     "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state", "quota-home-ultra.json"),
			AccountFilter:  config.AccountFilter{Enabled: true, FamilyEmails: []string{"alice@gmail.com"}, IgnoreGcpTosAccounts: true},
		}},
	}
	client := &Client{
		HTTPClient:            srv.Client(),
		AgentVersion:          "0.1.0",
		AllowInsecureLoopback: true,
		RetryDelays:           []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond},
	}
	d, err := NewDaemon(cfg, &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}, dataDir,
		WithClient(client),
		WithLogger(log.New(io.Discard, "", 0)),
		WithIdentityResolver(func(clientApp, rootPath, t3InstanceID string) IdentityHint {
			return IdentityHint{AccountEmail: "alice@gmail.com"}
		}),
	)
	if err != nil {
		t.Fatal(err)
	}

	// First scan initializes root.
	d.ScanLogs()
	cpBefore, hasCP := d.scan.GetCheckpoint(logFile)
	if !hasCP || cpBefore.Offset != 0 {
		t.Fatalf("expected initial checkpoint at 0, got %+v", cpBefore)
	}

	// Pre-fill spool to 10k cap.
	fullBatch := make([]model.UsageEvent, spool.MaxSpoolEventsPerGroup)
	for i := 0; i < spool.MaxSpoolEventsPerGroup; i++ {
		fullBatch[i] = model.UsageEvent{
			SchemaVersion: model.SchemaVersion,
			EventID:       fmt.Sprintf("%064x", i+1),
			OS:            "macos",
			ClientApp:     "antigravity-app",
			Model:         "gemini-4-neon",
			InputTokens:   10,
			OutputTokens:  1,
			EventTS:       "2026-12-08T09:00:00Z",
		}
	}
	if err := d.spool.Enqueue("home-ultra", fullBatch); err != nil {
		t.Fatal(err)
	}

	// Append a new event to transcript -> ScanLogs hits ErrSpoolFull backpressure and MUST NOT advance checkpoint!
	appendTranscript(t, logFile, `{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-carbon","input_tokens":777,"output_tokens":77,"event_ts":"2026-12-08T09:30:00Z"}`+"\n")
	if enq := d.ScanLogs(); enq != 0 {
		t.Fatalf("expected 0 enqueued under ErrSpoolFull backpressure, got %d", enq)
	}
	cpBlocked, _ := d.scan.GetCheckpoint(logFile)
	if cpBlocked.Offset != 0 {
		t.Fatalf("checkpoint MUST NOT advance when spool is full, got offset=%d", cpBlocked.Offset)
	}

	// Drain spool via FlushDueGroups -> next ScanLogs picks up the waiting event cleanly!
	if err := d.FlushDueGroups(context.Background(), true); err != nil {
		t.Fatalf("FlushDueGroups failed: %v", err)
	}
	if enq := d.ScanLogs(); enq != 1 {
		t.Fatalf("expected 1 enqueued after spool drained, got %d", enq)
	}
	spooled, err := d.spool.Peek("home-ultra", 10, 0)
	if err != nil || len(spooled) != 1 || spooled[0].InputTokens != 777 {
		t.Fatalf("expected backpressured event (777) recovered after drain, got %+v err=%v", spooled, err)
	}
}

func TestDaemon_BackfillMidBatch401PersistsBackfillIDBeforeError(t *testing.T) {
	var batchNum atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/ingest":
			n := batchNum.Add(1)
			if n == 1 {
				var batch model.IngestBatch
				_ = json.NewDecoder(r.Body).Decode(&batch)
				_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
					AcceptedCount: len(batch.Events),
					BackfillID:    batch.BackfillID,
					ServerTimeUTC: "2026-12-08T10:00:00Z",
				})
				return
			}
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"revoked"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	dir := t.TempDir()
	brainApp := filepath.Join(dir, "brain-app")
	dataDir := filepath.Join(dir, "data")
	convDir := filepath.Join(brainApp, "conv-bf", ".system_generated", "logs")
	if err := os.MkdirAll(convDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// Write 205 events (> MaxIngestBatchEvents=100) so backfill splits into 3 batches.
	var sb strings.Builder
	for i := 1; i <= 205; i++ {
		sb.WriteString(fmt.Sprintf(`{"step_index":%d,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":100,"output_tokens":10,"event_ts":"2026-12-08T05:00:00Z"}`+"\n", i))
	}
	if err := os.WriteFile(filepath.Join(convDir, "transcript.jsonl"), []byte(sb.String()), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		WatchRoots:    []config.WatchRoot{{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brainApp, Enabled: true}},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         srv.URL,
			UserID:         "alice",
			DeviceID:       "mbp",
			EnrolledAt:     "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state", "quota-home-ultra.json"),
			AccountFilter:  config.AccountFilter{Enabled: true, FamilyEmails: []string{"alice@gmail.com"}, IgnoreGcpTosAccounts: true},
		}},
	}
	client := &Client{
		HTTPClient:            srv.Client(),
		AgentVersion:          "0.1.0",
		AllowInsecureLoopback: true,
		RetryDelays:           []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond},
	}
	d, err := NewDaemon(cfg, &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}, dataDir,
		WithClient(client),
		WithBackfillOnly(),
		WithLogger(log.New(io.Discard, "", 0)),
		WithIdentityResolver(func(clientApp, rootPath, t3InstanceID string) IdentityHint {
			return IdentityHint{AccountEmail: "alice@gmail.com"}
		}),
	)
	if err != nil {
		t.Fatal(err)
	}

	res, err := d.Backfill(context.Background(), BackfillOptions{
		Since: time.Date(2026, 12, 8, 0, 0, 0, 0, time.UTC),
	})
	if err == nil || !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expected ErrUnauthorized on mid-batch 401, got err=%v", err)
	}
	if g := res.Groups["home-ultra"]; g == nil || !g.Revoked || !validBackfillIDRe.MatchString(g.BackfillID) {
		t.Fatalf("expected revoked group with persisted backfill_id, got %+v", g)
	}
	hist := d.ListBackfills("home-ultra")
	if len(hist) != 1 || hist[0].AcceptedCount != 100 || hist[0].BackfillID != res.Groups["home-ultra"].BackfillID {
		t.Fatalf("expected partial backfill_id persisted in state/backfills.json for --rollback, got %+v", hist)
	}
}

func TestDaemon_ResolveTurnOwner_UsesMarkerClientType(t *testing.T) {
	dir := t.TempDir()
	brainShared := filepath.Join(dir, "brain-shared")
	dataDir := filepath.Join(dir, "data")
	txPath := filepath.Join(brainShared, "conv-ide", ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(txPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(txPath, []byte(`{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":123,"output_tokens":12,"event_ts":"2026-12-08T08:00:00Z"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	turnStore, err := spool.NewTurnAccountStore(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	if wrote, err := turnStore.RecordIfChanged(spool.TurnAccountMarker{
		Path:    txPath,
		Offset:  0,
		Step:    1,
		Account: "alice@gmail.com",
		Client:  "agy-ide",
		TS:      "2026-12-08T08:00:00Z",
	}); err != nil || !wrote {
		t.Fatalf("record marker failed: wrote=%v err=%v", wrote, err)
	}

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		WatchRoots:    []config.WatchRoot{{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brainShared, Enabled: true}},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         "https://hub.example.com",
			UserID:         "alice",
			DeviceID:       "mbp",
			EnrolledAt:     "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state", "quota-home-ultra.json"),
			AccountFilter:  config.AccountFilter{Enabled: true, FamilyEmails: []string{"alice@gmail.com"}, IgnoreGcpTosAccounts: true},
		}},
	}
	d, err := NewDaemon(cfg, &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}, dataDir,
		WithLogger(log.New(io.Discard, "", 0)),
		WithIdentityResolver(func(clientApp, rootPath, t3InstanceID string) IdentityHint {
			return IdentityHint{}
		}),
	)
	if err != nil {
		t.Fatal(err)
	}
	d.scan.MarkRootInitialized("agy_app|"+filepath.Clean(brainShared), time.Now().UTC())
	_ = d.scan.Save()

	if enq := d.ScanLogs(); enq != 1 {
		t.Fatalf("expected 1 enqueued event via marker, got %d", enq)
	}
	spooled, err := d.spool.Peek("home-ultra", 10, 0)
	if err != nil || len(spooled) != 1 || spooled[0].ClientApp != "antigravity-ide" {
		t.Fatalf("expected marker client agy-ide mapped to ClientApp=antigravity-ide, got %+v err=%v", spooled, err)
	}
}

func TestDaemon_SpoolBackpressure_Over10kTranscriptMakesForwardProgress(t *testing.T) {
	var uploadedMu sync.Mutex
	var uploadedIDs []string
	var sentWatermarks []string

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/ingest":
			var batch model.IngestBatch
			if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			uploadedMu.Lock()
			for _, ev := range batch.Events {
				uploadedIDs = append(uploadedIDs, ev.EventID)
			}
			sentWatermarks = append(sentWatermarks, batch.LogsFlushedUntil)
			uploadedMu.Unlock()
			_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
				AcceptedCount: len(batch.Events),
				ServerTimeUTC: "2026-12-08T12:00:00Z",
			})
		case "/v1/state":
			_ = json.NewEncoder(w).Encode(map[string]any{"group_id": "home-ultra", "state_version": 1})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	dir := t.TempDir()
	brainDir := filepath.Join(dir, "brain")
	dataDir := filepath.Join(dir, "data")
	txPath := filepath.Join(brainDir, "conv-10k", ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(txPath), 0o755); err != nil {
		t.Fatal(err)
	}

	const totalEvents = spool.MaxSpoolEventsPerGroup + 250
	var sb strings.Builder
	for i := 1; i <= totalEvents; i++ {
		sb.WriteString(fmt.Sprintf(`{"step_index":%d,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon","input_tokens":10,"output_tokens":5,"event_ts":"2026-12-08T10:00:00Z"}`+"\n", i))
	}
	if err := os.WriteFile(txPath, []byte(sb.String()), 0o600); err != nil {
		t.Fatal(err)
	}

	t0 := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	now := t0
	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		Upload:        config.UploadConfig{DebounceSeconds: 1, MaxBatchSeconds: 5, StatePollSeconds: 60},
		WatchRoots:    []config.WatchRoot{{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brainDir, Enabled: true}},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         srv.URL,
			UserID:         "alice",
			DeviceID:       "mbp",
			EnrolledAt:     "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state", "quota-home-ultra.json"),
			AccountFilter:  config.AccountFilter{Enabled: true, FamilyEmails: []string{"alice@gmail.com"}, IgnoreGcpTosAccounts: true},
		}},
	}
	client := &Client{
		HTTPClient:            srv.Client(),
		AgentVersion:          "0.1.0",
		AllowInsecureLoopback: true,
		RetryDelays:           []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond},
	}
	d, err := NewDaemon(cfg, &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}, dataDir,
		WithClient(client),
		WithLogger(log.New(io.Discard, "", 0)),
		WithNowFunc(func() time.Time { return now }),
		WithIdentityResolver(func(clientApp, rootPath, t3InstanceID string) IdentityHint {
			return IdentityHint{AccountEmail: "alice@gmail.com"}
		}),
	)
	if err != nil {
		t.Fatal(err)
	}
	d.scan.MarkRootInitialized("agy_app|"+filepath.Clean(brainDir), now)
	_ = d.scan.Save()

	// Cycle 1: Scans >10k transcript against empty spool -> enqueues 10,000, advances cursor partway.
	enq1 := d.ScanLogs()
	if enq1 != spool.MaxSpoolEventsPerGroup {
		t.Fatalf("cycle 1 expected %d enqueued events, got %d", spool.MaxSpoolEventsPerGroup, enq1)
	}
	cp1, ok := d.scan.GetCheckpoint(txPath)
	if !ok || cp1.Offset <= 0 || cp1.Offset >= int64(sb.Len()) {
		t.Fatalf("expected partial checkpoint offset in (0, %d), got %+v (ok=%v)", sb.Len(), cp1, ok)
	}
	if err := d.FlushDueGroups(context.Background(), true); err != nil {
		t.Fatalf("cycle 1 FlushDueGroups failed: %v", err)
	}
	enrolledAt := time.Date(2026, 12, 7, 4, 0, 0, 0, time.UTC)
	if wm := d.LastConfirmedFlushedUntil("home-ultra"); !wm.Equal(enrolledAt) {
		t.Fatalf("logs_flushed_until MUST NOT advance while 250 transcript events remain blocked, got %v (want %v)", wm, enrolledAt)
	}

	// Cycle 2: Resumes from cp1.Offset (no rewind!), enqueues remaining 250, drains, and advances watermark.
	now = now.Add(10 * time.Second)
	enq2 := d.ScanLogs()
	if enq2 != 250 {
		t.Fatalf("cycle 2 expected 250 remaining events enqueued, got %d", enq2)
	}
	cp2, ok := d.scan.GetCheckpoint(txPath)
	if !ok || cp2.Offset != int64(sb.Len()) {
		t.Fatalf("expected EOF checkpoint offset %d after cycle 2, got %+v", sb.Len(), cp2)
	}
	if err := d.FlushDueGroups(context.Background(), true); err != nil {
		t.Fatalf("cycle 2 FlushDueGroups failed: %v", err)
	}
	if wm := d.LastConfirmedFlushedUntil("home-ultra"); !wm.Equal(now) {
		t.Fatalf("expected logs_flushed_until to advance to %v after full drain, got %v", now, wm)
	}

	uploadedMu.Lock()
	defer uploadedMu.Unlock()
	if len(uploadedIDs) != totalEvents {
		t.Fatalf("expected %d total uploaded events across 2 cycles, got %d", totalEvents, len(uploadedIDs))
	}
	// Cycle 1 batches MUST NOT carry t0 watermark.
	for i, wm := range sentWatermarks {
		if i < len(sentWatermarks)-1 && wm == t0.Format("2006-01-02T15:04:05Z") {
			t.Fatalf("blocked cycle 1 batch %d unexpectedly sent t0 watermark %q", i, wm)
		}
	}
}

func TestDaemon_SpoolBackpressure_FullSpoolBlocksWatermarkAdvancement(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/ingest":
			var batch model.IngestBatch
			_ = json.NewDecoder(r.Body).Decode(&batch)
			_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
				AcceptedCount: len(batch.Events),
				ServerTimeUTC: "2026-12-08T12:00:00Z",
			})
		case "/v1/state":
			_ = json.NewEncoder(w).Encode(map[string]any{"group_id": "home-ultra", "state_version": 1})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	dir := t.TempDir()
	brainDir := filepath.Join(dir, "brain")
	dataDir := filepath.Join(dir, "data")
	txPath := filepath.Join(brainDir, "conv-full", ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(txPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(txPath, []byte(`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon","input_tokens":50,"output_tokens":10,"event_ts":"2026-12-08T11:00:00Z"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		Upload:        config.UploadConfig{DebounceSeconds: 1, MaxBatchSeconds: 5, StatePollSeconds: 60},
		WatchRoots:    []config.WatchRoot{{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brainDir, Enabled: true}},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         srv.URL,
			UserID:         "alice",
			DeviceID:       "mbp",
			EnrolledAt:     "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state", "quota-home-ultra.json"),
			AccountFilter:  config.AccountFilter{Enabled: true, FamilyEmails: []string{"alice@gmail.com"}, IgnoreGcpTosAccounts: true},
		}},
	}
	client := &Client{
		HTTPClient:            srv.Client(),
		AgentVersion:          "0.1.0",
		AllowInsecureLoopback: true,
		RetryDelays:           []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond},
	}
	d, err := NewDaemon(cfg, &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}, dataDir,
		WithClient(client),
		WithLogger(log.New(io.Discard, "", 0)),
		WithNowFunc(func() time.Time { return now }),
		WithIdentityResolver(func(clientApp, rootPath, t3InstanceID string) IdentityHint {
			return IdentityHint{AccountEmail: "alice@gmail.com"}
		}),
	)
	if err != nil {
		t.Fatal(err)
	}
	d.scan.MarkRootInitialized("agy_app|"+filepath.Clean(brainDir), now)
	_ = d.scan.Save()

	// Pre-fill spool to 10,000 events.
	fullBatch := make([]model.UsageEvent, spool.MaxSpoolEventsPerGroup)
	for i := 0; i < spool.MaxSpoolEventsPerGroup; i++ {
		fullBatch[i] = makeSampleUsageEvent(i + 1)
	}
	if err := d.spool.Enqueue("home-ultra", fullBatch); err != nil {
		t.Fatal(err)
	}

	// ScanLogs hits ErrSpoolFull on the 1 new transcript event -> 0 accepted, checkpoint stays at 0.
	if enq := d.ScanLogs(); enq != 0 {
		t.Fatalf("expected 0 enqueued on full spool, got %d", enq)
	}
	if _, hasCP := d.scan.GetCheckpoint(txPath); hasCP {
		t.Fatalf("checkpoint MUST NOT advance past blocked unqueued event")
	}

	// FlushDueGroups drains the 10,000 events, but MUST NOT advance logs_flushed_until past blocked transcript event!
	if err := d.FlushDueGroups(context.Background(), true); err != nil {
		t.Fatal(err)
	}
	enrolledAt := time.Date(2026, 12, 7, 4, 0, 0, 0, time.UTC)
	if wm := d.LastConfirmedFlushedUntil("home-ultra"); !wm.Equal(enrolledAt) {
		t.Fatalf("logs_flushed_until MUST NOT advance while transcript event remained blocked, got %v (want %v)", wm, enrolledAt)
	}

	// Next scan + flush picks up the blocked event and THEN advances logs_flushed_until.
	now = now.Add(5 * time.Second)
	if enq := d.ScanLogs(); enq != 1 {
		t.Fatalf("expected blocked event picked up after drain, got %d", enq)
	}
	if err := d.FlushDueGroups(context.Background(), true); err != nil {
		t.Fatal(err)
	}
	if wm := d.LastConfirmedFlushedUntil("home-ultra"); !wm.Equal(now) {
		t.Fatalf("expected logs_flushed_until to advance to %v after unblocking, got %v", now, wm)
	}
}

func TestDaemon_TurnMarkers_OAuthToTrustedCLITransition(t *testing.T) {
	dir := t.TempDir()
	brainCLI := filepath.Join(dir, "brain-cli")
	dataDir := filepath.Join(dir, "data")
	txPath := filepath.Join(brainCLI, "conv-switch", ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(txPath), 0o755); err != nil {
		t.Fatal(err)
	}

	l1 := `{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon","input_tokens":100,"output_tokens":20,"event_ts":"2026-12-08T08:00:00Z"}` + "\n"
	l2 := `{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon","input_tokens":200,"output_tokens":40,"event_ts":"2026-12-08T08:05:00Z"}` + "\n"
	if err := os.WriteFile(txPath, []byte(l1+l2), 0o600); err != nil {
		t.Fatal(err)
	}

	groupABinding := config.GroupBinding{
		GroupID:        "group-a",
		HubURL:         "https://hub-a.example.com",
		UserID:         "alice",
		DeviceID:       "mbp",
		EnrolledAt:     "2026-12-07T04:00:00Z",
		StateCachePath: filepath.Join(dataDir, "state", "quota-a.json"),
		AccountFilter:  config.AccountFilter{Enabled: true, FamilyEmails: []string{"alice@gmail.com"}, IgnoreGcpTosAccounts: true},
	}
	groupBBinding := config.GroupBinding{
		GroupID:        "group-b",
		HubURL:         "https://hub-b.example.com",
		UserID:         "bob",
		DeviceID:       "mbp",
		EnrolledAt:     "2026-12-07T04:00:00Z",
		StateCachePath: filepath.Join(dataDir, "state", "quota-b.json"),
		AccountFilter:  config.AccountFilter{Enabled: true, TrustedClients: []string{"antigravity-cli"}, IgnoreGcpTosAccounts: true},
	}

	turnStore, err := spool.NewTurnAccountStore(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	// Turn 1: readable OAuth account (Group A).
	if wrote, err := turnStore.RecordIfChanged(spool.TurnAccountMarker{
		Path:    txPath,
		Offset:  0,
		Step:    1,
		Account: "alice@gmail.com",
		Client:  "agy-cli",
		TS:      "2026-12-08T08:00:00Z",
	}); err != nil || !wrote {
		t.Fatalf("record OAuth Group A marker failed: wrote=%v err=%v", wrote, err)
	}
	// Turn 2: explicit trusted-CLI boundary marker (Group B).
	if wrote, err := turnStore.RecordIfChanged(spool.TurnAccountMarker{
		Path:       txPath,
		Offset:     int64(len(l1)),
		Step:       2,
		Client:     "agy-cli",
		TrustedCLI: true,
		BindingID:  config.BindingKey(groupBBinding.HubURL, groupBBinding.GroupID),
		TS:         "2026-12-08T08:05:00Z",
	}); err != nil || !wrote {
		t.Fatalf("record trusted-CLI Group B marker failed: wrote=%v err=%v", wrote, err)
	}

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		WatchRoots:    []config.WatchRoot{{SourceRootID: "agy_cli", ClientApp: "antigravity-cli", Path: brainCLI, Enabled: true}},
		Groups:        []config.GroupBinding{groupABinding, groupBBinding},
	}
	tokens := &config.TokenStore{Tokens: map[string]string{
		config.BindingKey(groupABinding.HubURL, groupABinding.GroupID): "tok-a",
		config.BindingKey(groupBBinding.HubURL, groupBBinding.GroupID): "tok-b",
	}}
	d, err := NewDaemon(cfg, tokens, dataDir,
		WithLogger(log.New(io.Discard, "", 0)),
		WithIdentityResolver(func(clientApp, rootPath, t3InstanceID string) IdentityHint {
			return IdentityHint{}
		}),
	)
	if err != nil {
		t.Fatal(err)
	}
	d.scan.MarkRootInitialized("agy_cli|"+filepath.Clean(brainCLI), time.Now().UTC())
	_ = d.scan.Save()

	if enq := d.ScanLogs(); enq != 2 {
		t.Fatalf("expected 2 enqueued events across Group A and Group B, got %d", enq)
	}
	evsA, err := d.spool.Peek(config.BindingKey(groupABinding.HubURL, groupABinding.GroupID), 10, 0)
	if err != nil || len(evsA) != 1 || evsA[0].InputTokens != 100 {
		t.Fatalf("expected Turn 1 (100 input_tokens) routed to Group A, got %+v err=%v", evsA, err)
	}
	evsB, err := d.spool.Peek(config.BindingKey(groupBBinding.HubURL, groupBBinding.GroupID), 10, 0)
	if err != nil || len(evsB) != 1 || evsB[0].InputTokens != 200 {
		t.Fatalf("expected Turn 2 (200 input_tokens) routed to Group B (not Group A), got %+v err=%v", evsB, err)
	}
}

func TestDaemon_CrossScanLastValidStepKeyDeduplication(t *testing.T) {
	var rawBodies []string
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/ingest":
			b, _ := io.ReadAll(r.Body)
			rawBodies = append(rawBodies, string(b))
			var batch model.IngestBatch
			_ = json.Unmarshal(b, &batch)
			_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
				AcceptedCount: len(batch.Events),
				ServerTimeUTC: "2026-12-08T12:00:00Z",
			})
		case "/v1/state":
			_ = json.NewEncoder(w).Encode(map[string]any{"group_id": "home-ultra", "state_version": 1})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	dir := t.TempDir()
	brainDir := filepath.Join(dir, "brain")
	dataDir := filepath.Join(dir, "data")
	txPath := filepath.Join(brainDir, "conv-dedupe", ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(txPath), 0o755); err != nil {
		t.Fatal(err)
	}

	line1 := `{"step_index":5,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon","input_tokens":100,"output_tokens":20,"event_ts":"2026-12-08T09:00:00Z"}` + "\n"
	if err := os.WriteFile(txPath, []byte(line1), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		WatchRoots:    []config.WatchRoot{{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brainDir, Enabled: true}},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         srv.URL,
			UserID:         "alice",
			DeviceID:       "mbp",
			EnrolledAt:     "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state", "quota-home-ultra.json"),
			AccountFilter:  config.AccountFilter{Enabled: true, FamilyEmails: []string{"alice@gmail.com"}, IgnoreGcpTosAccounts: true},
		}},
	}
	client := &Client{
		HTTPClient:            srv.Client(),
		AgentVersion:          "0.1.0",
		AllowInsecureLoopback: true,
		RetryDelays:           []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond},
	}
	d, err := NewDaemon(cfg, &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}, dataDir,
		WithClient(client),
		WithLogger(log.New(io.Discard, "", 0)),
		WithIdentityResolver(func(clientApp, rootPath, t3InstanceID string) IdentityHint {
			return IdentityHint{AccountEmail: "alice@gmail.com"}
		}),
	)
	if err != nil {
		t.Fatal(err)
	}
	d.scan.MarkRootInitialized("agy_app|"+filepath.Clean(brainDir), time.Now().UTC())
	_ = d.scan.Save()

	// Scan 1: PLANNER_RESPONSE at step_index=5.
	if enq := d.ScanLogs(); enq != 1 {
		t.Fatalf("scan 1 expected 1 event, got %d", enq)
	}

	// Scan 2: updated PLANNER_RESPONSE at same step_index=5 arrives incrementally -> MUST replace pending event with identical event_id!
	line2 := `{"step_index":5,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-neon","input_tokens":180,"output_tokens":45,"event_ts":"2026-12-08T09:00:02Z"}` + "\n"
	f, err := os.OpenFile(txPath, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(line2); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	_ = f.Close()

	if enq := d.ScanLogs(); enq != 1 {
		t.Fatalf("scan 2 expected 1 updated event, got %d", enq)
	}

	pending, err := d.spool.Peek("home-ultra", 10, 0)
	if err != nil || len(pending) != 1 {
		t.Fatalf("expected exactly 1 pending event in spool after cross-scan StepKey dedupe, got %d (%+v, err=%v)", len(pending), pending, err)
	}
	if pending[0].InputTokens != 180 || pending[0].OutputTokens != 45 {
		t.Fatalf("expected pending event to be the CHECKPOINT (180/45), got %+v", pending[0])
	}

	if err := d.FlushDueGroups(context.Background(), true); err != nil {
		t.Fatal(err)
	}
	if len(rawBodies) != 1 || strings.Contains(rawBodies[0], "step_key") {
		t.Fatalf("expected 1 HTTP ingest batch without local step_key, got %v", rawBodies)
	}
}

func TestDaemon_BackfillPersistsIDBeforeFirstBatchAndFailsFast(t *testing.T) {
	var httpCalls atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/ingest" {
			n := httpCalls.Add(1)
			if n == 1 {
				var batch model.IngestBatch
				_ = json.NewDecoder(r.Body).Decode(&batch)
				_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
					AcceptedCount: len(batch.Events),
					BackfillID:    batch.BackfillID,
					ServerTimeUTC: "2026-12-08T10:00:00Z",
				})
				return
			}
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":"unavailable"}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	// Part 1: Unwritable state/backfills.json MUST fail fast with ZERO HTTP batches uploaded!
	dir1 := t.TempDir()
	brain1 := filepath.Join(dir1, "brain")
	data1 := filepath.Join(dir1, "data")
	conv1 := filepath.Join(brain1, "conv-bf1", ".system_generated", "logs")
	if err := os.MkdirAll(conv1, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(conv1, "transcript.jsonl"), []byte(`{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":50,"output_tokens":10,"event_ts":"2026-12-08T05:00:00Z"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		WatchRoots:    []config.WatchRoot{{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brain1, Enabled: true}},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         srv.URL,
			UserID:         "alice",
			DeviceID:       "mbp",
			EnrolledAt:     "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(data1, "state", "quota-home-ultra.json"),
			AccountFilter:  config.AccountFilter{Enabled: true, FamilyEmails: []string{"alice@gmail.com"}, IgnoreGcpTosAccounts: true},
		}},
	}
	client := &Client{
		HTTPClient:            srv.Client(),
		AgentVersion:          "0.1.0",
		AllowInsecureLoopback: true,
		RetryDelays:           []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond},
	}
	d1, err := NewDaemon(cfg, &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}, data1,
		WithClient(client),
		WithBackfillOnly(),
		WithLogger(log.New(io.Discard, "", 0)),
		WithIdentityResolver(func(clientApp, rootPath, t3InstanceID string) IdentityHint {
			return IdentityHint{AccountEmail: "alice@gmail.com"}
		}),
	)
	if err != nil {
		t.Fatal(err)
	}
	// Replace state/backfills.json with a directory so saving backfills.json fails cross-platform (including root).
	if err := os.MkdirAll(filepath.Join(data1, "state", "backfills.json"), 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := d1.Backfill(context.Background(), BackfillOptions{
		Since: time.Date(2026, 12, 8, 0, 0, 0, 0, time.UTC),
	}); err == nil {
		t.Fatalf("expected Backfill to fail fast when state/backfills.json is unwritable")
	}
	if httpCalls.Load() != 0 {
		t.Fatalf("expected ZERO HTTP batches uploaded when state/backfills.json is unwritable, got %d", httpCalls.Load())
	}

	// Part 2: Batch 1 succeeds, Batch 2 returns HTTP 503 -> backfill_id is already durably on disk!
	dir2 := t.TempDir()
	brain2 := filepath.Join(dir2, "brain")
	data2 := filepath.Join(dir2, "data")
	conv2 := filepath.Join(brain2, "conv-bf2", ".system_generated", "logs")
	if err := os.MkdirAll(conv2, 0o755); err != nil {
		t.Fatal(err)
	}
	var sb strings.Builder
	for i := 1; i <= 205; i++ {
		sb.WriteString(fmt.Sprintf(`{"step_index":%d,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":10,"output_tokens":5,"event_ts":"2026-12-08T05:00:00Z"}`+"\n", i))
	}
	if err := os.WriteFile(filepath.Join(conv2, "transcript.jsonl"), []byte(sb.String()), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg2 := *cfg
	cfg2.WatchRoots = []config.WatchRoot{{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brain2, Enabled: true}}
	cfg2.Groups = []config.GroupBinding{cfg.Groups[0]}
	cfg2.Groups[0].StateCachePath = filepath.Join(data2, "state", "quota-home-ultra.json")

	d2, err := NewDaemon(&cfg2, &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}, data2,
		WithClient(client),
		WithBackfillOnly(),
		WithLogger(log.New(io.Discard, "", 0)),
		WithIdentityResolver(func(clientApp, rootPath, t3InstanceID string) IdentityHint {
			return IdentityHint{AccountEmail: "alice@gmail.com"}
		}),
	)
	if err != nil {
		t.Fatal(err)
	}
	res2, err := d2.Backfill(context.Background(), BackfillOptions{
		Since: time.Date(2026, 12, 8, 0, 0, 0, 0, time.UTC),
	})
	if err == nil {
		t.Fatalf("expected error on batch 2 HTTP 503")
	}
	reloadedStore, err := spool.NewBackfillStore(data2)
	if err != nil {
		t.Fatal(err)
	}
	recs := reloadedStore.List("home-ultra")
	if len(recs) != 1 || recs[0].AcceptedCount != 100 || recs[0].BackfillID != res2.Groups["home-ultra"].BackfillID {
		t.Fatalf("expected backfill_id durably persisted on disk after batch 2 503, got %+v", recs)
	}
}

func TestDaemon_BackfillProgressAndModTimePreSkip(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/ingest" && r.Method == http.MethodPost {
			var batch model.IngestBatch
			if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
				AcceptedCount: len(batch.Events),
				Rejected:      []model.IngestRejectedItem{},
				ServerTimeUTC: "2026-12-08T08:00:00Z",
				BackfillID:    batch.BackfillID,
			})
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	dir := t.TempDir()
	brainApp := filepath.Join(dir, "brain-app")
	brainCLI := filepath.Join(dir, "brain-cli")
	dataDir := filepath.Join(dir, "data")

	since := time.Date(2026, 12, 8, 5, 0, 0, 0, time.UTC)

	// Source 1: 2 files totaling 150 events (requires 2 batches: 100 + 50).
	// File 1a (100 events) has mtime at since-30s (within 1-minute safety margin -> MUST NOT be skipped).
	file1a := filepath.Join(brainApp, "conv-1a", ".system_generated", "logs", "transcript.jsonl")
	var sb1a strings.Builder
	for i := 1; i <= 100; i++ {
		sb1a.WriteString(fmt.Sprintf(`{"step_index":%d,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":10,"output_tokens":5,"event_ts":"2026-12-08T05:10:00Z"}`+"\n", i))
	}
	writeTranscript(t, file1a, sb1a.String())
	marginTime := since.Add(-30 * time.Second)
	if err := os.Chtimes(file1a, marginTime, marginTime); err != nil {
		t.Fatalf("chtimes file1a: %v", err)
	}

	// File 1b (50 events) has current mtime (newer than since -> parsed).
	file1b := filepath.Join(brainApp, "conv-1b", ".system_generated", "logs", "transcript.jsonl")
	var sb1b strings.Builder
	for i := 1; i <= 50; i++ {
		sb1b.WriteString(fmt.Sprintf(`{"step_index":%d,"source":"MODEL","status":"DONE","model":"gemini-4-carbon","input_tokens":15,"output_tokens":5,"event_ts":"2026-12-08T06:00:00Z"}`+"\n", i))
	}
	writeTranscript(t, file1b, sb1b.String())

	// Source 2: 1 file whose mtime is 2 hours before since (e.g. restored backup or clock correction)
	// MUST still be parsed so its 06:30Z event inside [since, until) is never silently dropped.
	oldFile := filepath.Join(brainCLI, "conv-old", ".system_generated", "logs", "transcript.jsonl")
	writeTranscript(t, oldFile, `{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":999,"output_tokens":9,"event_ts":"2026-12-08T06:30:00Z"}`+"\n")
	staleTime := since.Add(-2 * time.Hour)
	if err := os.Chtimes(oldFile, staleTime, staleTime); err != nil {
		t.Fatalf("chtimes oldFile: %v", err)
	}

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		WatchRoots: []config.WatchRoot{
			{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brainApp, Enabled: true},
			{SourceRootID: "agy_cli", ClientApp: "antigravity-cli", Path: brainCLI, Enabled: true},
		},
		Groups: []config.GroupBinding{{
			GroupID:        "home-ultra",
			HubURL:         srv.URL,
			UserID:         "alice",
			DeviceID:       "mbp",
			EnrolledAt:     "2026-12-07T04:00:00Z",
			StateCachePath: filepath.Join(dataDir, "state-home-ultra.json"),
			AccountFilter:  config.AccountFilter{Enabled: true, FamilyEmails: []string{"alice@gmail.com"}, IgnoreGcpTosAccounts: true},
		}},
	}
	tokens := &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok"}}

	d, err := NewDaemon(cfg, tokens, dataDir,
		WithClient(newTestClient("0.1.0-test")),
		WithBackfillOnly(),
		WithLogger(log.New(io.Discard, "", 0)),
		WithIdentityResolver(func(clientApp, rootPath, t3InstanceID string) IdentityHint {
			return IdentityHint{AccountEmail: "alice@gmail.com"}
		}),
	)
	if err != nil {
		t.Fatal(err)
	}

	var events []BackfillProgress
	res, err := d.Backfill(context.Background(), BackfillOptions{
		Since: since,
		OnProgress: func(p BackfillProgress) {
			events = append(events, p)
		},
	})
	if err != nil {
		t.Fatalf("Backfill failed: %v", err)
	}
	g := res.Groups["home-ultra"]
	if g == nil || g.MatchedEvents != 151 || g.AcceptedCount != 151 || g.BatchesSent != 2 {
		t.Fatalf("unexpected backfill group result (expected 151 events including old-mtime transcript): %+v", g)
	}

	var discovers, parses, uploads []BackfillProgress
	stageRank := map[BackfillStage]int{
		BackfillStageDiscover: 1,
		BackfillStageParse:    2,
		BackfillStageUpload:   3,
	}
	maxRank := 0
	for _, ev := range events {
		rank := stageRank[ev.Stage]
		if rank == 0 || rank < maxRank {
			t.Fatalf("invalid or out-of-order stage sequence: %+v (all=%+v)", ev, events)
		}
		maxRank = rank
		switch ev.Stage {
		case BackfillStageDiscover:
			discovers = append(discovers, ev)
		case BackfillStageParse:
			parses = append(parses, ev)
		case BackfillStageUpload:
			uploads = append(uploads, ev)
		}
	}

	if len(discovers) != 3 { // initial (0/2) + 2 sources
		t.Fatalf("expected 3 discover progress events, got %+v", discovers)
	}
	lastDisc := discovers[len(discovers)-1]
	if lastDisc.SourcesDone != 2 || lastDisc.SourcesTotal != 2 || lastDisc.FilesTotal != 3 {
		t.Fatalf("unexpected final discover progress: %+v", lastDisc)
	}

	if len(parses) != 4 { // initial (0/3) + 3 files
		t.Fatalf("expected 4 parse progress events, got %+v", parses)
	}
	if parses[0].FilesTotal != 3 || parses[0].FilesDone != 0 {
		t.Fatalf("expected FilesTotal=3 known before parsing file 1, got %+v", parses[0])
	}
	lastParse := parses[len(parses)-1]
	if lastParse.FilesDone != 3 || lastParse.FilesTotal != 3 || lastParse.FilesSkipped != 0 || lastParse.EventsMatched != 151 {
		t.Fatalf("unexpected final parse progress: %+v", lastParse)
	}

	if len(uploads) != 3 { // initial (0/2) + batch 1 + batch 2
		t.Fatalf("expected 3 upload progress events, got %+v", uploads)
	}
	if uploads[0].BatchesDone != 0 || uploads[0].BatchesTotal != 2 || uploads[0].EventsUploaded != 0 || uploads[0].EventsTotal != 151 || uploads[0].GroupID != "home-ultra" {
		t.Fatalf("unexpected initial upload progress: %+v", uploads[0])
	}
	if uploads[1].BatchesDone != 1 || uploads[1].BatchesTotal != 2 || uploads[1].EventsUploaded != 100 || uploads[1].EventsTotal != 151 {
		t.Fatalf("unexpected batch 1 upload progress: %+v", uploads[1])
	}
	if uploads[2].BatchesDone != 2 || uploads[2].BatchesTotal != 2 || uploads[2].EventsUploaded != 151 || uploads[2].EventsTotal != 151 {
		t.Fatalf("unexpected batch 2 upload progress: %+v", uploads[2])
	}
}
