package parser

import (
	"errors"
	"math"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestParseT3Cache_15DecimalFloat64Precision(t *testing.T) {
	raw := `{
	  "instanceId": "china0001-20x",
	  "email": "alice@gmail.com",
	  "fetchedAt": "2026-12-07T14:30:00Z",
	  "pools": {
	    "gemini": {
	      "5h": {
	        "usedPercent": 4.474377632141113,
	        "resetAt": "2026-12-07T17:07:13Z"
	      },
	      "7d": {
	        "usedPercent": 37.987548828125,
	        "resetAt": "2026-12-13T08:07:13Z"
	      }
	    },
	    "3p": {
	      "5h": {
	        "usedPercent": 0,
	        "resetAt": null
	      },
	      "7d": {
	        "usedPercent": 0,
	        "resetAt": null
	      }
	    }
	  }
	}`

	snap, err := ParseT3CacheBytes([]byte(raw), "fallback", time.Now().UTC())
	if err != nil {
		t.Fatalf("ParseT3CacheBytes failed: %v", err)
	}
	if snap.InstanceID != "china0001-20x" {
		t.Fatalf("expected instanceId china0001-20x, got %q", snap.InstanceID)
	}
	if snap.AccountEmail != "alice@gmail.com" {
		t.Fatalf("expected email alice@gmail.com, got %q", snap.AccountEmail)
	}
	if len(snap.Anchors) != 4 {
		t.Fatalf("expected 4 anchors, got %d", len(snap.Anchors))
	}

	// Raw parsed items MUST default to account_verified=false until explicitly verified.
	for _, a := range snap.Anchors {
		if a.AccountVerified {
			t.Fatalf("raw parsed anchor must not pre-set account_verified=true")
		}
	}

	// Exact 15-decimal float64 check: 100 - 4.474377632141113 == 95.52562236785889
	want := 95.52562236785889
	got := snap.Anchors[0].RemainingPct
	if math.Abs(got-want) > 1e-13 {
		t.Fatalf("expected remaining_pct %.14f, got %.14f", want, got)
	}
	if snap.Anchors[0].PoolID != "gemini" || snap.Anchors[0].WindowType != "5h" {
		t.Fatalf("unexpected anchor[0]: %+v", snap.Anchors[0])
	}
	if snap.Anchors[0].ResetAt == nil || *snap.Anchors[0].ResetAt != "2026-12-07T17:07:13Z" {
		t.Fatalf("unexpected reset_at: %v", snap.Anchors[0].ResetAt)
	}
	// Idle 3p window must have null reset_at and 100.0 remaining_pct.
	if snap.Anchors[2].PoolID != "3p" || snap.Anchors[2].RemainingPct != 100.0 || snap.Anchors[2].ResetAt != nil {
		t.Fatalf("unexpected 3p 5h anchor: %+v", snap.Anchors[2])
	}

	// Unverified account MUST be rejected.
	if _, err := BuildVerifiedAnchorBatch(snap, false, time.Date(2026, 12, 7, 14, 29, 55, 0, time.UTC)); !errors.Is(err, ErrUnverifiedAccount) {
		t.Fatalf("expected ErrUnverifiedAccount, got %v", err)
	}

	// Verified account produces valid batch with account_verified=true.
	batch, err := BuildVerifiedAnchorBatch(snap, true, time.Date(2026, 12, 7, 14, 29, 55, 0, time.UTC))
	if err != nil {
		t.Fatalf("BuildVerifiedAnchorBatch failed: %v", err)
	}
	if batch.LogsFlushedUntil != "2026-12-07T14:29:55Z" || len(batch.Anchors) != 4 {
		t.Fatalf("unexpected batch: %+v", batch)
	}
	for _, a := range batch.Anchors {
		if !a.AccountVerified {
			t.Fatalf("expected account_verified=true on verified batch item")
		}
	}
}

func TestParseT3Cache_StrictRejectionOfMalformedTimestampOutOfRangeAndConflicts(t *testing.T) {
	now := time.Date(2026, 12, 7, 14, 30, 0, 0, time.UTC)

	// 1. P2-4: Malformed non-null resetAt MUST be rejected (NOT coerced to null!).
	badReset := `{
	  "instanceId": "china0001-20x",
	  "fetchedAt": "2026-12-07T14:30:00Z",
	  "pools": { "gemini": { "5h": { "usedPercent": 10.0, "resetAt": "not-a-timestamp" } } }
	}`
	if _, err := ParseT3CacheBytes([]byte(badReset), "china0001-20x", now); err == nil {
		t.Fatalf("expected error for malformed non-null resetAt, got nil")
	}

	// 2. P2-4: Out-of-range percentages (<0 or >100) MUST be rejected (NOT silently clamped!).
	over100 := `{
	  "instanceId": "china0001-20x",
	  "fetchedAt": "2026-12-07T14:30:00Z",
	  "pools": { "gemini": { "5h": { "usedPercent": 105.0, "resetAt": null } } }
	}`
	if _, err := ParseT3CacheBytes([]byte(over100), "china0001-20x", now); err == nil {
		t.Fatalf("expected error for usedPercent=105 (remaining_pct=-5), got nil")
	}

	under0 := `{
	  "instanceId": "china0001-20x",
	  "fetchedAt": "2026-12-07T14:30:00Z",
	  "pools": { "gemini": { "5h": { "usedPercent": -2.0, "resetAt": null } } }
	}`
	if _, err := ParseT3CacheBytes([]byte(under0), "china0001-20x", now); err == nil {
		t.Fatalf("expected error for usedPercent=-2 (remaining_pct=102), got nil")
	}

	remOver := `{
	  "windows": [{ "pool_id": "gemini", "window_type": "5h", "remaining_pct": 120.0 }]
	}`
	if _, err := ParseAgyUsageJSON([]byte(remOver), now); err == nil {
		t.Fatalf("expected error for remaining_pct=120, got nil")
	}

	// 3. P2-4: Conflicting duplicate window observations MUST be rejected deterministically!
	conflicting := `{
	  "instanceId": "china0001-20x",
	  "fetchedAt": "2026-12-07T14:30:00Z",
	  "pools": {
	    "gemini": {
	      "5h": { "usedPercent": 10.0, "resetAt": "2026-12-07T17:00:00Z" },
	      "w5h": { "usedPercent": 25.0, "resetAt": "2026-12-07T17:00:00Z" }
	    }
	  }
	}`
	if _, err := ParseT3CacheBytes([]byte(conflicting), "china0001-20x", now); err == nil {
		t.Fatalf("expected error for conflicting duplicate (gemini, 5h) observations, got nil")
	}
}

func TestParseAgyUsageJSON(t *testing.T) {
	stdout := `{
	  "email": "alice@gmail.com",
	  "windows": [
	    {
	      "pool_id": "gemini",
	      "window_type": "5h",
	      "remaining_fraction": 0.6402562236785889,
	      "reset_at": "2026-12-07T17:07:13Z"
	    },
	    {
	      "pool_id": "gemini",
	      "window_type": "5h",
	      "remaining_fraction": 0.6402562236785889,
	      "reset_at": "2026-12-07T17:07:13Z"
	    },
	    {
	      "pool": "claude",
	      "window": "weekly",
	      "used_percent": 12.5,
	      "resets_at": "2026-12-13T08:07:13+00:00"
	    }
	  ]
	}`

	obs := time.Date(2026, 12, 7, 14, 30, 0, 0, time.UTC)
	snap, err := ParseAgyUsageJSON([]byte(stdout), obs)
	if err != nil {
		t.Fatalf("ParseAgyUsageJSON failed: %v", err)
	}
	if snap.Source != "agy_cli" {
		t.Fatalf("expected source agy_cli, got %q", snap.Source)
	}
	// Identical duplicate (gemini, 5h) deduplicates cleanly!
	if len(snap.Anchors) != 2 {
		t.Fatalf("expected 2 deduplicated anchors, got %d: %+v", len(snap.Anchors), snap.Anchors)
	}
	if math.Abs(snap.Anchors[0].RemainingPct-64.02562236785889) > 1e-12 {
		t.Fatalf("unexpected gemini 5h pct: %f", snap.Anchors[0].RemainingPct)
	}
	if snap.Anchors[1].PoolID != "3p" || snap.Anchors[1].WindowType != "7d" || snap.Anchors[1].RemainingPct != 87.5 {
		t.Fatalf("unexpected 3p 7d anchor: %+v", snap.Anchors[1])
	}
}

func TestDiscoverT3Instances_SkipsProxyAndAPIKeyAndNeverReaddsDisabledDefault(t *testing.T) {
	dir := t.TempDir()
	userdata := filepath.Join(dir, "userdata")
	caches := filepath.Join(dir, "caches")
	if err := os.MkdirAll(userdata, 0o755); err != nil {
		t.Fatal(err)
	}

	// Create the default "antigravity" brain directory on disk!
	def := buildT3Instance(userdata, caches, "antigravity")
	if err := os.MkdirAll(def.BrainDir, 0o755); err != nil {
		t.Fatal(err)
	}

	// P1-12: Default "antigravity" is explicitly configured as proxy/disabled in settings.json;
	// directory fallback MUST NOT re-add it!
	for _, defCfg := range []string{
		`{ "driver": "antigravity", "enabled": false }`,
		`{ "driver": "antigravity", "enabled": true, "proxyUrl": "http://127.0.0.1:9000" }`,
		`{ "driver": "antigravity", "enabled": true, "apiKey": "sk-default-apikey" }`,
	} {
		settings := `{
		  "providerInstances": {
		    "antigravity": ` + defCfg + `,
		    "china0001-20x": { "driver": "antigravity", "enabled": true },
		    "disabled-inst": { "driver": "antigravity", "enabled": false },
		    "proxy-inst": { "driver": "antigravity", "enabled": true, "proxyUrl": "http://127.0.0.1:8080" },
		    "apikey-inst": { "driver": "antigravity", "enabled": true, "apiKey": "sk-test" },
		    "other-driver": { "driver": "codex", "enabled": true }
		  }
		}`
		if err := os.WriteFile(filepath.Join(userdata, "settings.json"), []byte(settings), 0o600); err != nil {
			t.Fatal(err)
		}

		instances, err := DiscoverT3Instances(userdata, caches, true)
		if err != nil {
			t.Fatalf("DiscoverT3Instances failed: %v", err)
		}
		if len(instances) != 1 || instances[0].InstanceID != "china0001-20x" {
			t.Fatalf("expected ONLY china0001-20x (default antigravity must NOT be re-added for %s), got %+v", defCfg, instances)
		}
	}
}

func TestParseT3Cache_RealUsageLimitsWindowsSchema(t *testing.T) {
	raw := `{
	  "displayName": "Ultra",
	  "enabled": true,
	  "status": "ready",
	  "checkedAt": "2026-12-08T11:43:06.785Z",
	  "instanceId": "china0001-20x",
	  "driver": "antigravity",
	  "models": [{"slug": "gemini-4-neon", "name": "Gemini 4 Neon"}],
	  "usageLimits": {
	    "checkedAt": "2026-12-08T11:40:59.418Z",
	    "windows": [
	      {"id": "3p-5h", "kind": "session", "label": "Claude and GPT models · 5-hour", "usedPercent": 0, "windowDurationMins": 300},
	      {"id": "gemini-5h", "kind": "session", "label": "Gemini Models · 5-hour", "usedPercent": 23.68202805519104, "resetsAt": "2026-12-08T13:07:13.000Z", "windowDurationMins": 300},
	      {"id": "3p-weekly", "kind": "weekly", "label": "Claude and GPT models · Weekly", "usedPercent": 5.0259411334991455, "resetsAt": "2026-12-14T11:20:20.000Z", "windowDurationMins": 10080},
	      {"id": "gemini-weekly", "kind": "weekly", "label": "Gemini Models · Weekly", "usedPercent": 30.899125337600708, "resetsAt": "2026-12-14T02:07:13.000Z", "windowDurationMins": 10080}
	    ]
	  }
	}`

	snap, err := ParseT3CacheBytes([]byte(raw), "china0001-20x", time.Now().UTC())
	if err != nil {
		t.Fatalf("ParseT3CacheBytes failed on real T3 usageLimits schema: %v", err)
	}
	if len(snap.Anchors) != 4 {
		t.Fatalf("expected 4 anchors, got %d: %+v", len(snap.Anchors), snap.Anchors)
	}
	if snap.ObservedAt.Format("2006-01-02T15:04:05Z") != "2026-12-08T11:40:59Z" {
		t.Fatalf("expected usageLimits.checkedAt observed_at 2026-12-08T11:40:59Z, got %s", snap.ObservedAt.Format(time.RFC3339))
	}
	if math.Abs(snap.Anchors[0].RemainingPct-(100-23.68202805519104)) > 1e-12 {
		t.Fatalf("unexpected gemini 5h remaining_pct: %.14f", snap.Anchors[0].RemainingPct)
	}
	if math.Abs(snap.Anchors[1].RemainingPct-(100-30.899125337600708)) > 1e-12 {
		t.Fatalf("unexpected gemini 7d remaining_pct: %.14f", snap.Anchors[1].RemainingPct)
	}
	if snap.Anchors[2].PoolID != "3p" || snap.Anchors[2].WindowType != "5h" || snap.Anchors[2].RemainingPct != 100.0 {
		t.Fatalf("unexpected 3p 5h anchor: %+v", snap.Anchors[2])
	}
	if math.Abs(snap.Anchors[3].RemainingPct-(100-5.0259411334991455)) > 1e-12 {
		t.Fatalf("unexpected 3p 7d remaining_pct: %.14f", snap.Anchors[3].RemainingPct)
	}
}

func TestParseAgyUsageJSON_RealCommandDataGroupsBucketsAndUnixZeroSentinel(t *testing.T) {
	stdout := `{
	  "command": {
	    "name": "usage",
	    "data": {
	      "groups": [
	        {
	          "name": "Gemini Models",
	          "buckets": [
	            {
	              "id": "5h",
	              "window": "5h",
	              "remaining_fraction": 0.7631797194480896,
	              "reset_time": "2026-12-08T13:07:13Z"
	            },
	            {
	              "id": "gemini-weekly",
	              "window": "7d",
	              "remaining_fraction": 0.6910087466239929,
	              "reset_time": "2026-12-14T02:07:13Z"
	            }
	          ]
	        },
	        {
	          "name": "Claude and GPT models",
	          "buckets": [
	            {
	              "id": "3p-5h",
	              "window": "5h",
	              "remaining_fraction": 1.0,
	              "reset_time": "1970-01-01T00:00:00Z"
	            },
	            {
	              "id": "weekly",
	              "window": "7d",
	              "remaining_fraction": 0.9497405886650085,
	              "reset_time": "2026-12-14T11:20:20Z"
	            }
	          ]
	        }
	      ]
	    }
	  }
	}`

	obs := time.Date(2026, 12, 8, 8, 0, 0, 0, time.UTC)
	snap, err := ParseAgyUsageJSON([]byte(stdout), obs)
	if err != nil {
		t.Fatalf("ParseAgyUsageJSON failed on real command.data.groups schema: %v", err)
	}
	if len(snap.Anchors) != 4 {
		t.Fatalf("expected 4 anchors, got %d: %+v", len(snap.Anchors), snap.Anchors)
	}

	// gemini:5h (pool resolved via parent group name "Gemini Models")
	a0 := snap.Anchors[0]
	if a0.PoolID != "gemini" || a0.WindowType != "5h" {
		t.Fatalf("unexpected anchor[0]: %+v", a0)
	}
	if math.Abs(a0.RemainingPct-76.31797194480896) > 1e-12 {
		t.Fatalf("unexpected gemini 5h remaining_pct: %.14f", a0.RemainingPct)
	}
	if a0.ResetAt == nil || *a0.ResetAt != "2026-12-08T13:07:13Z" {
		t.Fatalf("unexpected gemini 5h reset_at: %v", a0.ResetAt)
	}

	// gemini:7d
	a1 := snap.Anchors[1]
	if a1.PoolID != "gemini" || a1.WindowType != "7d" {
		t.Fatalf("unexpected anchor[1]: %+v", a1)
	}
	if math.Abs(a1.RemainingPct-69.10087466239929) > 1e-12 {
		t.Fatalf("unexpected gemini 7d remaining_pct: %.14f", a1.RemainingPct)
	}

	// 3p:5h with 1970-01-01T00:00:00Z sentinel -> ResetAt MUST be nil!
	a2 := snap.Anchors[2]
	if a2.PoolID != "3p" || a2.WindowType != "5h" || a2.RemainingPct != 100.0 {
		t.Fatalf("unexpected 3p 5h anchor: %+v", a2)
	}
	if a2.ResetAt != nil {
		t.Fatalf("expected nil reset_at for 1970-01-01T00:00:00Z sentinel, got %q", *a2.ResetAt)
	}

	// 3p:7d (pool resolved via parent group name "Claude and GPT models")
	a3 := snap.Anchors[3]
	if a3.PoolID != "3p" || a3.WindowType != "7d" {
		t.Fatalf("unexpected anchor[3]: %+v", a3)
	}
	if math.Abs(a3.RemainingPct-94.97405886650085) > 1e-12 {
		t.Fatalf("unexpected 3p 7d remaining_pct: %.14f", a3.RemainingPct)
	}
	if a3.ResetAt == nil || *a3.ResetAt != "2026-12-14T11:20:20Z" {
		t.Fatalf("unexpected 3p 7d reset_at: %v", a3.ResetAt)
	}
}

func TestDiscoverT3Instances_DisplayNameAndEnvironmentFormats(t *testing.T) {
	dir := t.TempDir()
	userdata := filepath.Join(dir, "userdata")
	caches := filepath.Join(dir, "caches")
	if err := os.MkdirAll(userdata, 0o755); err != nil {
		t.Fatal(err)
	}

	// Create default "antigravity" brain dir without adding it to settings.json so fallback triggers.
	def := buildT3Instance(userdata, caches, "antigravity")
	if err := os.MkdirAll(def.BrainDir, 0o755); err != nil {
		t.Fatal(err)
	}

	settings := `{
	  "providerInstances": {
	    "list-true": {
	      "driver": "antigravity",
	      "enabled": true,
	      "displayName": "Ultra List",
	      "environment": [
	        {"name": "FOO", "value": "bar"},
	        {"name": "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "value": "1"}
	      ]
	    },
	    "list-false": {
	      "driver": "antigravity",
	      "enabled": true,
	      "displayName": "List False",
	      "environment": [
	        {"name": "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "value": "false"}
	      ]
	    },
	    "map-true": {
	      "driver": "antigravity",
	      "enabled": true,
	      "displayName": "Pro Map",
	      "environment": {
	        "AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "true"
	      }
	    },
	    "map-zero": {
	      "driver": "antigravity",
	      "enabled": true,
	      "environment": {
	        "AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "0"
	      }
	    }
	  }
	}`
	if err := os.WriteFile(filepath.Join(userdata, "settings.json"), []byte(settings), 0o600); err != nil {
		t.Fatal(err)
	}

	instances, err := DiscoverT3Instances(userdata, caches, true)
	if err != nil {
		t.Fatalf("DiscoverT3Instances failed: %v", err)
	}
	if len(instances) != 5 {
		t.Fatalf("expected 5 instances (4 configured + 1 fallback antigravity), got %d: %+v", len(instances), instances)
	}

	byID := make(map[string]T3Instance, len(instances))
	for _, inst := range instances {
		byID[inst.InstanceID] = inst
	}

	if got := byID["antigravity"]; got.DisplayName != "Antigravity" || got.HasFileTokenStorageEnv {
		t.Fatalf("unexpected fallback default instance metadata: %+v", got)
	}
	if got := byID["list-true"]; got.DisplayName != "Ultra List" || !got.HasFileTokenStorageEnv {
		t.Fatalf("unexpected list-true metadata: %+v", got)
	}
	if got := byID["list-false"]; got.DisplayName != "List False" || got.HasFileTokenStorageEnv {
		t.Fatalf("unexpected list-false metadata: %+v", got)
	}
	if got := byID["map-true"]; got.DisplayName != "Pro Map" || !got.HasFileTokenStorageEnv {
		t.Fatalf("unexpected map-true metadata: %+v", got)
	}
	if got := byID["map-zero"]; got.DisplayName != "map-zero" || got.HasFileTokenStorageEnv {
		t.Fatalf("unexpected map-zero metadata (should default DisplayName to id): %+v", got)
	}
}

func TestDiscoverT3Instances_SkipsEnvAPIKeyAndBaseURL(t *testing.T) {
	dir := t.TempDir()
	userdata := filepath.Join(dir, "userdata")
	caches := filepath.Join(dir, "caches")
	if err := os.MkdirAll(userdata, 0o755); err != nil {
		t.Fatal(err)
	}

	settings := `{
	  "providerInstances": {
	    "good-oauth": {
	      "driver": "antigravity",
	      "enabled": true,
	      "environment": [
	        {"name": "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "value": "1"}
	      ]
	    },
	    "env-list-apikey": {
	      "driver": "antigravity",
	      "enabled": true,
	      "environment": [
	        {"name": "GEMINI_API_KEY", "value": "AIza-secret"}
	      ]
	    },
	    "env-list-baseurl": {
	      "driver": "antigravity",
	      "enabled": true,
	      "environment": [
	        {"name": "GOOGLE_GEMINI_BASE_URL", "value": "https://proxy.example.com"}
	      ]
	    },
	    "env-map-apikey": {
	      "driver": "antigravity",
	      "enabled": true,
	      "environment": {
	        "ANTHROPIC_API_KEY": "sk-ant-123"
	      }
	    },
	    "env-map-baseurl": {
	      "driver": "antigravity",
	      "enabled": true,
	      "environment": {
	        "OPENAI_BASE_URL": "https://relay.example.com/v1"
	      }
	    }
	  }
	}`
	if err := os.WriteFile(filepath.Join(userdata, "settings.json"), []byte(settings), 0o600); err != nil {
		t.Fatal(err)
	}

	instances, err := DiscoverT3Instances(userdata, caches, true)
	if err != nil {
		t.Fatalf("DiscoverT3Instances failed: %v", err)
	}
	if len(instances) != 1 || instances[0].InstanceID != "good-oauth" {
		t.Fatalf("expected ONLY good-oauth after skipping env *_API_KEY and *_BASE_URL instances, got %+v", instances)
	}
}

func TestParseT3Cache_InnerOlderUpdatedAtDoesNotOverwriteTopFetchedAt(t *testing.T) {
	raw := `{
	  "instanceId": "china0001-20x",
	  "email": "alice@gmail.com",
	  "fetchedAt": "2026-12-08T15:00:00Z",
	  "data": {
	    "updatedAt": "2026-12-08T09:00:00Z",
	    "pools": {
	      "gemini": {
	        "5h": {
	          "usedPercent": 12.5,
	          "resetAt": "2026-12-08T18:00:00Z"
	        }
	      }
	    }
	  }
	}`

	snap, err := ParseT3CacheBytes([]byte(raw), "china0001-20x", time.Now().UTC())
	if err != nil {
		t.Fatalf("ParseT3CacheBytes failed: %v", err)
	}
	if got := snap.ObservedAt.Format("2006-01-02T15:04:05Z"); got != "2026-12-08T15:00:00Z" {
		t.Fatalf("inner older updatedAt overwrote top-level fetchedAt: got %s, want 2026-12-08T15:00:00Z", got)
	}
	if len(snap.Anchors) != 1 || snap.Anchors[0].ObservedAt != "2026-12-08T15:00:00Z" {
		t.Fatalf("expected anchor ObservedAt 2026-12-08T15:00:00Z, got %+v", snap.Anchors)
	}
}
