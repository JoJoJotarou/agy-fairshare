package spool

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
)

const (
	maxBackfillRecords    = 100
	backfillsLockFilename = "backfills.lock"
)

// BackfillRecord stores local metadata for a completed manual backfill run so the user
// can inspect history (`backfill --list`) and undo mistakes (`backfill --rollback <id>`).
// Stored strictly locally in 0600 backfills.json (never uploaded to Hub).
type BackfillRecord struct {
	BackfillID     string   `json:"backfill_id"`
	GroupID        string   `json:"group_id"`
	BindingKey     string   `json:"binding_key,omitempty"`
	HubURL         string   `json:"hub_url"`
	Since          string   `json:"since"`
	Until          string   `json:"until,omitempty"`
	Sources        []string `json:"sources,omitempty"`
	OwnedOnly      bool     `json:"owned_only,omitempty"`
	MatchedEvents  int      `json:"matched_events"`
	AcceptedCount  int      `json:"accepted_count"`
	DuplicateCount int      `json:"duplicate_count"`
	IgnoredCount   int      `json:"ignored_count"`
	RejectedCount  int      `json:"rejected_count"`
	CreatedAt      string   `json:"created_at"`
	RolledBackAt   string   `json:"rolled_back_at,omitempty"`
	DeletedCount   int      `json:"deleted_count,omitempty"`
}

// BackfillStore persists recent manual backfill runs atomically with 0600 permissions.
type BackfillStore struct {
	mu       sync.Mutex
	path     string
	lockPath string
	records  []BackfillRecord
}

// NewBackfillStore loads or initializes baseDir/state/backfills.json.
func NewBackfillStore(baseDir string) (*BackfillStore, error) {
	path := filepath.Join(baseDir, "state", "backfills.json")
	st := &BackfillStore{
		path:     path,
		lockPath: filepath.Join(baseDir, "state", ".locks", backfillsLockFilename),
		records:  []BackfillRecord{},
	}
	if err := st.Load(); err != nil {
		return nil, err
	}
	return st, nil
}

// Path returns the backfills.json file path.
func (s *BackfillStore) Path() string {
	return s.path
}

// Load reloads backfill history from disk. Missing file is treated as empty.
func (s *BackfillStore) Load() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.loadLocked()
}

func (s *BackfillStore) loadLocked() error {
	raw, err := os.ReadFile(s.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			s.records = []BackfillRecord{}
			return nil
		}
		return fmt.Errorf("read backfill history %q: %w", s.path, err)
	}
	var payload struct {
		Backfills []BackfillRecord `json:"backfills"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return fmt.Errorf("parse backfill history %q: %w", s.path, err)
	}
	if payload.Backfills == nil {
		payload.Backfills = []BackfillRecord{}
	}
	s.records = payload.Backfills
	return nil
}

// Record acquires a dedicated short-lived cross-process lock, reloads the latest history from disk,
// prepends a new BackfillRecord (newest first, capped at maxBackfillRecords), and saves atomically.
func (s *BackfillStore) Record(rec BackfillRecord) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	lock, err := fsutil.AcquireLock(s.lockPath)
	if err != nil {
		return fmt.Errorf("acquire backfill history lock: %w", err)
	}
	defer func() { _ = lock.Release() }()

	if err := s.loadLocked(); err != nil {
		return err
	}

	out := make([]BackfillRecord, 0, len(s.records)+1)
	out = append(out, rec)
	for _, existing := range s.records {
		if existing.BackfillID == rec.BackfillID {
			continue
		}
		out = append(out, existing)
		if len(out) >= maxBackfillRecords {
			break
		}
	}
	s.records = out
	return s.saveLocked()
}

// Find returns a copy of the BackfillRecord matching backfillID, if present.
func (s *BackfillStore) Find(backfillID string) (BackfillRecord, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()

	want := strings.TrimSpace(backfillID)
	for _, r := range s.records {
		if r.BackfillID == want {
			return r, true
		}
	}
	return BackfillRecord{}, false
}

// List returns stored backfill records (newest first), optionally filtered by groupID or bindingKey.
func (s *BackfillStore) List(groupFilter string) []BackfillRecord {
	s.mu.Lock()
	defer s.mu.Unlock()

	want := strings.TrimSpace(groupFilter)
	out := make([]BackfillRecord, 0, len(s.records))
	for _, r := range s.records {
		if want != "" && r.GroupID != want && r.BindingKey != want {
			continue
		}
		out = append(out, r)
	}
	return out
}

// MarkRolledBack acquires a dedicated short-lived cross-process lock, reloads the latest history,
// updates an existing local record as rolled back, and saves atomically.
// Returns (true, nil) if found and updated, (false, nil) if not tracked locally.
func (s *BackfillStore) MarkRolledBack(backfillID string, at time.Time, deletedCount int) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	lock, err := fsutil.AcquireLock(s.lockPath)
	if err != nil {
		return false, fmt.Errorf("acquire backfill history lock: %w", err)
	}
	defer func() { _ = lock.Release() }()

	if err := s.loadLocked(); err != nil {
		return false, err
	}

	want := strings.TrimSpace(backfillID)
	if at.IsZero() {
		at = time.Now().UTC()
	}
	ts := at.UTC().Format("2006-01-02T15:04:05Z")
	for i := range s.records {
		if s.records[i].BackfillID == want {
			s.records[i].RolledBackAt = ts
			s.records[i].DeletedCount = deletedCount
			if err := s.saveLocked(); err != nil {
				return true, err
			}
			return true, nil
		}
	}
	return false, nil
}

func (s *BackfillStore) saveLocked() error {
	payload := struct {
		Backfills []BackfillRecord `json:"backfills"`
	}{
		Backfills: s.records,
	}
	data, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal backfill history: %w", err)
	}
	data = append(data, '\n')
	return fsutil.WriteFileAtomic(s.path, data, 0o600)
}
