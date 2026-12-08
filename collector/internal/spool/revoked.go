package spool

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
)

// RevokedEntry records a persistent HTTP 401 revocation bound to a specific token hash.
type RevokedEntry struct {
	TokenSHA256 string `json:"token_sha256"`
	RevokedAt   string `json:"revoked_at"`
}

// RevocationStore persists revoked enrollments in baseDir/revoked.json (0600 atomic write).
// Because entries are keyed by (group_id, sha256(device_token)), re-enrollment with a new
// device token automatically clears the stale revocation without manual cleanup.
type RevocationStore struct {
	mu      sync.Mutex
	path    string
	entries map[string]RevokedEntry
}

// TokenHash returns the lowercase SHA-256 hex digest of a device token.
func TokenHash(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// NewRevocationStore loads or initializes baseDir/revoked.json.
func NewRevocationStore(baseDir string) (*RevocationStore, error) {
	path := filepath.Join(baseDir, "revoked.json")
	st := &RevocationStore{
		path:    path,
		entries: make(map[string]RevokedEntry),
	}
	if err := st.Load(); err != nil {
		return nil, err
	}
	return st, nil
}

// Path returns the revoked.json file path.
func (r *RevocationStore) Path() string {
	return r.path
}

// Load reloads revoked.json from disk. Missing file is treated as empty.
func (r *RevocationStore) Load() error {
	r.mu.Lock()
	defer r.mu.Unlock()

	raw, err := os.ReadFile(r.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			r.entries = make(map[string]RevokedEntry)
			return nil
		}
		return fmt.Errorf("read revoked store %q: %w", r.path, err)
	}
	var payload struct {
		Revoked map[string]RevokedEntry `json:"revoked"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return fmt.Errorf("parse revoked store %q: %w", r.path, err)
	}
	if payload.Revoked == nil {
		payload.Revoked = make(map[string]RevokedEntry)
	}
	r.entries = payload.Revoked
	return nil
}

// IsRevoked returns true iff groupID is recorded as revoked for the exact current device token.
func (r *RevocationStore) IsRevoked(groupID, token string) bool {
	if r == nil || token == "" {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	ent, ok := r.entries[groupID]
	if !ok {
		return false
	}
	return ent.TokenSHA256 == TokenHash(token)
}

// HasEntry reports whether groupID has any stored revocation record.
func (r *RevocationStore) HasEntry(groupID string) bool {
	if r == nil {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	_, ok := r.entries[groupID]
	return ok
}

// MarkRevoked persists revocation for (groupID, sha256(token)) atomically with 0600 permissions.
func (r *RevocationStore) MarkRevoked(groupID, token string, at time.Time) error {
	r.mu.Lock()
	defer r.mu.Unlock()

	if at.IsZero() {
		at = time.Now().UTC()
	}
	r.entries[groupID] = RevokedEntry{
		TokenSHA256: TokenHash(token),
		RevokedAt:   at.UTC().Format("2006-01-02T15:04:05Z"),
	}
	return r.saveLocked()
}

// Clear removes any stored revocation entry for groupID and persists if changed.
func (r *RevocationStore) Clear(groupID string) error {
	r.mu.Lock()
	defer r.mu.Unlock()

	if _, ok := r.entries[groupID]; !ok {
		return nil
	}
	delete(r.entries, groupID)
	return r.saveLocked()
}

func (r *RevocationStore) saveLocked() error {
	payload := struct {
		Revoked map[string]RevokedEntry `json:"revoked"`
	}{
		Revoked: r.entries,
	}
	data, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal revoked store: %w", err)
	}
	data = append(data, '\n')
	return fsutil.WriteFileAtomic(r.path, data, 0o600)
}
