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

// ErrSpoolFull indicates the per-group spool has reached MaxSpoolEventsPerGroup (10k)
// so callers must apply backpressure and avoid advancing scan cursors until spool drains.
var ErrSpoolFull = errors.New("spool queue full")

// CorruptSpoolError indicates one or more malformed JSONL lines were encountered while reading
// a spool file, moved to spool/quarantine/, and excluded from the live queue.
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
	mu            sync.Mutex
	spoolDir      string
	corruptCount  atomic.Int64
	quarantineSeq atomic.Int64
}

// NewSpool initializes a durable spool rooted under baseDir/spool.
func NewSpool(baseDir string) (*Spool, error) {
	dir := filepath.Join(baseDir, "spool")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create spool dir %q: %w", dir, err)
	}
	return &Spool{spoolDir: dir}, nil
}

// NewSpoolReadOnly returns a Spool handle rooted under baseDir/spool without creating any directories.
// Callers such as `doctor` use Count / InspectPending for strictly read-only inspection.
func NewSpoolReadOnly(baseDir string) *Spool {
	return &Spool{spoolDir: filepath.Join(baseDir, "spool")}
}

// CorruptLinesQuarantined returns the cumulative count of corrupt JSONL spool lines moved to quarantine.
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
	// MaxSpoolEventsPerGroup caps durable offline queue growth per group with backpressure (ErrSpoolFull).
	MaxSpoolEventsPerGroup = 10000
	// MaxQuarantineLines bounds per-group quarantine JSONL growth (oldest dropped first).
	MaxQuarantineLines = 2000
	// MaxQuarantineFiles caps the number of files retained in spool/quarantine/ via FIFO rotation.
	MaxQuarantineFiles = 5
)

func cleanGroupID(groupID string) (string, error) {
	cleanID := strings.TrimSpace(groupID)
	if cleanID == "" || cleanID == "." || strings.Contains(cleanID, "..") || strings.ContainsAny(cleanID, `/\`) {
		return "", fmt.Errorf("invalid group_id %q", groupID)
	}
	return cleanID, nil
}

func (s *Spool) quarantineDir() string {
	return filepath.Join(s.spoolDir, "quarantine")
}

// FilePath returns the on-disk JSONL file path for groupID.
func (s *Spool) FilePath(groupID string) (string, error) {
	cleanID, err := cleanGroupID(groupID)
	if err != nil {
		return "", err
	}
	return filepath.Join(s.spoolDir, cleanID+".jsonl"), nil
}

// QuarantinePath returns the on-disk permanent-rejection quarantine path for groupID under spool/quarantine/.
func (s *Spool) QuarantinePath(groupID string) (string, error) {
	cleanID, err := cleanGroupID(groupID)
	if err != nil {
		return "", err
	}
	return filepath.Join(s.quarantineDir(), cleanID+".quarantine.jsonl"), nil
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
				oldKey = "unknown"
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

func (s *Spool) nextQuarantineFilePathLocked(prefix, suffix string) string {
	seq := s.quarantineSeq.Add(1)
	ts := time.Now().UTC().UnixNano()
	qName := fmt.Sprintf("%s.%d.%04d.%s", prefix, ts, seq, suffix)
	return filepath.Join(s.quarantineDir(), qName)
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
	qPath := s.nextQuarantineFilePathLocked(cleanID+"."+oldKey, "quarantine.jsonl")
	if err := fsutil.WriteFileAtomic(qPath, raw, 0o600); err != nil {
		return "", fmt.Errorf("write quarantined spool %q: %w", qPath, err)
	}
	_ = s.rotateQuarantineDirLocked(MaxQuarantineFiles)
	// Empty the live spool atomically so no old events remain.
	if err := writeEventsAtomicLocked(spoolPath, nil); err != nil {
		return qPath, fmt.Errorf("clear live spool %q after quarantine: %w", spoolPath, err)
	}
	return qPath, nil
}

// Enqueue durably appends events for groupID, deduplicating by event_id and non-empty StepKey
// against already queued events (keeping the last/latest payload when an existing event is updated).
// When adding new events would exceed MaxSpoolEventsPerGroup (10k), returns ErrSpoolFull backpressure
// without dropping oldest events so scanners do not advance checkpoints until spool drains.
// If corrupt lines were previously present in the spool file, they are quarantined to spool/quarantine/,
// valid existing + new events are durably saved, and a *CorruptSpoolError is returned.
func (s *Spool) Enqueue(groupID string, events []model.UsageEvent) error {
	_, err := s.enqueue(groupID, events, false)
	return err
}

// EnqueueBounded durably appends as many prefix events from events as fit within MaxSpoolEventsPerGroup,
// deduplicating by event_id and non-empty StepKey. Returns the number of prefix events durably accepted
// (including updates to already-queued events). When remaining capacity is exhausted before all events
// fit, it saves the accepted prefix and returns (accepted, ErrSpoolFull).
func (s *Spool) EnqueueBounded(groupID string, events []model.UsageEvent) (int, error) {
	return s.enqueue(groupID, events, true)
}

func (s *Spool) enqueue(groupID string, events []model.UsageEvent, allowPartial bool) (int, error) {
	if len(events) == 0 {
		return 0, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	path, err := s.FilePath(groupID)
	if err != nil {
		return 0, err
	}
	existing, readErr := s.readEventsLocked(path)
	var corruptErr *CorruptSpoolError
	if readErr != nil && !errors.As(readErr, &corruptErr) {
		return 0, readErr
	}

	indexByID := make(map[string]int, len(existing))
	indexByStep := make(map[string]int, len(existing))
	for i, ev := range existing {
		indexByID[ev.EventID] = i
		if ev.StepKey != "" {
			indexByStep[ev.StepKey] = i
		}
	}

	var toAppend []model.UsageEvent
	seenInBatchID := make(map[string]int, len(events))
	seenInBatchStep := make(map[string]int, len(events))
	updated := 0
	accepted := 0
	hitFull := false

	for i, ev := range events {
		if ev.StepKey != "" {
			if idx, ok := indexByStep[ev.StepKey]; ok {
				if existing[idx].EventID != ev.EventID {
					delete(indexByID, existing[idx].EventID)
					indexByID[ev.EventID] = idx
				}
				if existing[idx] != ev {
					existing[idx] = ev
					updated++
				}
				accepted = i + 1
				continue
			}
		}
		if idx, ok := indexByID[ev.EventID]; ok {
			if existing[idx] != ev {
				if existing[idx].StepKey != "" && existing[idx].StepKey != ev.StepKey {
					delete(indexByStep, existing[idx].StepKey)
				}
				existing[idx] = ev
				if ev.StepKey != "" {
					indexByStep[ev.StepKey] = idx
				}
				updated++
			}
			accepted = i + 1
			continue
		}
		if ev.StepKey != "" {
			if batchIdx, dup := seenInBatchStep[ev.StepKey]; dup {
				if toAppend[batchIdx].EventID != ev.EventID {
					delete(seenInBatchID, toAppend[batchIdx].EventID)
					seenInBatchID[ev.EventID] = batchIdx
				}
				toAppend[batchIdx] = ev
				accepted = i + 1
				continue
			}
		}
		if batchIdx, dup := seenInBatchID[ev.EventID]; dup {
			if toAppend[batchIdx].StepKey != "" && toAppend[batchIdx].StepKey != ev.StepKey {
				delete(seenInBatchStep, toAppend[batchIdx].StepKey)
			}
			toAppend[batchIdx] = ev
			if ev.StepKey != "" {
				seenInBatchStep[ev.StepKey] = batchIdx
			}
			accepted = i + 1
			continue
		}
		if allowPartial && len(existing)+len(toAppend) >= MaxSpoolEventsPerGroup {
			hitFull = true
			break
		}
		batchIdx := len(toAppend)
		seenInBatchID[ev.EventID] = batchIdx
		if ev.StepKey != "" {
			seenInBatchStep[ev.StepKey] = batchIdx
		}
		toAppend = append(toAppend, ev)
		accepted = i + 1
	}

	if !allowPartial && len(existing)+len(toAppend) > MaxSpoolEventsPerGroup {
		return 0, fmt.Errorf("%w: group %s (%d/%d queued, +%d new)", ErrSpoolFull, groupID, len(existing), MaxSpoolEventsPerGroup, len(toAppend))
	}

	if len(toAppend) > 0 || updated > 0 {
		existing = append(existing, toAppend...)
		if err := writeEventsAtomicLocked(path, existing); err != nil {
			return 0, err
		}
	}

	if hitFull {
		return accepted, fmt.Errorf("%w: group %s (%d/%d queued)", ErrSpoolFull, groupID, len(existing), MaxSpoolEventsPerGroup)
	}
	return accepted, readErr
}

// Peek returns up to maxCount pending events for groupID whose combined JSON array payload
// fits within maxBytes (if maxBytes > 0). Pass maxCount <= 0 to return all pending events.
func (s *Spool) Peek(groupID string, maxCount int, maxBytes int) ([]model.UsageEvent, error) {
	return s.PeekExcluding(groupID, maxCount, maxBytes, nil)
}

// PeekExcluding returns up to maxCount pending events for groupID (skipping any event_id
// present in excludeIDs) whose combined JSON array payload fits within maxBytes.
// If corrupt lines are detected, they are quarantined to spool/quarantine/ and a *CorruptSpoolError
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

// QuarantineEvents durably appends permanently invalid/oversized events to spool/quarantine/<groupID>.quarantine.jsonl
// with 0600 permissions, keeping spool/quarantine/ capped at MaxQuarantineFiles (5).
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
	if err := fsutil.WriteFileAtomic(qPath, buf.Bytes(), 0o600); err != nil {
		return err
	}
	return s.rotateQuarantineDirLocked(MaxQuarantineFiles)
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

// Count performs a strictly read-only count of valid and corrupt JSONL lines in groupID's spool
// without creating directories, rewriting the spool, or writing quarantine files.
func (s *Spool) Count(groupID string) (validCount int, corruptCount int, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	path, err := s.FilePath(groupID)
	if err != nil {
		return 0, 0, err
	}
	return countEventsReadOnly(path)
}

// InspectPending performs a strictly read-only inspection across all pending spool files,
// returning total valid and corrupt line counts without mutating disk state.
func (s *Spool) InspectPending() (validCount int, corruptCount int, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	entries, err := os.ReadDir(s.spoolDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, 0, nil
		}
		return 0, 0, err
	}
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || !strings.HasSuffix(name, ".jsonl") || strings.Contains(name, ".quarantine.") {
			continue
		}
		v, c, readErr := countEventsReadOnly(filepath.Join(s.spoolDir, name))
		if readErr != nil {
			continue
		}
		validCount += v
		corruptCount += c
	}
	return validCount, corruptCount, nil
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

func countEventsReadOnly(path string) (validCount int, corruptCount int, err error) {
	f, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, 0, nil
		}
		return 0, 0, fmt.Errorf("open spool %q: %w", path, err)
	}
	defer f.Close()

	reader := bufio.NewReaderSize(f, 64*1024)
	for {
		line, readErr := reader.ReadBytes('\n')
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 {
			var rec spoolRecord
			if uErr := json.Unmarshal(trimmed, &rec); uErr == nil && rec.EventID != "" {
				validCount++
			} else {
				corruptCount++
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			return validCount, corruptCount, fmt.Errorf("read spool %q: %w", path, readErr)
		}
	}
	return validCount, corruptCount, nil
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
			var rec spoolRecord
			if uErr := json.Unmarshal(trimmed, &rec); uErr == nil && rec.EventID != "" {
				ev := rec.UsageEvent
				ev.StepKey = rec.StepKey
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
		cleanID := strings.TrimSuffix(filepath.Base(path), ".jsonl")
		if cleanID == "" {
			cleanID = "spool"
		}
		corruptPath := s.nextQuarantineFilePathLocked(cleanID, "corrupt.jsonl")
		if err := appendCorruptLinesAtomicLocked(corruptPath, corruptLines); err != nil {
			return nil, fmt.Errorf("quarantine corrupt spool lines to %q: %w", corruptPath, err)
		}
		_ = s.rotateQuarantineDirLocked(MaxQuarantineFiles)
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

func (s *Spool) rotateQuarantineDirLocked(maxFiles int) error {
	if maxFiles <= 0 {
		return nil
	}
	qDir := s.quarantineDir()
	entries, err := os.ReadDir(qDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	type qFile struct {
		path      string
		name      string
		modTimeNs int64
	}
	var files []qFile
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		if strings.HasPrefix(name, ".agy-fairshare-") && strings.HasSuffix(name, ".tmp") {
			continue
		}
		info, statErr := e.Info()
		if statErr != nil {
			continue
		}
		files = append(files, qFile{
			path:      filepath.Join(qDir, name),
			name:      name,
			modTimeNs: info.ModTime().UnixNano(),
		})
	}
	if len(files) <= maxFiles {
		return nil
	}
	sort.Slice(files, func(i, j int) bool {
		if files[i].modTimeNs != files[j].modTimeNs {
			return files[i].modTimeNs < files[j].modTimeNs
		}
		return files[i].name < files[j].name
	})
	excess := len(files) - maxFiles
	for i := 0; i < excess; i++ {
		_ = os.Remove(files[i].path)
	}
	return nil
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

type spoolRecord struct {
	model.UsageEvent
	StepKey string `json:"step_key,omitempty"`
}

func writeEventsAtomicLocked(path string, events []model.UsageEvent) error {
	var buf bytes.Buffer
	for _, ev := range events {
		rec := spoolRecord{
			UsageEvent: ev,
			StepKey:    ev.StepKey,
		}
		b, err := json.Marshal(rec)
		if err != nil {
			return fmt.Errorf("marshal spool event: %w", err)
		}
		buf.Write(b)
		buf.WriteByte('\n')
	}
	return fsutil.WriteFileAtomic(path, buf.Bytes(), 0o600)
}
