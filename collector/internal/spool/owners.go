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

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
)

// MaxConversationOwners bounds conversation_owners.json size (oldest verified entries evicted first).
const MaxConversationOwners = 5000

// ConversationOwner binds a local transcript conversation to its verified local owner.
// Stored strictly locally in 0600 conversation_owners.json (never uploaded to Hub).
//
// Privacy invariant: Emails are always hashed with SHA-256 ("sha256:<64-hex>") into EmailHash
// before persisting to disk. Legacy plaintext "email" entries are transparently upgraded on load
// and NEVER written back in plaintext.
type ConversationOwner struct {
	Email      string `json:"email,omitempty"`
	EmailHash  string `json:"email_hash,omitempty"`
	GroupID    string `json:"group_id"`
	VerifiedAt string `json:"verified_at"`
}

// EffectiveEmailHash returns the normalized "sha256:<64-hex>" digest for this owner,
// supporting both current EmailHash and legacy in-memory/on-disk plaintext Email.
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
	o.Email = "" // Privacy: never retain or serialize plaintext email.
	o.GroupID = strings.TrimSpace(o.GroupID)
	o.VerifiedAt = strings.TrimSpace(o.VerifiedAt)
	return o
}

// ConversationOwnerStore persists conversation_key -> ConversationOwner atomically with 0600 permissions.
type ConversationOwnerStore struct {
	mu     sync.Mutex
	path   string
	owners map[string]ConversationOwner
}

// NewConversationOwnerStore loads or initializes baseDir/conversation_owners.json.
func NewConversationOwnerStore(baseDir string) (*ConversationOwnerStore, error) {
	path := filepath.Join(baseDir, "conversation_owners.json")
	st := &ConversationOwnerStore{
		path:   path,
		owners: make(map[string]ConversationOwner),
	}
	if err := st.Load(); err != nil {
		return nil, err
	}
	return st, nil
}

// Path returns the conversation_owners.json file path.
func (s *ConversationOwnerStore) Path() string {
	return s.path
}

// Load reloads conversation owners from disk. Missing file is treated as empty.
// Legacy plaintext "email" entries are normalized into SHA-256 EmailHash in memory.
func (s *ConversationOwnerStore) Load() error {
	s.mu.Lock()
	defer s.mu.Unlock()

	raw, err := os.ReadFile(s.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			s.owners = make(map[string]ConversationOwner)
			return nil
		}
		return fmt.Errorf("read conversation owners %q: %w", s.path, err)
	}
	var payload struct {
		Conversations map[string]ConversationOwner `json:"conversations"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return fmt.Errorf("parse conversation owners %q: %w", s.path, err)
	}
	normalized := make(map[string]ConversationOwner, len(payload.Conversations))
	for k, v := range payload.Conversations {
		normalized[k] = sanitizeOwner(v)
	}
	s.owners = normalized
	return nil
}

// Get returns the recorded owner for conversationKey.
func (s *ConversationOwnerStore) Get(conversationKey string) (ConversationOwner, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	o, ok := s.owners[conversationKey]
	return o, ok
}

// Set records or updates the owner for conversationKey in memory, hashing Email into EmailHash.
func (s *ConversationOwnerStore) Set(conversationKey string, owner ConversationOwner) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.owners[conversationKey] = sanitizeOwner(owner)
}

// Save atomically persists conversation_owners.json with 0600 permissions,
// guaranteeing no plaintext emails are written and pruning entries beyond MaxConversationOwners.
func (s *ConversationOwnerStore) Save() error {
	s.mu.Lock()
	defer s.mu.Unlock()

	s.pruneLocked(MaxConversationOwners)

	sanitized := make(map[string]ConversationOwner, len(s.owners))
	for k, v := range s.owners {
		sanitized[k] = sanitizeOwner(v)
	}
	s.owners = sanitized

	payload := struct {
		Conversations map[string]ConversationOwner `json:"conversations"`
	}{
		Conversations: sanitized,
	}
	data, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal conversation owners: %w", err)
	}
	data = append(data, '\n')
	return fsutil.WriteFileAtomic(s.path, data, 0o600)
}

func (s *ConversationOwnerStore) pruneLocked(maxEntries int) {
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
