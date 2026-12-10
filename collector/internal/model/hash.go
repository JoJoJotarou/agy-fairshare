package model

import (
	"crypto/sha256"
	"encoding/hex"
	"sort"
	"strings"
)

const accountHashPrefix = "sha256:"

// IsAccountEmailHash reports whether s is already a canonical "sha256:<64-hex>" account hash.
func IsAccountEmailHash(s string) bool {
	norm := strings.ToLower(strings.TrimSpace(s))
	if !strings.HasPrefix(norm, accountHashPrefix) {
		return false
	}
	hexPart := strings.TrimPrefix(norm, accountHashPrefix)
	if len(hexPart) != 64 {
		return false
	}
	for i := 0; i < len(hexPart); i++ {
		c := hexPart[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

// HashAccountEmail returns a deterministic local-only "sha256:<hex>" digest for an email address
// so on-disk marker files never store plaintext Google emails. Empty input returns "".
// Already-hashed inputs ("sha256:<64-hex>") are normalized and returned as-is.
func HashAccountEmail(email string) string {
	norm := strings.ToLower(strings.TrimSpace(email))
	if norm == "" {
		return ""
	}
	if IsAccountEmailHash(norm) {
		return norm
	}
	sum := sha256.Sum256([]byte(norm))
	return accountHashPrefix + hex.EncodeToString(sum[:])
}

// DeterministicBatchID computes a deterministic, content-addressed batch_id
// ("b_<first 32 hex chars of sha256(sorted event_ids joined by \n)>") for an ingest chunk.
func DeterministicBatchID(events []UsageEvent) string {
	if len(events) == 0 {
		return ""
	}
	ids := make([]string, len(events))
	for i, ev := range events {
		ids[i] = ev.EventID
	}
	sort.Strings(ids)
	sum := sha256.Sum256([]byte(strings.Join(ids, "\n")))
	return "b_" + hex.EncodeToString(sum[:])[:32]
}
