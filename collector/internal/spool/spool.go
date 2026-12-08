package spool

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
)

// Spool is a pure-Go, zero-CGO durable per-group JSONL event queue.
// All files are written atomically with 0600 permissions so offline events survive restarts.
type Spool struct {
	mu       sync.Mutex
	spoolDir string
}

// NewSpool initializes a durable spool rooted under baseDir/spool.
func NewSpool(baseDir string) (*Spool, error) {
	dir := filepath.Join(baseDir, "spool")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create spool dir %q: %w", dir, err)
	}
	return &Spool{spoolDir: dir}, nil
}

// FilePath returns the on-disk JSONL file path for groupID.
func (s *Spool) FilePath(groupID string) (string, error) {
	cleanID := strings.TrimSpace(groupID)
	if cleanID == "" || strings.ContainsAny(cleanID, `/\..`) {
		return "", fmt.Errorf("invalid group_id %q", groupID)
	}
	return filepath.Join(s.spoolDir, cleanID+".jsonl"), nil
}

// Enqueue durably appends events for groupID, deduplicating by event_id against already queued events.
func (s *Spool) Enqueue(groupID string, events []model.UsageEvent) error {
	if len(events) == 0 {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	path, err := s.FilePath(groupID)
	if err != nil {
		return err
	}
	existing, err := readEventsLocked(path)
	if err != nil {
		return err
	}

	seen := make(map[string]struct{}, len(existing)+len(events))
	for _, ev := range existing {
		seen[ev.EventID] = struct{}{}
	}

	added := 0
	for _, ev := range events {
		if _, dup := seen[ev.EventID]; dup {
			continue
		}
		seen[ev.EventID] = struct{}{}
		existing = append(existing, ev)
		added++
	}
	if added == 0 {
		return nil
	}
	return writeEventsAtomicLocked(path, existing)
}

// Peek returns up to maxCount pending events for groupID whose combined JSON array payload
// fits within maxBytes (if maxBytes > 0). Pass maxCount <= 0 to return all pending events.
func (s *Spool) Peek(groupID string, maxCount int, maxBytes int) ([]model.UsageEvent, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	path, err := s.FilePath(groupID)
	if err != nil {
		return nil, err
	}
	all, err := readEventsLocked(path)
	if err != nil {
		return nil, err
	}
	if len(all) == 0 {
		return nil, nil
	}

	limit := len(all)
	if maxCount > 0 && maxCount < limit {
		limit = maxCount
	}

	if maxBytes <= 0 {
		out := make([]model.UsageEvent, limit)
		copy(out, all[:limit])
		return out, nil
	}

	out := make([]model.UsageEvent, 0, limit)
	usedBytes := 2 // "[]"
	for i := 0; i < limit; i++ {
		b, err := json.Marshal(all[i])
		if err != nil {
			continue
		}
		extra := len(b)
		if len(out) > 0 {
			extra++ // comma
		}
		if len(out) > 0 && usedBytes+extra > maxBytes {
			break
		}
		out = append(out, all[i])
		usedBytes += extra
	}
	return out, nil
}

// Ack removes the first count events from groupID's spool and atomically rewrites the file.
func (s *Spool) Ack(groupID string, count int) error {
	if count <= 0 {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	path, err := s.FilePath(groupID)
	if err != nil {
		return err
	}
	all, err := readEventsLocked(path)
	if err != nil {
		return err
	}
	if len(all) == 0 {
		return nil
	}
	if count >= len(all) {
		return writeEventsAtomicLocked(path, nil)
	}
	return writeEventsAtomicLocked(path, all[count:])
}

// Len returns the number of queued events for groupID.
func (s *Spool) Len(groupID string) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	path, err := s.FilePath(groupID)
	if err != nil {
		return 0, err
	}
	all, err := readEventsLocked(path)
	if err != nil {
		return 0, err
	}
	return len(all), nil
}

// PendingGroups lists all group IDs that currently have at least one pending event on disk.
func (s *Spool) PendingGroups() ([]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	entries, err := os.ReadDir(s.spoolDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	var groups []string
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".jsonl") {
			continue
		}
		gid := strings.TrimSuffix(e.Name(), ".jsonl")
		evs, err := readEventsLocked(filepath.Join(s.spoolDir, e.Name()))
		if err != nil || len(evs) == 0 {
			continue
		}
		groups = append(groups, gid)
	}
	sort.Strings(groups)
	return groups, nil
}

func readEventsLocked(path string) ([]model.UsageEvent, error) {
	f, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, fmt.Errorf("open spool %q: %w", path, err)
	}
	defer f.Close()

	var events []model.UsageEvent
	reader := bufio.NewReaderSize(f, 64*1024)
	for {
		line, err := reader.ReadBytes('\n')
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 {
			var ev model.UsageEvent
			if uErr := json.Unmarshal(trimmed, &ev); uErr == nil && ev.EventID != "" {
				events = append(events, ev)
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return nil, fmt.Errorf("read spool %q: %w", path, err)
		}
	}
	return events, nil
}

func writeEventsAtomicLocked(path string, events []model.UsageEvent) error {
	var buf bytes.Buffer
	for _, ev := range events {
		b, err := json.Marshal(ev)
		if err != nil {
			return fmt.Errorf("marshal spool event: %w", err)
		}
		buf.Write(b)
		buf.WriteByte('\n')
	}
	return fsutil.WriteFileAtomic(path, buf.Bytes(), 0o600)
}

// FileCheckpoint records incremental scan progress for a single local transcript.jsonl file.
type FileCheckpoint struct {
	Offset      int64  `json:"offset"`
	Size        int64  `json:"size"`
	ModTimeUnix int64  `json:"mod_time_unix"`
	LastEventTS string `json:"last_event_ts,omitempty"`
}

// CheckpointStore persists per-file byte offsets atomically with 0600 permissions.
type CheckpointStore struct {
	mu    sync.Mutex
	path  string
	files map[string]FileCheckpoint
}

// NewCheckpointStore loads (or initializes) a CheckpointStore at baseDir/checkpoints.json.
func NewCheckpointStore(baseDir string) (*CheckpointStore, error) {
	path := filepath.Join(baseDir, "checkpoints.json")
	cs := &CheckpointStore{
		path:  path,
		files: make(map[string]FileCheckpoint),
	}
	if err := cs.Load(); err != nil {
		return nil, err
	}
	return cs, nil
}

// Path returns the checkpoints.json file path.
func (c *CheckpointStore) Path() string {
	return c.path
}

// Load reloads checkpoints from disk. Missing file is treated as empty.
func (c *CheckpointStore) Load() error {
	c.mu.Lock()
	defer c.mu.Unlock()

	raw, err := os.ReadFile(c.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			c.files = make(map[string]FileCheckpoint)
			return nil
		}
		return fmt.Errorf("read checkpoints %q: %w", c.path, err)
	}
	var payload struct {
		Files map[string]FileCheckpoint `json:"files"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return fmt.Errorf("parse checkpoints %q: %w", c.path, err)
	}
	if payload.Files == nil {
		payload.Files = make(map[string]FileCheckpoint)
	}
	c.files = payload.Files
	return nil
}

// Get retrieves the checkpoint for filePath.
func (c *CheckpointStore) Get(filePath string) (FileCheckpoint, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	cp, ok := c.files[filepath.Clean(filePath)]
	return cp, ok
}

// Set updates the in-memory checkpoint for filePath.
func (c *CheckpointStore) Set(filePath string, cp FileCheckpoint) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.files[filepath.Clean(filePath)] = cp
}

// Save atomically persists all checkpoints to disk with 0600 permissions.
func (c *CheckpointStore) Save() error {
	c.mu.Lock()
	defer c.mu.Unlock()

	payload := struct {
		Files map[string]FileCheckpoint `json:"files"`
	}{
		Files: c.files,
	}
	data, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal checkpoints: %w", err)
	}
	data = append(data, '\n')
	return fsutil.WriteFileAtomic(c.path, data, 0o600)
}
