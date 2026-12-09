package spool

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
)

func sampleEvent(idx int) model.UsageEvent {
	return model.UsageEvent{
		SchemaVersion:       model.SchemaVersion,
		EventID:             fmt.Sprintf("%064x", idx),
		OS:                  "macos",
		ClientApp:           "antigravity-app",
		Model:               "gemini-4-carbon",
		InputTokens:         int64(1000 + idx),
		CacheReadTokens:     500,
		CacheCreationTokens: 0,
		OutputTokens:        250,
		EventTS:             "2026-12-07T14:30:00Z",
	}
}

func TestSpool_DurableWriteReadAckIDsAcrossRestartAnd0600(t *testing.T) {
	dir := t.TempDir()

	sp1, err := NewSpool(dir)
	if err != nil {
		t.Fatalf("NewSpool failed: %v", err)
	}

	ev1, ev2, ev3 := sampleEvent(1), sampleEvent(2), sampleEvent(3)
	// Enqueue with a duplicate event_id to verify dedup.
	if err := sp1.Enqueue("home-ultra", []model.UsageEvent{ev1, ev2, ev1}); err != nil {
		t.Fatalf("Enqueue failed: %v", err)
	}
	if err := sp1.Enqueue("friends-pro", []model.UsageEvent{ev3}); err != nil {
		t.Fatalf("Enqueue second group failed: %v", err)
	}

	// Verify 0600 file permissions on POSIX.
	if runtime.GOOS != "windows" {
		p, _ := sp1.FilePath("home-ultra")
		st, err := os.Stat(p)
		if err != nil {
			t.Fatalf("stat spool file: %v", err)
		}
		if perm := st.Mode().Perm(); perm != 0o600 {
			t.Fatalf("expected 0600 permissions, got %04o", perm)
		}
	}

	// Simulate process restart by constructing a brand-new Spool on the same directory.
	sp2, err := NewSpool(dir)
	if err != nil {
		t.Fatalf("NewSpool after restart failed: %v", err)
	}

	groups, err := sp2.PendingGroups()
	if err != nil {
		t.Fatalf("PendingGroups failed: %v", err)
	}
	if len(groups) != 2 || groups[0] != "friends-pro" || groups[1] != "home-ultra" {
		t.Fatalf("unexpected pending groups: %v", groups)
	}

	got, err := sp2.Peek("home-ultra", 10, 0)
	if err != nil {
		t.Fatalf("Peek failed: %v", err)
	}
	if len(got) != 2 || got[0].EventID != ev1.EventID || got[1].EventID != ev2.EventID {
		t.Fatalf("unexpected peeked events: %+v", got)
	}

	// Ack ev1 by event_id set and verify persistence across another restart.
	if err := sp2.AckIDs("home-ultra", map[string]struct{}{ev1.EventID: {}}); err != nil {
		t.Fatalf("AckIDs failed: %v", err)
	}

	sp3, err := NewSpool(dir)
	if err != nil {
		t.Fatal(err)
	}
	rem, err := sp3.Peek("home-ultra", 10, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(rem) != 1 || rem[0].EventID != ev2.EventID {
		t.Fatalf("expected 1 remaining event (ev2), got %+v", rem)
	}

	// Re-acking ev1 MUST NOT delete ev2 (P0-3 regression)!
	if err := sp3.AckIDs("home-ultra", map[string]struct{}{ev1.EventID: {}}); err != nil {
		t.Fatal(err)
	}
	remAfterDupAck, err := sp3.Peek("home-ultra", 10, 0)
	if err != nil || len(remAfterDupAck) != 1 || remAfterDupAck[0].EventID != ev2.EventID {
		t.Fatalf("duplicate AckIDs deleted unrelated event! got=%+v err=%v", remAfterDupAck, err)
	}

	// Ack final event -> queue becomes empty.
	if err := sp3.AckIDs("home-ultra", map[string]struct{}{ev2.EventID: {}}); err != nil {
		t.Fatal(err)
	}
	n, err := sp3.Len("home-ultra")
	if err != nil || n != 0 {
		t.Fatalf("expected empty spool, got len=%d err=%v", n, err)
	}
}

func TestSpool_AckIDsPreservesEvent201UnderConcurrentEnqueue(t *testing.T) {
	dir := t.TempDir()
	sp, err := NewSpool(dir)
	if err != nil {
		t.Fatal(err)
	}

	// Enqueue 200 events, peek them, then enqueue event 201 BEFORE acking 1..200.
	batch1 := make([]model.UsageEvent, 200)
	ackIDs := make(map[string]struct{}, 200)
	for i := 0; i < 200; i++ {
		batch1[i] = sampleEvent(i + 1)
		ackIDs[batch1[i].EventID] = struct{}{}
	}
	if err := sp.Enqueue("home-ultra", batch1); err != nil {
		t.Fatal(err)
	}

	ev201 := sampleEvent(201)
	if err := sp.Enqueue("home-ultra", []model.UsageEvent{ev201}); err != nil {
		t.Fatal(err)
	}

	// Ack 1..200 twice (simulating duplicate concurrent ack): event 201 MUST survive!
	if err := sp.AckIDs("home-ultra", ackIDs); err != nil {
		t.Fatal(err)
	}
	if err := sp.AckIDs("home-ultra", ackIDs); err != nil {
		t.Fatal(err)
	}

	rem, err := sp.Peek("home-ultra", 10, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(rem) != 1 || rem[0].EventID != ev201.EventID {
		t.Fatalf("expected event 201 preserved, got %+v", rem)
	}
}

func TestSpool_CorruptLinesQuarantinedAndSurfaced(t *testing.T) {
	dir := t.TempDir()
	sp, err := NewSpool(dir)
	if err != nil {
		t.Fatal(err)
	}

	ev1 := sampleEvent(1)
	if err := sp.Enqueue("home-ultra", []model.UsageEvent{ev1}); err != nil {
		t.Fatal(err)
	}

	// Inject two corrupt lines directly into the spool file.
	p, _ := sp.FilePath("home-ultra")
	f, err := os.OpenFile(p, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString("{not valid json\n{\"event_id\":\"\"}\n")
	_ = f.Close()

	// Reading MUST quarantine the corrupt lines to <spool>.corrupt, surface *CorruptSpoolError,
	// increment CorruptLinesQuarantined(), AND preserve valid ev1!
	got, err := sp.Peek("home-ultra", 10, 0)
	var corruptErr *CorruptSpoolError
	if !errors.As(err, &corruptErr) {
		t.Fatalf("expected *CorruptSpoolError, got err=%v", err)
	}
	if corruptErr.Count != 2 {
		t.Fatalf("expected 2 corrupt lines reported, got %d", corruptErr.Count)
	}
	if sp.CorruptLinesQuarantined() != 2 {
		t.Fatalf("expected metric CorruptLinesQuarantined=2, got %d", sp.CorruptLinesQuarantined())
	}
	if len(got) != 1 || got[0].EventID != ev1.EventID {
		t.Fatalf("expected valid ev1 preserved alongside corrupt error, got %+v", got)
	}

	corruptRaw, err := os.ReadFile(corruptErr.CorruptPath)
	if err != nil {
		t.Fatalf("read quarantine corrupt file failed: %v", err)
	}
	if !strings.Contains(filepath.ToSlash(corruptErr.CorruptPath), "/spool/quarantine/") {
		t.Fatalf("expected corrupt file under spool/quarantine/, got %q", corruptErr.CorruptPath)
	}
	if !strings.Contains(string(corruptRaw), "{not valid json") {
		t.Fatalf("expected corrupt line saved in quarantine, got: %s", string(corruptRaw))
	}

	// Subsequent Peek on cleaned live spool MUST return nil error and valid ev1.
	got2, err := sp.Peek("home-ultra", 10, 0)
	if err != nil || len(got2) != 1 || got2[0].EventID != ev1.EventID {
		t.Fatalf("expected clean spool after quarantine, got=%+v err=%v", got2, err)
	}
}

func TestSpool_EnrollmentIsolationQuarantinesOnHubOrUserChange(t *testing.T) {
	dir := t.TempDir()
	sp, err := NewSpool(dir)
	if err != nil {
		t.Fatal(err)
	}

	if q, err := sp.EnsureEnrollment("home-ultra", "https://hub-a.example.com", "alice"); err != nil || q != "" {
		t.Fatalf("initial EnsureEnrollment failed: q=%q err=%v", q, err)
	}
	if err := sp.Enqueue("home-ultra", []model.UsageEvent{sampleEvent(1)}); err != nil {
		t.Fatal(err)
	}

	// Re-enrolling same group_id with a different hub_url MUST quarantine old spool!
	qPath, err := sp.EnsureEnrollment("home-ultra", "https://hub-b.example.com", "alice")
	if err != nil {
		t.Fatalf("EnsureEnrollment on hub change failed: %v", err)
	}
	if qPath == "" {
		t.Fatalf("expected old spool to be quarantined on hub_url change")
	}
	if _, err := os.Stat(qPath); err != nil {
		t.Fatalf("quarantined spool file missing at %q: %v", qPath, err)
	}
	// Live spool MUST now be empty!
	n, err := sp.Len("home-ultra")
	if err != nil || n != 0 {
		t.Fatalf("expected empty live spool after quarantine, got len=%d err=%v", n, err)
	}

	// Enqueue under hub-b/alice, then change user_id -> bob MUST also quarantine!
	if err := sp.Enqueue("home-ultra", []model.UsageEvent{sampleEvent(2)}); err != nil {
		t.Fatal(err)
	}
	qPath2, err := sp.EnsureEnrollment("home-ultra", "https://hub-b.example.com", "bob")
	if err != nil || qPath2 == "" {
		t.Fatalf("expected quarantine on user_id change, got qPath=%q err=%v", qPath2, err)
	}
	if n, _ := sp.Len("home-ultra"); n != 0 {
		t.Fatalf("expected empty live spool after user_id change, got %d", n)
	}
}

func TestScanAndSyncStores_PersistenceAnd0600(t *testing.T) {
	dir := t.TempDir()

	// 1. ScanStore (checkpoints + initialized_roots + conversation_owners in state/scan.json)
	scan1, err := NewScanStore(dir)
	if err != nil {
		t.Fatalf("NewScanStore failed: %v", err)
	}
	scan1.SetCheckpoint("/tmp/a/transcript.jsonl", FileCheckpoint{
		Offset:          4096,
		Size:            4096,
		ModTimeUnix:     1700000000,
		FileID:          "1:999",
		TailFingerprint: "deadbeef",
		LastEventTS:     "2026-12-07T14:30:00Z",
	})
	scan1.MarkRootInitialized("agy_app|/tmp/a", time.Date(2026, 12, 7, 14, 0, 0, 0, time.UTC))
	scan1.SetOwner("agy_app|conv-1", ConversationOwner{Email: "Alice@Gmail.com", GroupID: "home-ultra", VerifiedAt: "2026-12-07T14:00:00Z"})
	if err := scan1.Save(); err != nil {
		t.Fatalf("Save scan state failed: %v", err)
	}

	scan2, err := NewScanStore(dir)
	if err != nil {
		t.Fatalf("reload scan state failed: %v", err)
	}
	cp, ok := scan2.GetCheckpoint("/tmp/a/transcript.jsonl")
	if !ok || cp.Offset != 4096 || cp.FileID != "1:999" || cp.TailFingerprint != "deadbeef" || !scan2.IsRootInitialized("agy_app|/tmp/a") {
		t.Fatalf("unexpected reloaded checkpoint: ok=%v cp=%+v", ok, cp)
	}
	own, ok := scan2.GetOwner("agy_app|conv-1")
	if !ok || !own.MatchesEmail("alice@gmail.com") || own.Email != "" || own.GroupID != "home-ultra" {
		t.Fatalf("unexpected reloaded owner: ok=%v own=%+v", ok, own)
	}
	rawScan, err := os.ReadFile(scan1.Path())
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.ToLower(string(rawScan)), "alice@gmail.com") {
		t.Fatalf("state/scan.json leaked plaintext email:\n%s", string(rawScan))
	}

	// 2. SyncStore (watermarks + revoked in state/sync.json)
	sync1, err := NewSyncStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := sync1.MarkRevoked("friends-pro", "tok-old", time.Date(2026, 12, 7, 14, 0, 0, 0, time.UTC)); err != nil {
		t.Fatal(err)
	}
	wantTS := time.Date(2026, 12, 7, 14, 30, 0, 0, time.UTC)
	if err := sync1.SetWatermark("home-ultra", wantTS); err != nil {
		t.Fatal(err)
	}
	sync2, err := NewSyncStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if !sync2.IsRevoked("friends-pro", "tok-old") {
		t.Fatalf("expected tok-old to remain revoked across restart")
	}
	if sync2.IsRevoked("friends-pro", "tok-new") {
		t.Fatalf("new token MUST NOT be treated as revoked")
	}
	gotTS, ok := sync2.GetWatermark("home-ultra")
	if !ok || !gotTS.Equal(wantTS) {
		t.Fatalf("expected watermark %v, got ok=%v ts=%v", wantTS, ok, gotTS)
	}

	if runtime.GOOS != "windows" {
		for _, p := range []string{scan1.Path(), sync1.Path()} {
			st, err := os.Stat(p)
			if err != nil {
				t.Fatalf("stat %s: %v", p, err)
			}
			if perm := st.Mode().Perm(); perm != 0o600 {
				t.Fatalf("expected 0600 on %s, got %04o", p, perm)
			}
		}
	}
}

func TestTurnAccountStore_RecordDedupeReloadTruncationAndLookup(t *testing.T) {
	dir := t.TempDir()

	st1, err := NewTurnAccountStore(dir)
	if err != nil {
		t.Fatalf("NewTurnAccountStore missing file failed: %v", err)
	}
	txPath := filepath.Join(dir, "brain", "conv-1", ".system_generated", "logs", "transcript.jsonl")
	if st1.HasMarkers(txPath) {
		t.Fatalf("expected empty store to have no markers")
	}
	if wrote, err := st1.RecordIfChanged(TurnAccountMarker{Path: "   ", Account: "a@gmail.com"}); err != nil || wrote {
		t.Fatalf("expected empty path to be ignored, got wrote=%v err=%v", wrote, err)
	}

	// 1. First marker at offset 100 (pre-existing bytes before plugin install).
	wrote, err := st1.RecordIfChanged(TurnAccountMarker{
		Path:    txPath + string(filepath.Separator) + ".",
		Offset:  100,
		Step:    2,
		Account: "  Alice@Gmail.com ",
		Client:  "antigravity-app",
		TS:      "2026-12-08T01:00:00Z",
	})
	if err != nil || !wrote {
		t.Fatalf("expected first marker write, got wrote=%v err=%v", wrote, err)
	}
	if !st1.HasMarkers(txPath) {
		t.Fatalf("expected HasMarkers true for cleaned path")
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(st1.Path())
		if err != nil {
			t.Fatalf("stat state/turn-accounts.jsonl: %v", err)
		}
		if perm := info.Mode().Perm(); perm != 0o600 {
			t.Fatalf("expected 0600 permissions, got %04o", perm)
		}
	}

	rawBefore, err := os.ReadFile(st1.Path())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(rawBefore), `"client":"agy-app"`) {
		t.Fatalf("expected normalized client agy-app in marker, got:\n%s", string(rawBefore))
	}

	// 2. Duplicate account, gcp_tos, and client at higher offset MUST return (false, nil) with ZERO disk write!
	wrote, err = st1.RecordIfChanged(TurnAccountMarker{
		Path:    txPath,
		Offset:  350,
		Step:    3,
		Account: "alice@gmail.com",
		Client:  "agy-app",
		TS:      "2026-12-08T01:01:00Z",
	})
	if err != nil || wrote {
		t.Fatalf("expected duplicate account+client to skip write, got wrote=%v err=%v", wrote, err)
	}
	rawAfter, err := os.ReadFile(st1.Path())
	if err != nil {
		t.Fatal(err)
	}
	if string(rawAfter) != string(rawBefore) {
		t.Fatalf("expected zero disk write on unchanged account+client")
	}

	// 2b. Same account but switched client (agy-app -> agy-ide) MUST append!
	wrote, err = st1.RecordIfChanged(TurnAccountMarker{
		Path:    txPath,
		Offset:  375,
		Step:    3,
		Account: "alice@gmail.com",
		Client:  "antigravity-ide",
		TS:      "2026-12-08T01:01:30Z",
	})
	if err != nil || !wrote {
		t.Fatalf("expected append when client type changes (agy-app -> agy-ide), got wrote=%v err=%v", wrote, err)
	}

	// 3. Switch to personal account at offset 400 -> MUST append.
	wrote, err = st1.RecordIfChanged(TurnAccountMarker{
		Path:    txPath,
		Offset:  400,
		Step:    4,
		Account: "personal@gmail.com",
		Client:  "agy-ide",
		TS:      "2026-12-08T01:02:00Z",
	})
	if err != nil || !wrote {
		t.Fatalf("expected append on account switch, got wrote=%v err=%v", wrote, err)
	}

	// 4. External append (simulating another CLI hook process) + malformed line -> Reload() picks it up.
	st2, err := NewTurnAccountStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(st1.Path(), os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString("{corrupt json line\n")
	_ = f.Close()

	wrote, err = st2.RecordIfChanged(TurnAccountMarker{
		Path:     txPath,
		Offset:   700,
		Step:     5,
		Account:  "alice@gmail.com",
		IsGcpTos: true,
		TS:       "2026-12-08T01:03:00Z",
	})
	if err != nil || !wrote {
		t.Fatalf("expected st2 append after external write, got wrote=%v err=%v", wrote, err)
	}

	// 4b. Empty-account marker MUST be rejected (never poisons a conversation).
	if wrote, err := st1.RecordIfChanged(TurnAccountMarker{Path: txPath, Offset: 800, Account: "", IsGcpTos: false}); err != nil || wrote {
		t.Fatalf("expected empty-account marker to be rejected, got wrote=%v err=%v", wrote, err)
	}

	// Privacy invariant: turn-accounts.jsonl on disk MUST NEVER contain plaintext emails or raw file paths!
	diskRaw, err := os.ReadFile(st1.Path())
	if err != nil {
		t.Fatal(err)
	}
	diskStr := string(diskRaw)
	for _, forbidden := range []string{"alice@gmail.com", "personal@gmail.com", "transcript.jsonl", txPath} {
		if strings.Contains(strings.ToLower(diskStr), strings.ToLower(forbidden)) {
			t.Fatalf("turn-accounts.jsonl leaked sensitive plaintext %q:\n%s", forbidden, diskStr)
		}
	}

	if err := st1.Reload(); err != nil {
		t.Fatalf("st1.Reload failed: %v", err)
	}
	aliceHash := model.HashAccountEmail("alice@gmail.com")
	personalHash := model.HashAccountEmail("personal@gmail.com")

	// Pre-first-marker offset -> false.
	if m, ok := st1.Lookup(txPath, 50); ok {
		t.Fatalf("expected false before first marker, got %+v", m)
	}
	// Exact & intermediate offsets -> last marker <= lineOffset.
	if m, ok := st1.Lookup(txPath, 100); !ok || m.AccountHash != aliceHash || m.IsGcpTos {
		t.Fatalf("offset 100 expected alice non-gcp, got ok=%v m=%+v", ok, m)
	}
	if m, ok := st1.Lookup(txPath, 550); !ok || m.AccountHash != personalHash {
		t.Fatalf("offset 550 expected personal hash, got ok=%v m=%+v", ok, m)
	}
	if m, ok := st1.Lookup(txPath, 700); !ok || m.AccountHash != aliceHash || !m.IsGcpTos {
		t.Fatalf("offset 700 expected alice gcp_tos=true, got ok=%v m=%+v", ok, m)
	}

	// Symlink path normalization: lookup through a symlinked parent dir MUST match!
	if runtime.GOOS != "windows" {
		symDir := filepath.Join(t.TempDir(), "sym-brain-root")
		if err := os.Symlink(dir, symDir); err == nil {
			symTxPath := filepath.Join(symDir, "brain", "conv-1", ".system_generated", "logs", "transcript.jsonl")
			if !st1.HasMarkers(symTxPath) {
				t.Fatalf("expected symlinked path %q to match canonical markers", symTxPath)
			}
			if m, ok := st1.Lookup(symTxPath, 550); !ok || m.AccountHash != personalHash {
				t.Fatalf("expected symlinked lookup to return personal hash, got ok=%v m=%+v", ok, m)
			}
		}
	}

	// 5. Truncation reset: offset wraps back to 0 even for same account/gcp_tos -> MUST append & start new generation!
	wrote, err = st1.RecordIfChanged(TurnAccountMarker{
		Path:    txPath,
		Offset:  0,
		Step:    1,
		Account: "alice@gmail.com",
		TS:      "2026-12-08T02:00:00Z",
	})
	if err != nil || !wrote {
		t.Fatalf("expected append on truncation offset reset, got wrote=%v err=%v", wrote, err)
	}
	if m, ok := st1.Lookup(txPath, 500); !ok || m.AccountHash != aliceHash || m.IsGcpTos || m.Offset != 0 {
		t.Fatalf("expected lookup in latest generation after reset, got ok=%v m=%+v", ok, m)
	}

	// 6. Removing file -> Reload resets in-memory state cleanly.
	if err := os.Remove(st1.Path()); err != nil {
		t.Fatal(err)
	}
	if err := st1.Reload(); err != nil {
		t.Fatalf("Reload after remove failed: %v", err)
	}
	if st1.HasMarkers(txPath) {
		t.Fatalf("expected empty store after file removal")
	}
}

func TestSpool_DottedGroupIDAllowedAndTraversalRejected(t *testing.T) {
	dir := t.TempDir()
	sp, err := NewSpool(dir)
	if err != nil {
		t.Fatal(err)
	}

	// Legitimate dotted group_id MUST succeed.
	if err := sp.Enqueue("team.alpha.v2", []model.UsageEvent{sampleEvent(1)}); err != nil {
		t.Fatalf("expected dotted group_id to succeed, got: %v", err)
	}
	n, err := sp.Len("team.alpha.v2")
	if err != nil || n != 1 {
		t.Fatalf("expected 1 event in dotted group spool, got n=%d err=%v", n, err)
	}

	// Path traversal and invalid IDs MUST still be rejected.
	for _, bad := range []string{"", "   ", ".", "..", "../evil", "a..b", "a/b", `a\b`} {
		if _, err := sp.FilePath(bad); err == nil {
			t.Fatalf("expected invalid group_id %q to be rejected", bad)
		}
	}
}

func TestScanStore_PruneCap(t *testing.T) {
	dir := t.TempDir()
	st, err := NewScanStore(dir)
	if err != nil {
		t.Fatal(err)
	}

	// Verify owner pruneLocked evicts oldest entries cleanly.
	st.SetOwner("k1", ConversationOwner{Email: "a@example.com", GroupID: "g1", VerifiedAt: "2026-12-01T00:00:00Z"})
	st.SetOwner("k2", ConversationOwner{Email: "b@example.com", GroupID: "g1", VerifiedAt: "2026-12-03T00:00:00Z"})
	st.SetOwner("k3", ConversationOwner{Email: "c@example.com", GroupID: "g1", VerifiedAt: "2026-12-02T00:00:00Z"})
	st.mu.Lock()
	st.pruneOwnersLocked(2)
	st.mu.Unlock()
	if _, ok := st.GetOwner("k2"); !ok {
		t.Fatalf("expected newest entry k2 preserved after prune")
	}
	if _, ok := st.GetOwner("k3"); !ok {
		t.Fatalf("expected second-newest entry k3 preserved after prune")
	}
	if _, ok := st.GetOwner("k1"); ok {
		t.Fatalf("expected older entry k1 evicted by prune")
	}

	// Verify checkpoint pruneLocked removes missing files before existing files.
	existing := filepath.Join(dir, "exists.jsonl")
	if err := os.WriteFile(existing, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	st.SetCheckpoint(filepath.Join(dir, "missing.jsonl"), FileCheckpoint{ModTimeUnix: 999999})
	st.SetCheckpoint(existing, FileCheckpoint{ModTimeUnix: 100})
	st.mu.Lock()
	st.pruneCheckpointsLocked(1)
	st.mu.Unlock()
	if _, ok := st.GetCheckpoint(existing); !ok {
		t.Fatalf("expected existing file checkpoint preserved when missing file can be pruned first")
	}
	if _, ok := st.GetCheckpoint(filepath.Join(dir, "missing.jsonl")); ok {
		t.Fatalf("expected missing file checkpoint pruned first")
	}
}

func TestTurnAccountStore_RecordNone_SwitchDetection_AndDeferredCompact(t *testing.T) {
	dir := t.TempDir()
	st, err := NewTurnAccountStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	txPath := filepath.Join(dir, "brain", "conv-none", ".system_generated", "logs", "transcript.jsonl")

	// Family turn at offset 0 -> explicit "none" cutoff at offset 200 -> "untrusted" at offset 400.
	if wrote, err := st.RecordIfChanged(TurnAccountMarker{Path: txPath, Offset: 0, Step: 1, Account: "alice@gmail.com", TS: "2026-12-08T01:00:00Z"}); err != nil || !wrote {
		t.Fatalf("record family failed: wrote=%v err=%v", wrote, err)
	}
	if st.HasAccountSwitch(txPath) {
		t.Fatalf("expected HasAccountSwitch=false with single marker")
	}
	if wrote, err := st.RecordNone(txPath, 200, 2, "2026-12-08T01:05:00Z"); err != nil || !wrote {
		t.Fatalf("RecordNone failed: wrote=%v err=%v", wrote, err)
	}
	if !st.HasAccountSwitch(txPath) {
		t.Fatalf("expected HasAccountSwitch=true after switching to none")
	}
	// Repeated RecordNone at higher offset deduplicates cleanly.
	if wrote, err := st.RecordNone(txPath, 300, 3, "2026-12-08T01:06:00Z"); err != nil || wrote {
		t.Fatalf("duplicate RecordNone should skip write: wrote=%v err=%v", wrote, err)
	}

	m0, ok := st.Lookup(txPath, 50)
	if !ok || m0.AccountHash != model.HashAccountEmail("alice@gmail.com") {
		t.Fatalf("offset 50 expected alice hash, got ok=%v m=%+v", ok, m0)
	}
	m1, ok := st.Lookup(txPath, 250)
	if !ok || !IsNoneAccountMarker(m1.AccountHash) || m1.AccountHash != TurnAccountNone {
		t.Fatalf("offset 250 expected explicit 'none' cutoff marker, got ok=%v m=%+v", ok, m1)
	}
	firstM, ok := st.FirstMarker(txPath)
	if !ok || firstM.Offset != 0 || firstM.AccountHash != model.HashAccountEmail("alice@gmail.com") {
		t.Fatalf("unexpected FirstMarker: ok=%v m=%+v", ok, firstM)
	}

	// CompactIfNeeded below threshold is a no-op.
	if compacted, err := st.CompactIfNeeded(); err != nil || compacted {
		t.Fatalf("expected CompactIfNeeded=false under threshold, got compacted=%v err=%v", compacted, err)
	}
}

func TestSpool_BackpressureErrSpoolFullAndNoDrop(t *testing.T) {
	dir := t.TempDir()
	sp, err := NewSpool(dir)
	if err != nil {
		t.Fatal(err)
	}

	batch := make([]model.UsageEvent, MaxSpoolEventsPerGroup)
	for i := 0; i < MaxSpoolEventsPerGroup; i++ {
		batch[i] = sampleEvent(i + 1)
	}
	if err := sp.Enqueue("home-ultra", batch); err != nil {
		t.Fatalf("initial enqueue of %d events failed: %v", MaxSpoolEventsPerGroup, err)
	}

	// Adding 1 new event above 10k cap MUST return ErrSpoolFull without dropping oldest events.
	overflow := sampleEvent(MaxSpoolEventsPerGroup + 1)
	err = sp.Enqueue("home-ultra", []model.UsageEvent{overflow})
	if !errors.Is(err, ErrSpoolFull) {
		t.Fatalf("expected ErrSpoolFull backpressure, got %v", err)
	}
	n, err := sp.Len("home-ultra")
	if err != nil || n != MaxSpoolEventsPerGroup {
		t.Fatalf("expected %d events retained without dropping, got len=%d err=%v", MaxSpoolEventsPerGroup, n, err)
	}
	first, err := sp.Peek("home-ultra", 1, 0)
	if err != nil || len(first) != 1 || first[0].EventID != batch[0].EventID {
		t.Fatalf("expected oldest event %s preserved, got %+v err=%v", batch[0].EventID, first, err)
	}

	// Updating an existing event_id in place MUST still succeed even at 10k cap.
	updatedEv := batch[0]
	updatedEv.InputTokens = 999999
	if err := sp.Enqueue("home-ultra", []model.UsageEvent{updatedEv}); err != nil {
		t.Fatalf("in-place update at cap failed: %v", err)
	}
	firstAfter, err := sp.Peek("home-ultra", 1, 0)
	if err != nil || len(firstAfter) != 1 || firstAfter[0].InputTokens != 999999 {
		t.Fatalf("expected in-place update preserved, got %+v err=%v", firstAfter, err)
	}

	// Draining 1 event frees room for the backpressured event.
	if err := sp.AckIDs("home-ultra", map[string]struct{}{batch[0].EventID: {}}); err != nil {
		t.Fatal(err)
	}
	if err := sp.Enqueue("home-ultra", []model.UsageEvent{overflow}); err != nil {
		t.Fatalf("expected enqueue to succeed after draining, got %v", err)
	}
}

func TestSpool_QuarantineDirRotatedToMax5Files(t *testing.T) {
	dir := t.TempDir()
	sp, err := NewSpool(dir)
	if err != nil {
		t.Fatal(err)
	}

	for i := 0; i < 7; i++ {
		if err := sp.Enqueue("home-ultra", []model.UsageEvent{sampleEvent(i + 1)}); err != nil {
			t.Fatal(err)
		}
		if _, err := sp.EnsureEnrollment("home-ultra", fmt.Sprintf("https://hub-%d.example.com", i), "alice"); err != nil {
			t.Fatal(err)
		}
	}

	qEntries, err := os.ReadDir(filepath.Join(dir, "spool", "quarantine"))
	if err != nil {
		t.Fatalf("read quarantine dir: %v", err)
	}
	if len(qEntries) != MaxQuarantineFiles {
		t.Fatalf("expected quarantine dir rotated to %d files, got %d", MaxQuarantineFiles, len(qEntries))
	}
}

func TestSpool_ReadOnlyInspectDoesNotMutateOrCreate(t *testing.T) {
	missingDir := filepath.Join(t.TempDir(), "nonexistent")
	roMissing := NewSpoolReadOnly(missingDir)
	v, c, err := roMissing.InspectPending()
	if err != nil || v != 0 || c != 0 {
		t.Fatalf("expected (0, 0, nil) on missing dir, got (%d, %d, %v)", v, c, err)
	}
	if _, statErr := os.Stat(filepath.Join(missingDir, "spool")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("read-only InspectPending MUST NOT create spool dir, statErr=%v", statErr)
	}

	dir := t.TempDir()
	sp, err := NewSpool(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := sp.Enqueue("home-ultra", []model.UsageEvent{sampleEvent(1)}); err != nil {
		t.Fatal(err)
	}
	spoolPath, _ := sp.FilePath("home-ultra")
	f, err := os.OpenFile(spoolPath, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString("{corrupt line\n")
	_ = f.Close()
	beforeRaw, err := os.ReadFile(spoolPath)
	if err != nil {
		t.Fatal(err)
	}

	ro := NewSpoolReadOnly(dir)
	v, c, err = ro.InspectPending()
	if err != nil || v != 1 || c != 1 {
		t.Fatalf("expected (1 valid, 1 corrupt, nil), got (%d, %d, %v)", v, c, err)
	}
	afterRaw, err := os.ReadFile(spoolPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(afterRaw) != string(beforeRaw) {
		t.Fatalf("read-only InspectPending mutated spool file")
	}
	if _, statErr := os.Stat(filepath.Join(dir, "spool", "quarantine")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("read-only InspectPending MUST NOT create quarantine dir, statErr=%v", statErr)
	}
}

func TestSyncStore_CrossInstanceInterleavedWritesSurvive(t *testing.T) {
	dir := t.TempDir()
	daemonSync, err := NewSyncStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	backfillSync, err := NewSyncStore(dir)
	if err != nil {
		t.Fatal(err)
	}

	wm1 := time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC)
	wm2 := time.Date(2026, 12, 8, 11, 0, 0, 0, time.UTC)
	revAt := time.Date(2026, 12, 8, 10, 30, 0, 0, time.UTC)

	// Daemon writes watermark for group A, backfill revokes group B, then daemon updates group C watermark.
	if err := daemonSync.SetWatermark("group-a", wm1); err != nil {
		t.Fatalf("daemon SetWatermark(group-a) failed: %v", err)
	}
	if err := backfillSync.MarkRevoked("group-b", "tok-b", revAt); err != nil {
		t.Fatalf("backfill MarkRevoked(group-b) failed: %v", err)
	}
	if err := daemonSync.SetWatermark("group-c", wm2); err != nil {
		t.Fatalf("daemon SetWatermark(group-c) failed: %v", err)
	}

	reloaded, err := NewSyncStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if got, ok := reloaded.GetWatermark("group-a"); !ok || !got.Equal(wm1) {
		t.Fatalf("expected group-a watermark %v preserved, got %v (ok=%v)", wm1, got, ok)
	}
	if got, ok := reloaded.GetWatermark("group-c"); !ok || !got.Equal(wm2) {
		t.Fatalf("expected group-c watermark %v preserved, got %v (ok=%v)", wm2, got, ok)
	}
	if !reloaded.IsRevoked("group-b", "tok-b") {
		t.Fatalf("expected group-b revocation preserved across interleaved SyncStore writes")
	}

	// Clearing revocation from backfillSync MUST reload and preserve daemon's watermarks.
	if err := backfillSync.ClearRevoked("group-b"); err != nil {
		t.Fatalf("ClearRevoked failed: %v", err)
	}
	reloaded2, err := NewSyncStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if reloaded2.HasRevokedEntry("group-b") {
		t.Fatalf("expected group-b revocation cleared")
	}
	if got, ok := reloaded2.GetWatermark("group-c"); !ok || !got.Equal(wm2) {
		t.Fatalf("expected group-c watermark preserved after ClearRevoked, got %v (ok=%v)", got, ok)
	}
}

func TestSpool_StepKeyDeduplicationAndServerJSONOmission(t *testing.T) {
	dir := t.TempDir()
	sp, err := NewSpool(dir)
	if err != nil {
		t.Fatal(err)
	}

	plannerEv := sampleEvent(1)
	plannerEv.StepKey = "conv-1:5"
	plannerEv.InputTokens = 100
	plannerEv.OutputTokens = 20

	checkpointEv := sampleEvent(2) // Different EventID (different step_type), same StepKey!
	checkpointEv.StepKey = "conv-1:5"
	checkpointEv.InputTokens = 150
	checkpointEv.OutputTokens = 40

	if err := sp.Enqueue("home-ultra", []model.UsageEvent{plannerEv}); err != nil {
		t.Fatalf("enqueue planner event failed: %v", err)
	}
	if err := sp.Enqueue("home-ultra", []model.UsageEvent{checkpointEv}); err != nil {
		t.Fatalf("enqueue checkpoint event failed: %v", err)
	}

	n, err := sp.Len("home-ultra")
	if err != nil || n != 1 {
		t.Fatalf("expected 1 pending event after StepKey replacement, got len=%d err=%v", n, err)
	}
	peeked, err := sp.Peek("home-ultra", 10, 0)
	if err != nil || len(peeked) != 1 {
		t.Fatalf("peek failed: len=%d err=%v", len(peeked), err)
	}
	if peeked[0].EventID != checkpointEv.EventID || peeked[0].InputTokens != 150 {
		t.Fatalf("expected checkpoint event to replace planner event, got %+v", peeked[0])
	}

	// Reload from disk in a fresh Spool instance to verify StepKey persistence and HTTP JSON omission.
	sp2, err := NewSpool(dir)
	if err != nil {
		t.Fatal(err)
	}
	peeked2, err := sp2.Peek("home-ultra", 10, 0)
	if err != nil || len(peeked2) != 1 || peeked2[0].StepKey != "conv-1:5" {
		t.Fatalf("expected StepKey persisted in local spool, got %+v err=%v", peeked2, err)
	}
	batchJSON, err := json.Marshal(model.IngestBatch{
		SchemaVersion:    model.SchemaVersion,
		ClientSentAt:     "2026-12-08T10:00:00Z",
		LogsFlushedUntil: "2026-12-08T10:00:00Z",
		AgentVersion:     model.DefaultAgentVersion,
		Events:           peeked2,
	})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(batchJSON), "step_key") {
		t.Fatalf("HTTP ingest JSON MUST NOT contain local step_key: %s", string(batchJSON))
	}
}

func TestSpool_EnqueueBoundedChunking(t *testing.T) {
	dir := t.TempDir()
	sp, err := NewSpool(dir)
	if err != nil {
		t.Fatal(err)
	}

	total := MaxSpoolEventsPerGroup + 250
	batch := make([]model.UsageEvent, total)
	for i := 0; i < total; i++ {
		batch[i] = sampleEvent(i + 1)
	}

	accepted, err := sp.EnqueueBounded("home-ultra", batch)
	if !errors.Is(err, ErrSpoolFull) {
		t.Fatalf("expected ErrSpoolFull when >%d events given, got err=%v", MaxSpoolEventsPerGroup, err)
	}
	if accepted != MaxSpoolEventsPerGroup {
		t.Fatalf("expected %d accepted events on empty spool, got %d", MaxSpoolEventsPerGroup, accepted)
	}
	n, err := sp.Len("home-ultra")
	if err != nil || n != MaxSpoolEventsPerGroup {
		t.Fatalf("expected %d queued events, got %d (err=%v)", MaxSpoolEventsPerGroup, n, err)
	}

	// Drain 300 events, then remaining 250 fit cleanly.
	ackSet := make(map[string]struct{}, 300)
	for i := 0; i < 300; i++ {
		ackSet[batch[i].EventID] = struct{}{}
	}
	if err := sp.AckIDs("home-ultra", ackSet); err != nil {
		t.Fatal(err)
	}

	accepted2, err := sp.EnqueueBounded("home-ultra", batch[accepted:])
	if err != nil {
		t.Fatalf("expected remaining 250 events to fit after drain, got err=%v", err)
	}
	if accepted2 != 250 {
		t.Fatalf("expected 250 accepted on second chunk, got %d", accepted2)
	}
}
