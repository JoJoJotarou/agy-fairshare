package router

import (
	"testing"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
)

func testGroups() []config.GroupBinding {
	return []config.GroupBinding{
		{
			GroupID:  "home-ultra",
			HubURL:   "https://hub.example.workers.dev",
			UserID:   "alice",
			DeviceID: "alice-mbp",
			AccountFilter: config.AccountFilter{
				Enabled:              true,
				FamilyEmails:         []string{"alice@gmail.com", "bob@gmail.com"},
				T3Instances:          []string{"china0001-20x"},
				IgnoreGcpTosAccounts: true,
			},
		},
		{
			GroupID:  "friends-pro",
			HubURL:   "https://hub.example.workers.dev",
			UserID:   "alice",
			DeviceID: "alice-mbp-pro",
			AccountFilter: config.AccountFilter{
				Enabled:              true,
				FamilyEmails:         []string{"alice-pro@gmail.com"},
				T3Instances:          []string{"friends-pro-1x"},
				IgnoreGcpTosAccounts: true,
			},
		},
	}
}

func TestMultiGroupRouting(t *testing.T) {
	r := New(testGroups())

	// Case-insensitive email match -> home-ultra
	got, verified := r.RouteVerified("antigravity-app", "ALICE@GMAIL.COM", "", false)
	if got == nil || got.GroupID != "home-ultra" || !verified {
		t.Fatalf("expected home-ultra verified, got=%v verified=%v", got, verified)
	}

	// Second group email match -> friends-pro
	got, verified = r.RouteVerified("antigravity-cli", "  Alice-Pro@Gmail.com ", "", false)
	if got == nil || got.GroupID != "friends-pro" || !verified {
		t.Fatalf("expected friends-pro verified, got=%v verified=%v", got, verified)
	}

	// T3 instance match without email -> home-ultra
	got, verified = r.RouteVerified("t3-code", "", "china0001-20x", false)
	if got == nil || got.GroupID != "home-ultra" || !verified {
		t.Fatalf("expected home-ultra via t3 instance, got=%v verified=%v", got, verified)
	}

	// T3 instance match -> friends-pro
	got, verified = r.RouteVerified("t3-code", "", "friends-pro-1x", false)
	if got == nil || got.GroupID != "friends-pro" || !verified {
		t.Fatalf("expected friends-pro via t3 instance, got=%v verified=%v", got, verified)
	}

	// T3 instance not in allowlist, matches by family email
	got, verified = r.RouteVerified("t3-code", "bob@gmail.com", "unlisted-instance", false)
	if got == nil || got.GroupID != "home-ultra" || !verified {
		t.Fatalf("expected email match to home-ultra, got=%v verified=%v", got, verified)
	}
}

func TestPersonalAccountDropped_EvenWhenT3InstanceAllowlisted(t *testing.T) {
	r := New(testGroups())

	if got := r.Route("antigravity-app", "personal-work@company.com", "", false); got != nil {
		t.Fatalf("expected personal account to be dropped, got %s", got.GroupID)
	}
	if got := r.Route("t3-code", "personal@gmail.com", "my-personal-t3", false); got != nil {
		t.Fatalf("expected unmatched T3 account to be dropped, got %s", got.GroupID)
	}
	// P1-12: Known personal email MUST NOT be overridden by an allowlisted T3 instance ID!
	if got, verified := r.RouteVerified("t3-code", "personal@gmail.com", "china0001-20x", false); got != nil || verified {
		t.Fatalf("expected personal email to override allowlisted t3_instance and be dropped, got=%v verified=%v", got, verified)
	}
	if got := r.Route("antigravity-cli", "", "", false); got != nil {
		t.Fatalf("expected empty identity to be dropped, got %s", got.GroupID)
	}
}

func TestGcpTosAccountDropped(t *testing.T) {
	r := New(testGroups())

	// Even if email is in allowlist, isGcpTos=true with ignore_gcp_tos_accounts=true MUST drop.
	if got := r.Route("antigravity-app", "alice@gmail.com", "", true); got != nil {
		t.Fatalf("expected GCP ToS account to be dropped, got %s", got.GroupID)
	}
	// Even if T3 instance is in allowlist, isGcpTos=true MUST drop.
	if got := r.Route("t3-code", "", "china0001-20x", true); got != nil {
		t.Fatalf("expected GCP ToS T3 account to be dropped, got %s", got.GroupID)
	}

	// If a group explicitly sets ignore_gcp_tos_accounts=false, allow routing.
	groups := testGroups()
	groups[0].AccountFilter.IgnoreGcpTosAccounts = false
	r2 := New(groups)
	got, verified := r2.RouteVerified("antigravity-app", "alice@gmail.com", "", true)
	if got == nil || got.GroupID != "home-ultra" || !verified {
		t.Fatalf("expected routing when ignore_gcp_tos_accounts=false, got=%v verified=%v", got, verified)
	}
}

func TestNoCrossGroupLeakage(t *testing.T) {
	r := New(testGroups())

	// If T3 instance belongs to home-ultra but email explicitly belongs to friends-pro, drop instead of leaking!
	if got := r.Route("t3-code", "alice-pro@gmail.com", "china0001-20x", false); got != nil {
		t.Fatalf("expected conflicting group identity to be dropped, got %s", got.GroupID)
	}
}

func TestRouteVerified_AccountEmailHash(t *testing.T) {
	r := New(testGroups())

	aliceHash := model.HashAccountEmail("ALICE@Gmail.com")
	personalHash := model.HashAccountEmail("personal@gmail.com")

	got, verified := r.RouteVerified("antigravity-app", aliceHash, "", false)
	if got == nil || got.GroupID != "home-ultra" || !verified {
		t.Fatalf("expected hashed alice email to match home-ultra, got=%v verified=%v", got, verified)
	}
	// GCP ToS flag still drops hashed family email when IgnoreGcpTosAccounts=true.
	if got, verified := r.RouteVerified("antigravity-app", aliceHash, "", true); got != nil || verified {
		t.Fatalf("expected hashed alice email with GCP ToS to be dropped, got=%v verified=%v", got, verified)
	}
	// Hashed personal email drops cleanly.
	if got, verified := r.RouteVerified("antigravity-app", personalHash, "", false); got != nil || verified {
		t.Fatalf("expected hashed personal email to be dropped, got=%v verified=%v", got, verified)
	}
}
