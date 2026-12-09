package identity

import (
	"strings"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
)

// Router deterministically routes local usage events and quota anchors to the
// single matching family group binding, or returns nil to drop unmatched / personal / GCP ToS events.
type Router struct {
	groups []compiledGroup
}

type compiledGroup struct {
	binding        config.GroupBinding
	emails         map[string]struct{}
	emailHashes    map[string]struct{}
	t3Instances    map[string]struct{}
	trustedClients map[string]struct{}
}

// NewRouter constructs a deterministic multi-group Router preserving the order of groups.
func NewRouter(groups []config.GroupBinding) *Router {
	compiled := make([]compiledGroup, 0, len(groups))
	for _, g := range groups {
		cg := compiledGroup{
			binding:        g,
			emails:         make(map[string]struct{}, len(g.AccountFilter.FamilyEmails)),
			emailHashes:    make(map[string]struct{}, len(g.AccountFilter.FamilyEmails)),
			t3Instances:    make(map[string]struct{}, len(g.AccountFilter.T3Instances)),
			trustedClients: make(map[string]struct{}, len(g.AccountFilter.TrustedClients)),
		}
		for _, e := range g.AccountFilter.FamilyEmails {
			norm := strings.ToLower(strings.TrimSpace(e))
			if norm != "" {
				cg.emails[norm] = struct{}{}
				if h := model.HashAccountEmail(norm); h != "" {
					cg.emailHashes[h] = struct{}{}
				}
			}
		}
		for _, inst := range g.AccountFilter.T3Instances {
			norm := strings.TrimSpace(inst)
			if norm != "" {
				cg.t3Instances[norm] = struct{}{}
			}
		}
		for _, tc := range g.AccountFilter.TrustedClients {
			norm := strings.ToLower(strings.TrimSpace(tc))
			if norm != "" {
				cg.trustedClients[norm] = struct{}{}
			}
		}
		compiled = append(compiled, cg)
	}
	return &Router{groups: compiled}
}

// Route matches (clientApp, accountEmail, t3InstanceID, isGcpTos) to a GroupBinding,
// or returns nil if the event must be silently dropped locally.
func (r *Router) Route(clientApp, accountEmail, t3InstanceID string, isGcpTos bool) *config.GroupBinding {
	g, _ := r.RouteVerified(clientApp, accountEmail, t3InstanceID, isGcpTos)
	return g
}

// RouteVerified returns both the matched GroupBinding and whether the account was
// explicitly verified against a group's local allowlist (family_emails, t3_instances,
// or trusted_clients). Calibration anchors MUST only be submitted when verified == true.
//
// Security invariant (P1-12):
//   - When accountEmail is known (non-empty), it MUST match a group's family_emails allowlist.
//     A known non-family/personal email is NEVER overridden by t3_instances or trusted_clients!
//   - Instance-only routing via t3_instances applies ONLY when accountEmail is unknown ("").
//   - Trusted-client routing via trusted_clients applies ONLY when both accountEmail and t3InstanceID
//     are unknown ("") and only one enabled group trusts that clientApp.
func (r *Router) RouteVerified(clientApp, accountEmail, t3InstanceID string, isGcpTos bool) (*config.GroupBinding, bool) {
	if r == nil || len(r.groups) == 0 {
		return nil, false
	}

	normEmail := strings.ToLower(strings.TrimSpace(accountEmail))
	normInst := strings.TrimSpace(t3InstanceID)
	normClientApp := strings.ToLower(strings.TrimSpace(clientApp))

	// 1. When an explicit account email is known, it takes strict precedence over t3_instances and trusted_clients.
	if normEmail != "" {
		for i := range r.groups {
			cg := &r.groups[i]
			if !cg.binding.AccountFilter.Enabled {
				continue
			}
			if cg.hasEmail(normEmail) {
				if isGcpTos && cg.binding.AccountFilter.IgnoreGcpTosAccounts {
					return nil, false
				}
				// Prevent cross-group leakage if the T3 instance explicitly belongs to a different group.
				if normInst != "" && !cg.hasInstance(normInst) && r.instanceBelongsToOtherGroup(normInst, i) {
					return nil, false
				}
				b := cg.binding
				return &b, true
			}
		}
		// Known email did NOT match any enabled group's family_emails -> reject unless a single
		// group explicitly disabled account filtering altogether.
		if len(r.groups) == 1 && !r.groups[0].binding.AccountFilter.Enabled {
			cg := &r.groups[0]
			if isGcpTos && cg.binding.AccountFilter.IgnoreGcpTosAccounts {
				return nil, false
			}
			b := cg.binding
			return &b, false
		}
		return nil, false
	}

	// 2. Instance-only routing applies ONLY when accountEmail is unknown ("").
	if normInst != "" {
		for i := range r.groups {
			cg := &r.groups[i]
			if !cg.binding.AccountFilter.Enabled {
				continue
			}
			if cg.hasInstance(normInst) {
				if isGcpTos && cg.binding.AccountFilter.IgnoreGcpTosAccounts {
					return nil, false
				}
				b := cg.binding
				return &b, true
			}
		}
	}

	// 3. Single-account trusted client routing applies ONLY when both accountEmail and t3InstanceID are unknown ("").
	if normInst == "" && normClientApp != "" {
		var matched *compiledGroup
		ambiguous := false
		for i := range r.groups {
			cg := &r.groups[i]
			if !cg.binding.AccountFilter.Enabled {
				continue
			}
			if cg.hasTrustedClient(normClientApp) {
				if matched != nil {
					ambiguous = true
					break
				}
				matched = cg
			}
		}
		if ambiguous {
			return nil, false
		}
		if matched != nil {
			if isGcpTos && matched.binding.AccountFilter.IgnoreGcpTosAccounts {
				return nil, false
			}
			b := matched.binding
			return &b, true
		}
	}

	// 4. Fallback ONLY when a single group explicitly disables account filtering and is not GCP ToS blocked.
	// Verified remains false so unverified anchors are never submitted.
	if len(r.groups) == 1 && !r.groups[0].binding.AccountFilter.Enabled {
		cg := &r.groups[0]
		if isGcpTos && cg.binding.AccountFilter.IgnoreGcpTosAccounts {
			return nil, false
		}
		b := cg.binding
		return &b, false
	}

	return nil, false
}

func (cg *compiledGroup) hasEmail(normEmail string) bool {
	if _, ok := cg.emails[normEmail]; ok {
		return true
	}
	_, ok := cg.emailHashes[normEmail]
	return ok
}

func (cg *compiledGroup) hasInstance(normInst string) bool {
	_, ok := cg.t3Instances[normInst]
	return ok
}

func (cg *compiledGroup) hasTrustedClient(normClientApp string) bool {
	_, ok := cg.trustedClients[normClientApp]
	return ok
}

func (r *Router) instanceBelongsToOtherGroup(normInst string, excludeIdx int) bool {
	for i := range r.groups {
		if i == excludeIdx {
			continue
		}
		if r.groups[i].hasInstance(normInst) {
			return true
		}
	}
	return false
}
