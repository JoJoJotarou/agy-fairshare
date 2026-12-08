package spool

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
)

// ConversationOwner binds a local transcript conversation to its verified local owner.
// Stored strictly locally in 0600 conversation_owners.json (never uploaded to Hub).
type ConversationOwner struct {
	Email      string `json:"email,omitempty"`
	GroupID    string `json:"group_id"`
	VerifiedAt string `json:"verified_at"`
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
	if payload.Conversations == nil {
		payload.Conversations = make(map[string]ConversationOwner)
	}
	s.owners = payload.Conversations
	return nil
}

// Get returns the recorded owner for conversationKey.
func (s *ConversationOwnerStore) Get(conversationKey string) (ConversationOwner, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	o, ok := s.owners[conversationKey]
	return o, ok
}

// Set records or updates the owner for conversationKey in memory.
func (s *ConversationOwnerStore) Set(conversationKey string, owner ConversationOwner) {
	s.mu.Lock()
	defer s.mu.Unlock()
	owner.Email = strings.ToLower(strings.TrimSpace(owner.Email))
	owner.GroupID = strings.TrimSpace(owner.GroupID)
	s.owners[conversationKey] = owner
}

// Save atomically persists conversation_owners.json with 0600 permissions.
func (s *ConversationOwnerStore) Save() error {
	s.mu.Lock()
	defer s.mu.Unlock()

	payload := struct {
		Conversations map[string]ConversationOwner `json:"conversations"`
	}{
		Conversations: s.owners,
	}
	data, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal conversation owners: %w", err)
	}
	data = append(data, '\n')
	return fsutil.WriteFileAtomic(s.path, data, 0o600)
}
