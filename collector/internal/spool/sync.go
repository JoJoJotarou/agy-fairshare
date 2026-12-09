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

const syncLockFilename = "sync.lock"

// SyncStore persists per-group confirmed live logs_flushed_until watermarks
// and persistent HTTP 401 revocations in baseDir/state/sync.json (0600 atomic write).
type SyncStore struct {
	mu         sync.Mutex
	path       string
	lockPath   string
	watermarks map[string]string
	revoked    map[string]RevokedEntry
}

// TokenHash returns the lowercase SHA-256 hex digest of a device token.
func TokenHash(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// NewSyncStore loads or initializes baseDir/state/sync.json.
func NewSyncStore(baseDir string) (*SyncStore, error) {
	path := filepath.Join(baseDir, "state", "sync.json")
	st := &SyncStore{
		path:       path,
		lockPath:   filepath.Join(baseDir, "state", ".locks", syncLockFilename),
		watermarks: make(map[string]string),
		revoked:    make(map[string]RevokedEntry),
	}
	if err := st.Load(); err != nil {
		return nil, err
	}
	return st, nil
}

// Path returns the state/sync.json file path.
func (s *SyncStore) Path() string {
	return s.path
}

// Load reloads state/sync.json from disk. Missing file is treated as empty.
func (s *SyncStore) Load() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.loadLocked()
}

func (s *SyncStore) loadLocked() error {
	raw, err := os.ReadFile(s.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			s.watermarks = make(map[string]string)
			s.revoked = make(map[string]RevokedEntry)
			return nil
		}
		return fmt.Errorf("read sync state %q: %w", s.path, err)
	}
	var payload struct {
		LogsFlushedUntil map[string]string       `json:"logs_flushed_until"`
		Revoked          map[string]RevokedEntry `json:"revoked"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return fmt.Errorf("parse sync state %q: %w", s.path, err)
	}
	if payload.LogsFlushedUntil == nil {
		payload.LogsFlushedUntil = make(map[string]string)
	}
	if payload.Revoked == nil {
		payload.Revoked = make(map[string]RevokedEntry)
	}
	s.watermarks = payload.LogsFlushedUntil
	s.revoked = payload.Revoked
	return nil
}

// GetWatermark retrieves the last confirmed live logs_flushed_until watermark for groupID.
func (s *SyncStore) GetWatermark(groupID string) (time.Time, bool) {
	if s == nil {
		return time.Time{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	raw, ok := s.watermarks[groupID]
	if !ok || raw == "" {
		return time.Time{}, false
	}
	ts, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil {
		return time.Time{}, false
	}
	return ts.UTC(), true
}

// SetWatermark persists a confirmed live logs_flushed_until watermark for groupID
// under a cross-process file lock so concurrent processes never clobber updates.
func (s *SyncStore) SetWatermark(groupID string, ts time.Time) error {
	if s == nil || ts.IsZero() {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	return fsutil.WithFileLock(s.lockPath, func() error {
		if err := s.loadLocked(); err != nil {
			return err
		}
		s.watermarks[groupID] = ts.UTC().Format("2006-01-02T15:04:05Z")
		return s.saveLocked()
	})
}

// IsRevoked returns true iff groupID is recorded as revoked for the exact current device token.
func (s *SyncStore) IsRevoked(groupID, token string) bool {
	if s == nil || token == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	ent, ok := s.revoked[groupID]
	if !ok {
		return false
	}
	return ent.TokenSHA256 == TokenHash(token)
}

// HasRevokedEntry reports whether groupID has any stored revocation record.
func (s *SyncStore) HasRevokedEntry(groupID string) bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.revoked[groupID]
	return ok
}

// MarkRevoked persists revocation for (groupID, sha256(token)) atomically with 0600 permissions
// under a cross-process file lock.
func (s *SyncStore) MarkRevoked(groupID, token string, at time.Time) error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	if at.IsZero() {
		at = time.Now().UTC()
	}
	return fsutil.WithFileLock(s.lockPath, func() error {
		if err := s.loadLocked(); err != nil {
			return err
		}
		s.revoked[groupID] = RevokedEntry{
			TokenSHA256: TokenHash(token),
			RevokedAt:   at.UTC().Format("2006-01-02T15:04:05Z"),
		}
		return s.saveLocked()
	})
}

// ClearRevoked removes any stored revocation entry for groupID and persists if changed
// under a cross-process file lock.
func (s *SyncStore) ClearRevoked(groupID string) error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	return fsutil.WithFileLock(s.lockPath, func() error {
		if err := s.loadLocked(); err != nil {
			return err
		}
		if _, ok := s.revoked[groupID]; !ok {
			return nil
		}
		delete(s.revoked, groupID)
		return s.saveLocked()
	})
}

func (s *SyncStore) saveLocked() error {
	payload := struct {
		LogsFlushedUntil map[string]string       `json:"logs_flushed_until"`
		Revoked          map[string]RevokedEntry `json:"revoked"`
	}{
		LogsFlushedUntil: s.watermarks,
		Revoked:          s.revoked,
	}
	data, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal sync state: %w", err)
	}
	data = append(data, '\n')
	return fsutil.WriteFileAtomic(s.path, data, 0o600)
}
