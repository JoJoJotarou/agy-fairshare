package syncer

import (
	"context"
	"encoding/json"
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
)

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

	client := NewClient("0.1.0-test")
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

	// 2. Test ingest chunking over 450 events (must chunk into 200 + 200 + 50, all <=256KB).
	events := make([]model.UsageEvent, 450)
	for i := range events {
		events[i] = model.UsageEvent{
			SchemaVersion:       model.SchemaVersion,
			EventID:             fmt.Sprintf("%064x", i+1),
			OS:                  "macos",
			ClientApp:           "antigravity-app",
			Model:               "gemini-4-carbon-high",
			InputTokens:         1000 + int64(i),
			CacheReadTokens:     5000,
			CacheCreationTokens: 0,
			OutputTokens:        300,
			EventTS:             "2026-12-07T14:20:00Z",
		}
	}

	summary, err := client.IngestEvents(ctx, srv.URL, enr.DeviceToken, events, time.Date(2026, 12, 7, 14, 30, 0, 0, time.UTC), false)
	if err != nil {
		t.Fatalf("IngestEvents failed: %v", err)
	}
	if summary.BatchesSent != 3 {
		t.Fatalf("expected 3 batches, got %d (sizes=%v)", summary.BatchesSent, batchSizes)
	}
	if summary.AcceptedCount != 449 || len(summary.Rejected) != 1 || summary.Rejected[0].ErrorCode != "future_timestamp" {
		t.Fatalf("unexpected summary: %+v", summary)
	}
	if maxBodySeen > MaxIngestBatchBytes {
		t.Fatalf("batch body exceeded 256KB: %d", maxBodySeen)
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
			_, _ = w.Write([]byte(`{
			  "schema_version": "2.1.0",
			  "group_id": "home-ultra",
			  "group_name": "Home Ultra",
			  "state_version": 7,
			  "synced_at": "2026-12-07T14:30:00Z",
			  "valid_until": "2026-12-07T14:35:00Z",
			  "user_id": "alice",
			  "status": "OK",
			  "advisory_markdown": "All good",
			  "members_online": [],
			  "pools": {
			    "gemini": {
			      "member_7d_exhausted": false,
			      "w5h": {"idle":false,"cap_usd":150,"cap_source":"preset","official_remaining_pct":95.5,"logged_group_used_pct":4.5,"unexplained_pct":0,"tail_borrow_open":false,"shared_borrow_usd":0,"reset_at":null,"observed_at":"2026-12-07T14:30:00Z","user_api_usd":1,"user_quota_usd":3,"user_pool_pct":2,"user_fair_share_pct":33.33,"user_share_progress_pct":6,"user_remaining_quota_usd":47,"remaining_reason":"normal","status":"OK"},
			      "w7d": {"idle":false,"cap_usd":600,"cap_source":"preset","official_remaining_pct":98,"logged_group_used_pct":2,"unexplained_pct":0,"tail_borrow_open":false,"shared_borrow_usd":0,"reset_at":null,"observed_at":"2026-12-07T14:30:00Z","user_api_usd":1,"user_quota_usd":3,"user_pool_pct":0.5,"user_fair_share_pct":33.33,"user_share_progress_pct":1.5,"user_remaining_quota_usd":197,"remaining_reason":"normal","status":"OK"}
			    },
			    "3p": {
			      "member_7d_exhausted": false,
			      "w5h": {"idle":true,"cap_usd":12.5,"cap_source":"preset","official_remaining_pct":100,"logged_group_used_pct":0,"unexplained_pct":0,"tail_borrow_open":false,"shared_borrow_usd":0,"reset_at":null,"observed_at":"2026-12-07T14:30:00Z","user_api_usd":0,"user_quota_usd":0,"user_pool_pct":0,"user_fair_share_pct":33.33,"user_share_progress_pct":0,"user_remaining_quota_usd":4.17,"remaining_reason":"normal","status":"OK"},
			      "w7d": {"idle":true,"cap_usd":25,"cap_source":"preset","official_remaining_pct":100,"logged_group_used_pct":0,"unexplained_pct":0,"tail_borrow_open":false,"shared_borrow_usd":0,"reset_at":null,"observed_at":"2026-12-07T14:30:00Z","user_api_usd":0,"user_quota_usd":0,"user_pool_pct":0,"user_fair_share_pct":33.33,"user_share_progress_pct":0,"user_remaining_quota_usd":8.33,"remaining_reason":"normal","status":"OK"}
			    }
			  }
			}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	dir := t.TempDir()
	brainHealthy := filepath.Join(dir, "brain-healthy")
	brainRevoked := filepath.Join(dir, "brain-revoked")
	cachesDir := filepath.Join(dir, "t3-caches")
	dataDir := filepath.Join(dir, "data")
	stateHealthy := filepath.Join(dataDir, "state-home-ultra.json")
	stateRevoked := filepath.Join(dataDir, "state-friends-pro.json")

	// Write usage logs for both groups.
	writeTranscript(t, filepath.Join(brainHealthy, "c1", ".system_generated", "logs", "transcript.jsonl"),
		`{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-carbon","input_tokens":500,"output_tokens":100,"event_ts":"2026-12-07T14:00:00Z"}`+"\n")
	writeTranscript(t, filepath.Join(brainRevoked, "c2", ".system_generated", "logs", "transcript.jsonl"),
		`{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":300,"output_tokens":80,"event_ts":"2026-12-07T14:01:00Z"}`+"\n")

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

	ctx := context.Background()

	// Pass 1: healthy group ingests + submits verified anchor + fetches state (200);
	// revoked group hits 401 once and immediately halts!
	if err := d.RunOnce(ctx); err != nil {
		t.Fatalf("RunOnce pass 1 failed: %v", err)
	}
	if !d.IsGroupRevoked("friends-pro") {
		t.Fatalf("expected friends-pro to be marked revoked after 401")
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

func TestDaemon_BackfillDryRunVsRealBackfill(t *testing.T) {
	var ingestCalls atomic.Int32
	var receivedBackfillFlag atomic.Bool
	var receivedEvents []model.UsageEvent
	var mu sync.Mutex

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/ingest" {
			http.NotFound(w, r)
			return
		}
		ingestCalls.Add(1)
		var batch model.IngestBatch
		if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		receivedBackfillFlag.Store(batch.IsBackfill)
		mu.Lock()
		receivedEvents = append(receivedEvents, batch.Events...)
		mu.Unlock()

		_ = json.NewEncoder(w).Encode(model.IngestBatchResponse{
			AcceptedCount: len(batch.Events),
			Rejected:      []model.IngestRejectedItem{},
			ServerTimeUTC: "2026-12-07T15:00:00Z",
		})
	}))
	defer srv.Close()

	dir := t.TempDir()
	brainDir := filepath.Join(dir, "brain")
	dataDir := filepath.Join(dir, "data")

	// Write 3 events: 1 before --since, 2 on/after --since.
	logFile := filepath.Join(brainDir, "conv", ".system_generated", "logs", "transcript.jsonl")
	writeTranscript(t, logFile,
		`{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":100,"output_tokens":50,"event_ts":"2026-12-06T09:00:00Z"}`+"\n"+
			`{"step_index":2,"source":"MODEL","status":"DONE","model":"gemini-4-carbon","input_tokens":200,"output_tokens":60,"event_ts":"2026-12-07T10:00:00Z"}`+"\n"+
			`{"step_index":3,"source":"MODEL","status":"DONE","model":"claude-sonnet-5-5","input_tokens":300,"output_tokens":70,"event_ts":"2026-12-07T12:00:00Z"}`+"\n")

	cfg := &config.DeviceConfig{
		SchemaVersion: model.SchemaVersion,
		OS:            "macos",
		WatchRoots: []config.WatchRoot{
			{SourceRootID: "agy_app", ClientApp: "antigravity-app", Path: brainDir, Enabled: true},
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
					FamilyEmails:         []string{"alice@gmail.com"},
					IgnoreGcpTosAccounts: true,
				},
			},
		},
	}
	tokens := &config.TokenStore{Tokens: map[string]string{"home-ultra": "tok-123"}}

	d, err := NewDaemon(cfg, tokens, dataDir,
		WithLogger(log.New(io.Discard, "", 0)),
		WithIdentityResolver(func(clientApp, rootPath, t3InstanceID string) IdentityHint {
			return IdentityHint{AccountEmail: "alice@gmail.com"}
		}),
	)
	if err != nil {
		t.Fatal(err)
	}

	since := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)

	// 1. Dry-run MUST make zero HTTP calls and report 2 matched events.
	dryRes, err := d.Backfill(context.Background(), BackfillOptions{
		Since:   since,
		GroupID: "home-ultra",
		DryRun:  true,
	})
	if err != nil {
		t.Fatalf("dry-run backfill failed: %v", err)
	}
	if ingestCalls.Load() != 0 {
		t.Fatalf("dry-run made %d HTTP calls, expected 0", ingestCalls.Load())
	}
	if g := dryRes.Groups["home-ultra"]; g == nil || g.MatchedEvents != 2 || g.UploadedEvents != 0 {
		t.Fatalf("unexpected dry-run result: %+v", g)
	}

	// 2. Real backfill MUST send is_backfill=true with the 2 matching events.
	realRes, err := d.Backfill(context.Background(), BackfillOptions{
		Since:   since,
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
	if len(receivedEvents) != 2 {
		t.Fatalf("expected 2 uploaded events, got %d", len(receivedEvents))
	}
	if g := realRes.Groups["home-ultra"]; g == nil || g.AcceptedCount != 2 || g.UploadedEvents != 2 {
		t.Fatalf("unexpected real backfill result: %+v", g)
	}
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
