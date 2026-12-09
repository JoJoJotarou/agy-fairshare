package spool

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
)

const (
	// MaxCheckpointEntries bounds scan.json file checkpoint map size (missing files & oldest mtime pruned).
	MaxCheckpointEntries = 5000
	// MaxConversationOwners bounds scan.json conversation owner map size (oldest verified entries evicted first).
	MaxConversationOwners = 5000
)

// FileCheckpoint records incremental scan progress for a single local transcript.jsonl file,
// including handle-derived FileID and pre-offset TailFingerprint for rotation/overwrite detection.
type FileCheckpoint struct {
	Offset          int64  `json:"offset"`
	Size            int64  `json:"size"`
	ModTimeUnix     int64  `json:"mod_time_unix"`
	FileID          string `json:"file_id,omitempty"`
	TailFingerprint string `json:"tail_fingerprint,omitempty"`
	LastEventTS     string `json:"last_event_ts,omitempty"`
	Blocked         bool   `json:"blocked,omitempty"`
}

// ConversationOwner binds a local transcript conversation to its verified local owner.
// Stored strictly locally in 0600 state/scan.json (never uploaded to Hub).
//
// Privacy invariant: Email is accepted in memory only (json:"-") and always hashed with
// SHA-256 ("sha256:<64-hex>") into EmailHash before persisting to disk.
type ConversationOwner struct {
	Email      string `json:"-"`
	EmailHash  string `json:"email_hash,omitempty"`
	GroupID    string `json:"group_id"`
	VerifiedAt string `json:"verified_at"`
}

// EffectiveEmailHash returns the normalized "sha256:<64-hex>" digest for this owner.
func (o ConversationOwner) EffectiveEmailHash() string {
	if h := model.HashAccountEmail(o.EmailHash); h != "" {
		return h
	}
	return model.HashAccountEmail(o.Email)
}

// MatchesEmail reports whether o belongs to email (accepting either plaintext email or sha256 hash).
func (o ConversationOwner) MatchesEmail(email string) bool {
	got := o.EffectiveEmailHash()
	want := model.HashAccountEmail(email)
	return got != "" && want != "" && got == want
}

func sanitizeOwner(o ConversationOwner) ConversationOwner {
	o.EmailHash = o.EffectiveEmailHash()
	o.Email = ""
	o.GroupID = strings.TrimSpace(o.GroupID)
	o.VerifiedAt = strings.TrimSpace(o.VerifiedAt)
	return o
}

// ScanStore persists incremental file checkpoints, initialized root watermarks,
// and conversation ownership records in baseDir/state/scan.json (0600 atomic write).
type ScanStore struct {
	mu               sync.Mutex
	path             string
	files            map[string]FileCheckpoint
	initializedRoots map[string]string
	owners           map[string]ConversationOwner
}

// NewScanStore loads or initializes baseDir/state/scan.json.
func NewScanStore(baseDir string) (*ScanStore, error) {
	path := filepath.Join(baseDir, "state", "scan.json")
	st := &ScanStore{
		path:             path,
		files:            make(map[string]FileCheckpoint),
		initializedRoots: make(map[string]string),
		owners:           make(map[string]ConversationOwner),
	}
	if err := st.Load(); err != nil {
		return nil, err
	}
	return st, nil
}

// Path returns the state/scan.json file path.
func (s *ScanStore) Path() string {
	return s.path
}

// Load reloads state/scan.json from disk. Missing file is treated as empty.
func (s *ScanStore) Load() error {
	s.mu.Lock()
	defer s.mu.Unlock()

	raw, err := os.ReadFile(s.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			s.files = make(map[string]FileCheckpoint)
			s.initializedRoots = make(map[string]string)
			s.owners = make(map[string]ConversationOwner)
			return nil
		}
		return fmt.Errorf("read scan state %q: %w", s.path, err)
	}
	var payload struct {
		Files            map[string]FileCheckpoint    `json:"files"`
		InitializedRoots map[string]string            `json:"initialized_roots,omitempty"`
		Conversations    map[string]ConversationOwner `json:"conversations,omitempty"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return fmt.Errorf("parse scan state %q: %w", s.path, err)
	}
	if payload.Files == nil {
		payload.Files = make(map[string]FileCheckpoint)
	}
	if payload.InitializedRoots == nil {
		payload.InitializedRoots = make(map[string]string)
	}
	owners := make(map[string]ConversationOwner, len(payload.Conversations))
	for k, v := range payload.Conversations {
		owners[k] = sanitizeOwner(v)
	}
	s.files = payload.Files
	s.initializedRoots = payload.InitializedRoots
	s.owners = owners
	return nil
}

// GetCheckpoint retrieves the checkpoint for filePath.
func (s *ScanStore) GetCheckpoint(filePath string) (FileCheckpoint, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	cp, ok := s.files[filepath.Clean(filePath)]
	return cp, ok
}

// SetCheckpoint updates the in-memory checkpoint for filePath.
func (s *ScanStore) SetCheckpoint(filePath string, cp FileCheckpoint) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.files[filepath.Clean(filePath)] = cp
}

// IsRootInitialized reports whether rootKey has already completed its initial EOF baseline scan.
func (s *ScanStore) IsRootInitialized(rootKey string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.initializedRoots[rootKey]
	return ok
}

// MarkRootInitialized records that rootKey has completed its first baseline scan.
func (s *ScanStore) MarkRootInitialized(rootKey string, at time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.initializedRoots == nil {
		s.initializedRoots = make(map[string]string)
	}
	if at.IsZero() {
		at = time.Now().UTC()
	}
	s.initializedRoots[rootKey] = at.UTC().Format("2006-01-02T15:04:05Z")
}

// GetOwner returns the recorded owner for conversationKey.
func (s *ScanStore) GetOwner(conversationKey string) (ConversationOwner, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	o, ok := s.owners[conversationKey]
	return o, ok
}

// SetOwner records or updates the owner for conversationKey in memory, hashing Email into EmailHash.
func (s *ScanStore) SetOwner(conversationKey string, owner ConversationOwner) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.owners[conversationKey] = sanitizeOwner(owner)
}

// Save atomically persists checkpoints and conversation owners to state/scan.json (0600),
// pruning entries beyond configured caps and guaranteeing no plaintext emails are written.
func (s *ScanStore) Save() error {
	s.mu.Lock()
	defer s.mu.Unlock()

	s.pruneCheckpointsLocked(MaxCheckpointEntries)
	s.pruneOwnersLocked(MaxConversationOwners)

	sanitizedOwners := make(map[string]ConversationOwner, len(s.owners))
	for k, v := range s.owners {
		sanitizedOwners[k] = sanitizeOwner(v)
	}
	s.owners = sanitizedOwners

	payload := struct {
		Files            map[string]FileCheckpoint    `json:"files"`
		InitializedRoots map[string]string            `json:"initialized_roots,omitempty"`
		Conversations    map[string]ConversationOwner `json:"conversations,omitempty"`
	}{
		Files:            s.files,
		InitializedRoots: s.initializedRoots,
		Conversations:    sanitizedOwners,
	}
	data, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal scan state: %w", err)
	}
	data = append(data, '\n')
	return fsutil.WriteFileAtomic(s.path, data, 0o600)
}

func (s *ScanStore) pruneCheckpointsLocked(maxEntries int) {
	if maxEntries <= 0 || len(s.files) <= maxEntries {
		return
	}
	for p := range s.files {
		if _, err := os.Stat(p); errors.Is(err, os.ErrNotExist) {
			delete(s.files, p)
			if len(s.files) <= maxEntries {
				return
			}
		}
	}
	if len(s.files) <= maxEntries {
		return
	}
	type entry struct {
		path  string
		mtime int64
	}
	all := make([]entry, 0, len(s.files))
	for p, cp := range s.files {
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
		delete(s.files, all[i].path)
	}
}

func (s *ScanStore) pruneOwnersLocked(maxEntries int) {
	if maxEntries <= 0 || len(s.owners) <= maxEntries {
		return
	}
	type entry struct {
		key        string
		verifiedAt string
	}
	all := make([]entry, 0, len(s.owners))
	for k, v := range s.owners {
		all = append(all, entry{key: k, verifiedAt: v.VerifiedAt})
	}
	sort.Slice(all, func(i, j int) bool {
		if all[i].verifiedAt != all[j].verifiedAt {
			return all[i].verifiedAt < all[j].verifiedAt
		}
		return all[i].key < all[j].key
	})
	excess := len(all) - maxEntries
	for i := 0; i < excess; i++ {
		delete(s.owners, all[i].key)
	}
}
