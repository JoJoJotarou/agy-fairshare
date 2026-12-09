package spool

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
)

// CorruptSpoolError indicates one or more malformed JSONL lines were encountered while reading
// a spool file, moved to <spool>.corrupt, and excluded from the live queue.
type CorruptSpoolError struct {
	Path        string
	CorruptPath string
	Count       int
}

func (e *CorruptSpoolError) Error() string {
	return fmt.Sprintf("quarantined %d corrupt spool line(s) from %q to %q", e.Count, e.Path, e.CorruptPath)
}

// QuarantinedEvent records a permanently rejected or oversized event moved out of the live queue.
type QuarantinedEvent struct {
	Event         model.UsageEvent `json:"event"`
	ErrorCode     string           `json:"error_code"`
	Message       string           `json:"message"`
	QuarantinedAt string           `json:"quarantined_at"`
}

// SpoolOwnerMeta binds a group's live spool file to a specific enrollment identity
// (hub_origin | group_id | user_id) so re-enrollment cannot leak old events under new credentials.
type SpoolOwnerMeta struct {
	EnrollmentKey string `json:"enrollment_key"`
	HubOrigin     string `json:"hub_origin"`
	GroupID       string `json:"group_id"`
	UserID        string `json:"user_id"`
}

// Spool is a pure-Go, zero-CGO durable per-group JSONL event queue.
// All files are written atomically with 0600 permissions so offline events survive restarts.
type Spool struct {
	mu           sync.Mutex
	spoolDir     string
	corruptCount atomic.Int64
}

// NewSpool initializes a durable spool rooted under baseDir/spool.
func NewSpool(baseDir string) (*Spool, error) {
	dir := filepath.Join(baseDir, "spool")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create spool dir %q: %w", dir, err)
	}
	return &Spool{spoolDir: dir}, nil
}

// CorruptLinesQuarantined returns the cumulative count of corrupt JSONL spool lines moved to .corrupt.
func (s *Spool) CorruptLinesQuarantined() int64 {
	if s == nil {
		return 0
	}
	return s.corruptCount.Load()
}

// EnrollmentKey computes a 16-hex-char fingerprint of (canonical_hub_origin | group_id | user_id).
func EnrollmentKey(hubURL, groupID, userID string) string {
	origin := canonicalHubOrigin(hubURL)
	payload := fmt.Sprintf("%s|%s|%s", origin, strings.TrimSpace(groupID), strings.TrimSpace(userID))
	sum := sha256.Sum256([]byte(payload))
	return hex.EncodeToString(sum[:])[:16]
}

func canonicalHubOrigin(rawURL string) string {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Host == "" {
		return strings.ToLower(strings.TrimRight(strings.TrimSpace(rawURL), "/"))
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Hostname())
	port := u.Port()
	if port == "" {
		switch scheme {
		case "https":
			port = "443"
		case "http":
			port = "80"
		}
	}
	if port != "" {
		return fmt.Sprintf("%s://%s:%s", scheme, host, port)
	}
	return fmt.Sprintf("%s://%s", scheme, host)
}

const (
	// MaxSpoolEventsPerGroup bounds durable offline queue growth per group (oldest dropped first).
	MaxSpoolEventsPerGroup = 10000
	// MaxQuarantineLines bounds per-group quarantine JSONL growth (oldest dropped first).
	MaxQuarantineLines = 2000
	// MaxCheckpointEntries bounds checkpoints.json map size (missing files & oldest mtime pruned).
	MaxCheckpointEntries = 5000
)

func cleanGroupID(groupID string) (string, error) {
	cleanID := strings.TrimSpace(groupID)
	if cleanID == "" || cleanID == "." || strings.Contains(cleanID, "..") || strings.ContainsAny(cleanID, `/\`) {
		return "", fmt.Errorf("invalid group_id %q", groupID)
	}
	return cleanID, nil
}

// FilePath returns the on-disk JSONL file path for groupID.
func (s *Spool) FilePath(groupID string) (string, error) {
	cleanID, err := cleanGroupID(groupID)
	if err != nil {
		return "", err
	}
	return filepath.Join(s.spoolDir, cleanID+".jsonl"), nil
}

// QuarantinePath returns the on-disk permanent-rejection quarantine path for groupID.
func (s *Spool) QuarantinePath(groupID string) (string, error) {
	cleanID, err := cleanGroupID(groupID)
	if err != nil {
		return "", err
	}
	return filepath.Join(s.spoolDir, cleanID+".quarantine"), nil
}

func (s *Spool) metaPath(groupID string) (string, error) {
	cleanID, err := cleanGroupID(groupID)
	if err != nil {
		return "", err
	}
	return filepath.Join(s.spoolDir, cleanID+".meta.json"), nil
}

// EnsureEnrollment verifies that groupID's spool belongs to (hubURL, groupID, userID).
// If the spool previously belonged to a DIFFERENT enrollment (different hub_url or user_id),
// the old spool file is quarantined instead of being uploaded under the new credential.
func (s *Spool) EnsureEnrollment(groupID, hubURL, userID string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.ensureEnrollmentLocked(groupID, hubURL, userID, false)
}

// QuarantineIfEnrollmentChanged is invoked during re-enrollment when a group binding already existed.
// If hub_url or user_id changed (or existing metadata mismatches), any existing live spool file
// for groupID is quarantined before activating the new enrollment metadata.
func (s *Spool) QuarantineIfEnrollmentChanged(groupID, prevHubURL, prevUserID, newHubURL, newUserID string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	prevKey := EnrollmentKey(prevHubURL, groupID, prevUserID)
	newKey := EnrollmentKey(newHubURL, groupID, newUserID)
	forceQuarantine := (prevHubURL != "" || prevUserID != "") && prevKey != newKey
	return s.ensureEnrollmentLocked(groupID, newHubURL, newUserID, forceQuarantine)
}

func (s *Spool) ensureEnrollmentLocked(groupID, hubURL, userID string, forceQuarantine bool) (string, error) {
	spoolPath, err := s.FilePath(groupID)
	if err != nil {
		return "", err
	}
	metaPath, err := s.metaPath(groupID)
	if err != nil {
		return "", err
	}

	wantKey := EnrollmentKey(hubURL, groupID, userID)
	wantMeta := SpoolOwnerMeta{
		EnrollmentKey: wantKey,
		HubOrigin:     canonicalHubOrigin(hubURL),
		GroupID:       strings.TrimSpace(groupID),
		UserID:        strings.TrimSpace(userID),
	}

	var existingMeta SpoolOwnerMeta
	hasMeta := false
	if raw, err := os.ReadFile(metaPath); err == nil {
		if json.Unmarshal(raw, &existingMeta) == nil && existingMeta.EnrollmentKey != "" {
			hasMeta = true
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("read spool meta %q: %w", metaPath, err)
	}

	var quarantinedPath string
	mismatch := (hasMeta && existingMeta.EnrollmentKey != wantKey) || forceQuarantine
	if mismatch {
		if st, err := os.Stat(spoolPath); err == nil && st.Size() > 0 {
			oldKey := existingMeta.EnrollmentKey
			if oldKey == "" {
				oldKey = "legacy"
			}
			qPath, qErr := s.quarantineSpoolFileLocked(spoolPath, groupID, oldKey)
			if qErr != nil {
				return "", qErr
			}
			quarantinedPath = qPath
		}
	}

	if !hasMeta || existingMeta.EnrollmentKey != wantKey || existingMeta.HubOrigin != wantMeta.HubOrigin || existingMeta.UserID != wantMeta.UserID {
		data, err := json.MarshalIndent(wantMeta, "", "  ")
		if err != nil {
			return quarantinedPath, fmt.Errorf("marshal spool meta: %w", err)
		}
		data = append(data, '\n')
		if err := fsutil.WriteFileAtomic(metaPath, data, 0o600); err != nil {
			return quarantinedPath, fmt.Errorf("write spool meta: %w", err)
		}
	}
	return quarantinedPath, nil
}

func (s *Spool) quarantineSpoolFileLocked(spoolPath, groupID, oldKey string) (string, error) {
	cleanID, err := cleanGroupID(groupID)
	if err != nil {
		return "", err
	}
	raw, err := os.ReadFile(spoolPath)
	if err != nil {
		return "", fmt.Errorf("read old spool %q for quarantine: %w", spoolPath, err)
	}
	qName := fmt.Sprintf("%s.%s.quarantine.jsonl", cleanID, oldKey)
	qPath := filepath.Join(s.spoolDir, qName)
	if _, err := os.Stat(qPath); err == nil {
		qName = fmt.Sprintf("%s.%s.%d.quarantine.jsonl", cleanID, oldKey, time.Now().UTC().UnixNano())
		qPath = filepath.Join(s.spoolDir, qName)
	}
	if err := fsutil.WriteFileAtomic(qPath, raw, 0o600); err != nil {
		return "", fmt.Errorf("write quarantined spool %q: %w", qPath, err)
	}
	// Empty the live spool atomically so no old events remain.
	if err := writeEventsAtomicLocked(spoolPath, nil); err != nil {
		return qPath, fmt.Errorf("clear live spool %q after quarantine: %w", spoolPath, err)
	}
	return qPath, nil
}

// Enqueue durably appends events for groupID, deduplicating by event_id against already queued events.
// If corrupt lines were previously present in the spool file, they are quarantined to <spool>.corrupt,
// valid existing + new events are durably saved, and a *CorruptSpoolError is returned so callers
// can surface the metric/error.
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
	existing, readErr := s.readEventsLocked(path)
	var corruptErr *CorruptSpoolError
	if readErr != nil && !errors.As(readErr, &corruptErr) {
		return readErr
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
		return readErr
	}
	if len(existing) > MaxSpoolEventsPerGroup {
		existing = existing[len(existing)-MaxSpoolEventsPerGroup:]
	}
	if err := writeEventsAtomicLocked(path, existing); err != nil {
		return err
	}
	return readErr
}

// Peek returns up to maxCount pending events for groupID whose combined JSON array payload
// fits within maxBytes (if maxBytes > 0). Pass maxCount <= 0 to return all pending events.
func (s *Spool) Peek(groupID string, maxCount int, maxBytes int) ([]model.UsageEvent, error) {
	return s.PeekExcluding(groupID, maxCount, maxBytes, nil)
}

// PeekExcluding returns up to maxCount pending events for groupID (skipping any event_id
// present in excludeIDs) whose combined JSON array payload fits within maxBytes.
// If corrupt lines are detected, they are quarantined to <spool>.corrupt and a *CorruptSpoolError
// is returned alongside the valid peeked events.
func (s *Spool) PeekExcluding(groupID string, maxCount int, maxBytes int, excludeIDs map[string]struct{}) ([]model.UsageEvent, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	path, err := s.FilePath(groupID)
	if err != nil {
		return nil, err
	}
	all, readErr := s.readEventsLocked(path)
	var corruptErr *CorruptSpoolError
	if readErr != nil && !errors.As(readErr, &corruptErr) {
		return nil, readErr
	}
	if len(all) == 0 {
		return nil, readErr
	}

	candidates := all
	if len(excludeIDs) > 0 {
		candidates = make([]model.UsageEvent, 0, len(all))
		for _, ev := range all {
			if _, skip := excludeIDs[ev.EventID]; skip {
				continue
			}
			candidates = append(candidates, ev)
		}
		if len(candidates) == 0 {
			return nil, readErr
		}
	}

	limit := len(candidates)
	if maxCount > 0 && maxCount < limit {
		limit = maxCount
	}

	if maxBytes <= 0 {
		out := make([]model.UsageEvent, limit)
		copy(out, candidates[:limit])
		return out, readErr
	}

	out := make([]model.UsageEvent, 0, limit)
	usedBytes := 2 // "[]"
	for i := 0; i < limit; i++ {
		b, err := json.Marshal(candidates[i])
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
		out = append(out, candidates[i])
		usedBytes += extra
	}
	return out, readErr
}

// AckIDs removes ONLY events whose event_id is present in ids from groupID's spool and
// atomically rewrites the file. Unrelated or newly-enqueued events are NEVER deleted!
func (s *Spool) AckIDs(groupID string, ids map[string]struct{}) error {
	if len(ids) == 0 {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	path, err := s.FilePath(groupID)
	if err != nil {
		return err
	}
	all, readErr := s.readEventsLocked(path)
	var corruptErr *CorruptSpoolError
	if readErr != nil && !errors.As(readErr, &corruptErr) {
		return readErr
	}
	if len(all) == 0 {
		return readErr
	}

	remaining := make([]model.UsageEvent, 0, len(all))
	removed := 0
	for _, ev := range all {
		if _, ok := ids[ev.EventID]; ok {
			removed++
			continue
		}
		remaining = append(remaining, ev)
	}
	if removed == 0 {
		return readErr
	}
	if err := writeEventsAtomicLocked(path, remaining); err != nil {
		return err
	}
	return readErr
}

// QuarantineEvents durably appends permanently invalid/oversized events to <groupID>.quarantine
// with 0600 permissions.
func (s *Spool) QuarantineEvents(groupID string, items []QuarantinedEvent) error {
	if len(items) == 0 {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	qPath, err := s.QuarantinePath(groupID)
	if err != nil {
		return err
	}

	var lines [][]byte
	if existing, err := os.ReadFile(qPath); err == nil {
		for _, line := range bytes.Split(existing, []byte{'\n'}) {
			trimmed := bytes.TrimSpace(line)
			if len(trimmed) > 0 {
				cp := make([]byte, len(trimmed))
				copy(cp, trimmed)
				lines = append(lines, cp)
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("read quarantine file %q: %w", qPath, err)
	}

	for _, item := range items {
		b, err := json.Marshal(item)
		if err != nil {
			return fmt.Errorf("marshal quarantined event: %w", err)
		}
		lines = append(lines, b)
	}
	if len(lines) > MaxQuarantineLines {
		lines = lines[len(lines)-MaxQuarantineLines:]
	}

	var buf bytes.Buffer
	for _, l := range lines {
		buf.Write(l)
		buf.WriteByte('\n')
	}
	return fsutil.WriteFileAtomic(qPath, buf.Bytes(), 0o600)
}

// Len returns the number of queued events for groupID.
func (s *Spool) Len(groupID string) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	path, err := s.FilePath(groupID)
	if err != nil {
		return 0, err
	}
	all, readErr := s.readEventsLocked(path)
	var corruptErr *CorruptSpoolError
	if readErr != nil && !errors.As(readErr, &corruptErr) {
		return 0, readErr
	}
	return len(all), readErr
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
		name := e.Name()
		if e.IsDir() || !strings.HasSuffix(name, ".jsonl") || strings.Contains(name, ".quarantine.") {
			continue
		}
		gid := strings.TrimSuffix(name, ".jsonl")
		evs, readErr := s.readEventsLocked(filepath.Join(s.spoolDir, name))
		var corruptErr *CorruptSpoolError
		if readErr != nil && !errors.As(readErr, &corruptErr) {
			continue
		}
		if len(evs) == 0 {
			continue
		}
		groups = append(groups, gid)
	}
	sort.Strings(groups)
	return groups, nil
}

func (s *Spool) readEventsLocked(path string) ([]model.UsageEvent, error) {
	f, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, fmt.Errorf("open spool %q: %w", path, err)
	}

	var events []model.UsageEvent
	var corruptLines [][]byte
	reader := bufio.NewReaderSize(f, 64*1024)
	for {
		line, readErr := reader.ReadBytes('\n')
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 {
			var ev model.UsageEvent
			if uErr := json.Unmarshal(trimmed, &ev); uErr == nil && ev.EventID != "" {
				events = append(events, ev)
			} else {
				cp := make([]byte, len(trimmed))
				copy(cp, trimmed)
				corruptLines = append(corruptLines, cp)
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			_ = f.Close()
			return nil, fmt.Errorf("read spool %q: %w", path, readErr)
		}
	}
	_ = f.Close()

	if len(corruptLines) > 0 {
		corruptPath := path + ".corrupt"
		if err := appendCorruptLinesAtomicLocked(corruptPath, corruptLines); err != nil {
			return nil, fmt.Errorf("quarantine corrupt spool lines to %q: %w", corruptPath, err)
		}
		if err := writeEventsAtomicLocked(path, events); err != nil {
			return nil, fmt.Errorf("rewrite cleaned spool %q: %w", path, err)
		}
		s.corruptCount.Add(int64(len(corruptLines)))
		return events, &CorruptSpoolError{
			Path:        path,
			CorruptPath: corruptPath,
			Count:       len(corruptLines),
		}
	}

	return events, nil
}

func appendCorruptLinesAtomicLocked(corruptPath string, lines [][]byte) error {
	var buf bytes.Buffer
	if existing, err := os.ReadFile(corruptPath); err == nil {
		buf.Write(existing)
		if len(existing) > 0 && existing[len(existing)-1] != '\n' {
			buf.WriteByte('\n')
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	for _, line := range lines {
		buf.Write(line)
		buf.WriteByte('\n')
	}
	return fsutil.WriteFileAtomic(corruptPath, buf.Bytes(), 0o600)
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

// FileCheckpoint records incremental scan progress for a single local transcript.jsonl file,
// including handle-derived FileID and pre-offset TailFingerprint for rotation/overwrite detection.
type FileCheckpoint struct {
	Offset          int64  `json:"offset"`
	Size            int64  `json:"size"`
	ModTimeUnix     int64  `json:"mod_time_unix"`
	FileID          string `json:"file_id,omitempty"`
	TailFingerprint string `json:"tail_fingerprint,omitempty"`
	LastEventTS     string `json:"last_event_ts,omitempty"`
}

// CheckpointStore persists per-file byte offsets and initialized root watermarks atomically with 0600 permissions.
type CheckpointStore struct {
	mu               sync.Mutex
	path             string
	files            map[string]FileCheckpoint
	initializedRoots map[string]string
}

// NewCheckpointStore loads (or initializes) a CheckpointStore at baseDir/checkpoints.json.
func NewCheckpointStore(baseDir string) (*CheckpointStore, error) {
	path := filepath.Join(baseDir, "checkpoints.json")
	cs := &CheckpointStore{
		path:             path,
		files:            make(map[string]FileCheckpoint),
		initializedRoots: make(map[string]string),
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
			c.initializedRoots = make(map[string]string)
			return nil
		}
		return fmt.Errorf("read checkpoints %q: %w", c.path, err)
	}
	var payload struct {
		Files            map[string]FileCheckpoint `json:"files"`
		InitializedRoots map[string]string         `json:"initialized_roots,omitempty"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return fmt.Errorf("parse checkpoints %q: %w", c.path, err)
	}
	if payload.Files == nil {
		payload.Files = make(map[string]FileCheckpoint)
	}
	if payload.InitializedRoots == nil {
		payload.InitializedRoots = make(map[string]string)
	}
	c.files = payload.Files
	c.initializedRoots = payload.InitializedRoots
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

// IsRootInitialized reports whether rootKey has already completed its initial EOF baseline scan.
func (c *CheckpointStore) IsRootInitialized(rootKey string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	_, ok := c.initializedRoots[rootKey]
	return ok
}

// MarkRootInitialized records that rootKey has completed its first baseline scan.
func (c *CheckpointStore) MarkRootInitialized(rootKey string, at time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.initializedRoots == nil {
		c.initializedRoots = make(map[string]string)
	}
	if at.IsZero() {
		at = time.Now().UTC()
	}
	c.initializedRoots[rootKey] = at.UTC().Format("2006-01-02T15:04:05Z")
}

// Save atomically persists all checkpoints to disk with 0600 permissions,
// pruning entries beyond MaxCheckpointEntries (removed files first, then oldest mtime).
func (c *CheckpointStore) Save() error {
	c.mu.Lock()
	defer c.mu.Unlock()

	c.pruneLocked(MaxCheckpointEntries)

	payload := struct {
		Files            map[string]FileCheckpoint `json:"files"`
		InitializedRoots map[string]string         `json:"initialized_roots,omitempty"`
	}{
		Files:            c.files,
		InitializedRoots: c.initializedRoots,
	}
	data, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal checkpoints: %w", err)
	}
	data = append(data, '\n')
	return fsutil.WriteFileAtomic(c.path, data, 0o600)
}

func (c *CheckpointStore) pruneLocked(maxEntries int) {
	if maxEntries <= 0 || len(c.files) <= maxEntries {
		return
	}
	// 1. Drop entries whose transcript file no longer exists on disk.
	for p := range c.files {
		if _, err := os.Stat(p); errors.Is(err, os.ErrNotExist) {
			delete(c.files, p)
			if len(c.files) <= maxEntries {
				return
			}
		}
	}
	if len(c.files) <= maxEntries {
		return
	}
	// 2. Evict oldest entries by ModTimeUnix (tie-break lexicographically by path).
	type entry struct {
		path  string
		mtime int64
	}
	all := make([]entry, 0, len(c.files))
	for p, cp := range c.files {
		all = append(all, entry{path: p, mtime: cp.ModTimeUnix})
	}
	sort.Slice(all, func(i, j int) bool {
		if all[i].mtime != all[j].mtime {
			return all[i].mtime < all[j].mtime
		}
		return all[i].path < all[j].path
	})
	excess := len(all) - maxEntries
	for i := 0; i < excess; i++ {
		delete(c.files, all[i].path)
	}
}
