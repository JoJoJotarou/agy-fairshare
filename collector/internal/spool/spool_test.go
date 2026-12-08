package spool

import (
	"fmt"
	"os"
	"runtime"
	"testing"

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

func TestSpool_DurableWriteReadAckAcrossRestartAnd0600(t *testing.T) {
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

	// Ack 1 event and verify persistence across another restart.
	if err := sp2.Ack("home-ultra", 1); err != nil {
		t.Fatalf("Ack failed: %v", err)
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

	// Ack final event -> queue becomes empty.
	if err := sp3.Ack("home-ultra", 1); err != nil {
		t.Fatal(err)
	}
	n, err := sp3.Len("home-ultra")
	if err != nil || n != 0 {
		t.Fatalf("expected empty spool, got len=%d err=%v", n, err)
	}
}

func TestCheckpointStore_PersistenceAnd0600(t *testing.T) {
	dir := t.TempDir()

	cs1, err := NewCheckpointStore(dir)
	if err != nil {
		t.Fatalf("NewCheckpointStore failed: %v", err)
	}
	cs1.Set("/tmp/a/transcript.jsonl", FileCheckpoint{
		Offset:      4096,
		Size:        4096,
		ModTimeUnix: 1700000000,
		LastEventTS: "2026-12-07T14:30:00Z",
	})
	if err := cs1.Save(); err != nil {
		t.Fatalf("Save failed: %v", err)
	}

	if runtime.GOOS != "windows" {
		st, err := os.Stat(cs1.Path())
		if err != nil {
			t.Fatalf("stat checkpoints: %v", err)
		}
		if perm := st.Mode().Perm(); perm != 0o600 {
			t.Fatalf("expected 0600 permissions on checkpoints.json, got %04o", perm)
		}
	}

	// Reload in new store instance.
	cs2, err := NewCheckpointStore(dir)
	if err != nil {
		t.Fatalf("reload checkpoints failed: %v", err)
	}
	cp, ok := cs2.Get("/tmp/a/transcript.jsonl")
	if !ok || cp.Offset != 4096 || cp.LastEventTS != "2026-12-07T14:30:00Z" {
		t.Fatalf("unexpected reloaded checkpoint: ok=%v cp=%+v", ok, cp)
	}
}
