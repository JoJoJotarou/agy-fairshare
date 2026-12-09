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
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
)

const (
	turnAccountsFilename     = "turn-accounts.jsonl"
	turnAccountsLockFilename = "turn-accounts.lock"
	maxTurnAccountsBytes     = 2 << 20 // 2 MiB compaction trigger
	maxTurnAccountsPaths     = 2000    // keep at most 2000 most-recent transcript paths on compaction
	maxTurnAccountsTotal     = 10000   // compaction trigger by total line count

	// TurnAccountNone and TurnAccountUntrusted are explicit cutoff markers recorded when
	// no verified/family account is active so subsequent turns never stick to a prior family account.
	TurnAccountNone      = "none"
	TurnAccountUntrusted = "untrusted"
)

// IsNoneAccountMarker reports whether accountHash is an explicit cutoff sentinel ("none" or "untrusted").
func IsNoneAccountMarker(accountHash string) bool {
	norm := strings.ToLower(strings.TrimSpace(accountHash))
	return norm == TurnAccountNone || norm == TurnAccountUntrusted
}

// TurnAccountMarker records the local active account at a transcript byte offset
// captured by the PreInvocation hook right before a model turn executes.
//
// Privacy invariant: Path and Account are accepted in memory by RecordIfChanged and
// immediately converted into irreversible SHA-256 digests (PathHash, AccountHash).
// Raw transcript file paths and plaintext email addresses are NEVER serialized to disk.
type TurnAccountMarker struct {
	Path        string `json:"-"`
	Account     string `json:"-"`
	PathHash    string `json:"path_hash"`
	Offset      int64  `json:"offset"`
	Step        int    `json:"step,omitempty"`
	AccountHash string `json:"account_hash"`
	Client      string `json:"client,omitempty"`
	IsGcpTos    bool   `json:"gcp_tos,omitempty"`
	TrustedCLI  bool   `json:"trusted_cli,omitempty"`
	BindingID   string `json:"binding_id,omitempty"`
	TS          string `json:"ts"`
}

// NormalizeTurnClient maps client app names to short turn-account marker labels
// ("agy-app", "agy-ide", "agy-cli", "t3-code").
func NormalizeTurnClient(clientApp string) string {
	switch strings.ToLower(strings.TrimSpace(clientApp)) {
	case "antigravity-app", "agy-app":
		return "agy-app"
	case "antigravity-ide", "agy-ide":
		return "agy-ide"
	case "antigravity-cli", "agy-cli":
		return "agy-cli"
	case "t3-code":
		return "t3-code"
	default:
		return strings.ToLower(strings.TrimSpace(clientApp))
	}
}

// CanonicalClientApp maps short turn-account marker labels back to canonical client_app values
// ("antigravity-app", "antigravity-ide", "antigravity-cli", "t3-code").
func CanonicalClientApp(client string) string {
	switch strings.ToLower(strings.TrimSpace(client)) {
	case "agy-app", "antigravity-app":
		return "antigravity-app"
	case "agy-ide", "antigravity-ide":
		return "antigravity-ide"
	case "agy-cli", "antigravity-cli":
		return "antigravity-cli"
	case "t3-code":
		return "t3-code"
	default:
		return strings.ToLower(strings.TrimSpace(client))
	}
}

// TurnAccountStore persists append-only per-turn account markers in baseDir/state/turn-accounts.jsonl (0600),
// storing only SHA-256 digests of canonical transcript paths and account emails, with bounded compaction.
type TurnAccountStore struct {
	mu          sync.Mutex
	path        string
	lockPath    string
	markers     map[string][]TurnAccountMarker // keyed by PathHash; stores ONLY the latest generation (non-decreasing Offset)
	lineCount   int
	lastSize    int64
	lastModTime time.Time
	hasStat     bool
}

// NewTurnAccountStore loads or initializes baseDir/state/turn-accounts.jsonl.
// A missing file is treated as an empty store; malformed lines are ignored gracefully.
func NewTurnAccountStore(baseDir string) (*TurnAccountStore, error) {
	st := &TurnAccountStore{
		path:     filepath.Join(baseDir, "state", turnAccountsFilename),
		lockPath: filepath.Join(baseDir, "state", ".locks", turnAccountsLockFilename),
		markers:  make(map[string][]TurnAccountMarker),
	}
	if err := st.Reload(); err != nil {
		return nil, err
	}
	return st, nil
}

// Path returns the turn-accounts.jsonl file path.
func (s *TurnAccountStore) Path() string {
	return s.path
}

// Reload refreshes in-memory markers if turn-accounts.jsonl changed on disk.
// If size and modTime are unchanged, Reload skips re-reading; if missing, it resets to empty.
func (s *TurnAccountStore) Reload() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.reloadLocked()
}

func (s *TurnAccountStore) reloadLocked() error {
	st, err := os.Stat(s.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			s.markers = make(map[string][]TurnAccountMarker)
			s.lineCount = 0
			s.lastSize = 0
			s.lastModTime = time.Time{}
			s.hasStat = false
			return nil
		}
		return fmt.Errorf("stat turn accounts %q: %w", s.path, err)
	}

	if s.hasStat && st.Size() == s.lastSize && st.ModTime().Equal(s.lastModTime) {
		return nil
	}

	f, err := os.Open(s.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			s.markers = make(map[string][]TurnAccountMarker)
			s.lineCount = 0
			s.lastSize = 0
			s.lastModTime = time.Time{}
			s.hasStat = false
			return nil
		}
		return fmt.Errorf("open turn accounts %q: %w", s.path, err)
	}
	defer f.Close()

	// Stat the opened handle before reading so concurrent appends during read trigger a reload next call.
	openStat, err := f.Stat()
	if err != nil {
		return fmt.Errorf("stat opened turn accounts %q: %w", s.path, err)
	}

	next := make(map[string][]TurnAccountMarker)
	lines := 0
	reader := bufio.NewReaderSize(f, 64*1024)
	for {
		lineBytes, readErr := reader.ReadBytes('\n')
		if len(lineBytes) > 0 {
			trimmed := bytes.TrimSpace(lineBytes)
			if len(trimmed) > 0 {
				var m TurnAccountMarker
				if err := json.Unmarshal(trimmed, &m); err == nil {
					m.PathHash = strings.ToLower(strings.TrimSpace(m.PathHash))
					m.AccountHash = strings.ToLower(strings.TrimSpace(m.AccountHash))
					m.Client = NormalizeTurnClient(m.Client)
					m.BindingID = strings.TrimSpace(m.BindingID)
					// Never accept empty-account markers unless explicit GCP ToS or trusted-CLI boundary.
					if m.PathHash != "" && (m.AccountHash != "" || m.IsGcpTos || m.TrustedCLI) {
						lines++
						appendGenerationMarker(next, m)
					}
				}
			}
		}
		if readErr != nil {
			if readErr == io.EOF {
				break
			}
			return fmt.Errorf("read turn accounts %q: %w", s.path, readErr)
		}
	}

	s.markers = next
	s.lineCount = lines
	s.lastSize = openStat.Size()
	s.lastModTime = openStat.ModTime()
	s.hasStat = true
	return nil
}

// appendGenerationMarker keeps only the active (latest) monotonic-offset generation per PathHash.
func appendGenerationMarker(byPath map[string][]TurnAccountMarker, m TurnAccountMarker) {
	existing := byPath[m.PathHash]
	if len(existing) > 0 && m.Offset < existing[len(existing)-1].Offset {
		// Transcript was truncated or recreated -> start a fresh generation.
		byPath[m.PathHash] = []TurnAccountMarker{m}
		return
	}
	byPath[m.PathHash] = append(existing, m)
}

// RecordNone appends an explicit "none" cutoff marker at offset for transcriptPath when the
// current state differs from "none" (or offset wrapped backwards), preventing subsequent turns
// from sticking to a preceding family account marker.
func (s *TurnAccountStore) RecordNone(transcriptPath string, offset int64, step int, ts string) (bool, error) {
	return s.RecordNoneForClient(transcriptPath, offset, step, "", ts)
}

// RecordNoneForClient is like RecordNone and also records the normalized client type.
func (s *TurnAccountStore) RecordNoneForClient(transcriptPath string, offset int64, step int, client, ts string) (bool, error) {
	return s.RecordIfChanged(TurnAccountMarker{
		Path:        transcriptPath,
		Offset:      offset,
		Step:        step,
		AccountHash: TurnAccountNone,
		Client:      client,
		TS:          ts,
	})
}

// RecordIfChanged reloads the latest disk state under a short cross-process lock and appends a
// hashed marker (or explicit "none"/"untrusted" cutoff sentinel) only when the account/gcp_tos/client
// state changed or the transcript offset wrapped backwards (truncation).
// Empty-account markers (no Account/AccountHash and !IsGcpTos) are ignored.
// Compaction is intentionally deferred to CompactIfNeeded() so synchronous hook paths stay O(1) append-only.
func (s *TurnAccountStore) RecordIfChanged(m TurnAccountMarker) (bool, error) {
	if strings.TrimSpace(m.PathHash) == "" {
		m.PathHash = HashMarkerPath(m.Path)
	} else {
		m.PathHash = strings.ToLower(strings.TrimSpace(m.PathHash))
	}
	switch {
	case IsNoneAccountMarker(m.Account):
		m.AccountHash = strings.ToLower(strings.TrimSpace(m.Account))
	case IsNoneAccountMarker(m.AccountHash):
		m.AccountHash = strings.ToLower(strings.TrimSpace(m.AccountHash))
	case strings.TrimSpace(m.AccountHash) == "":
		m.AccountHash = model.HashAccountEmail(m.Account)
	default:
		m.AccountHash = model.HashAccountEmail(m.AccountHash)
	}
	m.Client = NormalizeTurnClient(m.Client)
	m.BindingID = strings.TrimSpace(m.BindingID)
	m.Path = ""
	m.Account = ""

	if m.PathHash == "" || (m.AccountHash == "" && !m.IsGcpTos && !m.TrustedCLI) {
		return false, nil
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	if err := os.MkdirAll(filepath.Dir(s.path), 0o700); err != nil {
		return false, fmt.Errorf("create turn accounts dir %q: %w", filepath.Dir(s.path), err)
	}

	lock, err := fsutil.AcquireLock(s.lockPath)
	if err != nil {
		return false, fmt.Errorf("acquire turn accounts lock: %w", err)
	}
	defer func() { _ = lock.Release() }()

	if err := s.reloadLocked(); err != nil {
		return false, err
	}

	existing := s.markers[m.PathHash]
	if len(existing) > 0 {
		prev := existing[len(existing)-1]
		if prev.AccountHash == m.AccountHash &&
			prev.IsGcpTos == m.IsGcpTos &&
			prev.TrustedCLI == m.TrustedCLI &&
			prev.BindingID == m.BindingID &&
			prev.Client == m.Client &&
			m.Offset >= prev.Offset {
			return false, nil
		}
	}

	raw, err := json.Marshal(m)
	if err != nil {
		return false, fmt.Errorf("marshal turn account marker: %w", err)
	}
	raw = append(raw, '\n')

	f, err := os.OpenFile(s.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return false, fmt.Errorf("open turn accounts %q for append: %w", s.path, err)
	}
	_, writeErr := f.Write(raw)
	closeErr := f.Close()
	if writeErr != nil {
		return false, fmt.Errorf("append turn account marker %q: %w", s.path, writeErr)
	}
	if closeErr != nil {
		return false, fmt.Errorf("close turn accounts %q: %w", s.path, closeErr)
	}

	appendGenerationMarker(s.markers, m)
	s.lineCount++

	if st, err := os.Stat(s.path); err == nil {
		s.lastSize = st.Size()
		s.lastModTime = st.ModTime()
		s.hasStat = true
	}
	return true, nil
}

// CompactIfNeeded checks whether turn-accounts.jsonl exceeds size or line bounds and, if so,
// acquires the cross-process lock, reloads the latest state, and atomically compacts the file.
// Intended for periodic daemon maintenance rather than the synchronous PreInvocation hook path.
func (s *TurnAccountStore) CompactIfNeeded() (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	st, err := os.Stat(s.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, fmt.Errorf("stat turn accounts %q: %w", s.path, err)
	}
	if st.Size() <= maxTurnAccountsBytes && s.lineCount <= maxTurnAccountsTotal {
		return false, nil
	}

	lock, err := fsutil.AcquireLock(s.lockPath)
	if err != nil {
		return false, fmt.Errorf("acquire turn accounts lock for compaction: %w", err)
	}
	defer func() { _ = lock.Release() }()

	if err := s.reloadLocked(); err != nil {
		return false, err
	}
	st, err = os.Stat(s.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	if st.Size() <= maxTurnAccountsBytes && s.lineCount <= maxTurnAccountsTotal {
		return false, nil
	}
	if err := s.compactLocked(); err != nil {
		return false, err
	}
	return true, nil
}

// compactLocked rewrites turn-accounts.jsonl atomically keeping only the latest generation
// for each transcript path (capped at maxTurnAccountsPaths most recently active paths).
func (s *TurnAccountStore) compactLocked() error {
	type pathBucket struct {
		pathHash string
		latestTS string
		markers  []TurnAccountMarker
	}
	buckets := make([]pathBucket, 0, len(s.markers))
	for ph, ms := range s.markers {
		if len(ms) == 0 {
			continue
		}
		latestTS := ms[len(ms)-1].TS
		buckets = append(buckets, pathBucket{
			pathHash: ph,
			latestTS: latestTS,
			markers:  ms,
		})
	}
	if len(buckets) > maxTurnAccountsPaths {
		sort.Slice(buckets, func(i, j int) bool {
			if buckets[i].latestTS != buckets[j].latestTS {
				return buckets[i].latestTS > buckets[j].latestTS
			}
			return buckets[i].pathHash < buckets[j].pathHash
		})
		buckets = buckets[:maxTurnAccountsPaths]
	}
	// Deterministic write order by pathHash.
	sort.Slice(buckets, func(i, j int) bool {
		return buckets[i].pathHash < buckets[j].pathHash
	})

	var buf bytes.Buffer
	kept := make(map[string][]TurnAccountMarker, len(buckets))
	lines := 0
	for _, b := range buckets {
		kept[b.pathHash] = b.markers
		for _, m := range b.markers {
			raw, err := json.Marshal(m)
			if err != nil {
				continue
			}
			buf.Write(raw)
			buf.WriteByte('\n')
			lines++
		}
	}
	if lines == s.lineCount && len(kept) == len(s.markers) {
		return nil
	}
	if err := fsutil.WriteFileAtomic(s.path, buf.Bytes(), 0o600); err != nil {
		return err
	}
	s.markers = kept
	s.lineCount = lines
	if st, err := os.Stat(s.path); err == nil {
		s.lastSize = st.Size()
		s.lastModTime = st.ModTime()
		s.hasStat = true
	}
	return nil
}

// HasMarkers returns true if at least one valid marker exists for transcriptPath.
func (s *TurnAccountStore) HasMarkers(transcriptPath string) bool {
	ph := HashMarkerPath(transcriptPath)
	if ph == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.markers[ph]) > 0
}

// FirstMarker returns the earliest marker in the active generation for transcriptPath.
func (s *TurnAccountStore) FirstMarker(transcriptPath string) (TurnAccountMarker, bool) {
	ph := HashMarkerPath(transcriptPath)
	if ph == "" {
		return TurnAccountMarker{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	ms := s.markers[ph]
	if len(ms) == 0 {
		return TurnAccountMarker{}, false
	}
	return ms[0], true
}

// HasAccountSwitch reports whether the active generation for transcriptPath contains markers
// belonging to more than one distinct (AccountHash, IsGcpTos, Client) identity.
func (s *TurnAccountStore) HasAccountSwitch(transcriptPath string) bool {
	ph := HashMarkerPath(transcriptPath)
	if ph == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	ms := s.markers[ph]
	if len(ms) < 2 {
		return false
	}
	first := ms[0]
	for _, m := range ms[1:] {
		if m.AccountHash != first.AccountHash ||
			m.IsGcpTos != first.IsGcpTos ||
			m.TrustedCLI != first.TrustedCLI ||
			m.BindingID != first.BindingID ||
			m.Client != first.Client {
			return true
		}
	}
	return false
}

// Lookup binary-searches the latest transcript generation (non-decreasing Offset)
// and returns the last valid marker whose Offset <= lineOffset.
func (s *TurnAccountStore) Lookup(transcriptPath string, lineOffset int64) (TurnAccountMarker, bool) {
	ph := HashMarkerPath(transcriptPath)
	if ph == "" {
		return TurnAccountMarker{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	markers := s.markers[ph]
	if len(markers) == 0 {
		return TurnAccountMarker{}, false
	}

	// Find first index with Offset > lineOffset; the answer is idx - 1.
	idx := sort.Search(len(markers), func(i int) bool {
		return markers[i].Offset > lineOffset
	})
	if idx == 0 {
		return TurnAccountMarker{}, false
	}
	matched := markers[idx-1]
	if matched.AccountHash == "" && !matched.IsGcpTos && !matched.TrustedCLI {
		return TurnAccountMarker{}, false
	}
	return matched, true
}

// HashMarkerPath canonicalizes a transcript path (resolving symlinks—including parent directories
// when the leaf transcript does not yet exist—and case-folding on macOS/Windows) and returns its
// irreversible local-only "sha256:<hex>" digest.
func HashMarkerPath(p string) string {
	canon := canonicalMarkerPath(p)
	if canon == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(canon))
	return "sha256:" + hex.EncodeToString(sum[:])
}

func canonicalMarkerPath(p string) string {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return ""
	}
	cleaned := filepath.Clean(trimmed)
	resolved := resolvePathWithParentFallback(cleaned)
	slashed := filepath.ToSlash(filepath.Clean(resolved))
	if runtime.GOOS == "darwin" || runtime.GOOS == "windows" {
		slashed = strings.ToLower(slashed)
	}
	return slashed
}

// resolvePathWithParentFallback resolves symlinks for path; if the leaf file or intermediate
// directories do not exist yet (e.g., PreInvocation before turn 0 creates transcript.jsonl),
// it walks upward until an existing ancestor can be resolved and re-joins the remaining tail.
func resolvePathWithParentFallback(p string) string {
	if resolved, err := filepath.EvalSymlinks(p); err == nil {
		return resolved
	}
	var tail []string
	cur := p
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return p
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			out := resolved
			for i := len(tail) - 1; i >= 0; i-- {
				out = filepath.Join(out, tail[i])
			}
			return out
		}
	}
}
