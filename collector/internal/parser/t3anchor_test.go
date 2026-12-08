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
	// Duplicate (gemini, 5h) must be deduplicated!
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

func TestDiscoverT3Instances_SkipsProxyAndAPIKey(t *testing.T) {
	dir := t.TempDir()
	userdata := filepath.Join(dir, "userdata")
	caches := filepath.Join(dir, "caches")
	if err := os.MkdirAll(userdata, 0o755); err != nil {
		t.Fatal(err)
	}

	settings := `{
	  "providerInstances": {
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
		t.Fatalf("expected only china0001-20x, got %+v", instances)
	}
}
