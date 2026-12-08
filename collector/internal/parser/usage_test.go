package parser

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"testing"
	"time"
)

var hex64Re = regexp.MustCompile(`^[0-9a-f]{64}$`)

func TestParseUsageFile_FilteringAndDeterminism(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "conv-1", ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(logPath), 0o755); err != nil {
		t.Fatal(err)
	}

	content := "" +
		// 1. Valid finalized numeric status 3 with +08:00 timezone -> should convert to UTC.
		`{"step_index":1,"source":"MODEL","status":3,"model":"gemini-4-carbon-high","usage":{"input_tokens":12450,"cache_read_tokens":48200,"cache_creation_tokens":0,"output_tokens":1820},"timestamp":"2026-12-07T22:23:18+08:00"}` + "\n" +
		// 2. Streaming / incomplete step -> SKIP.
		`{"step_index":2,"source":"MODEL","status":"STREAMING","model":"gemini-4-carbon-high","usage":{"input_tokens":100,"output_tokens":50},"timestamp":"2026-12-07T14:24:00Z"}` + "\n" +
		// 3. Running numeric status 1 -> SKIP.
		`{"step_index":3,"source":"MODEL","status":1,"model":"gemini-4-neon","usage":{"input_tokens":200,"output_tokens":20},"timestamp":"2026-12-07T14:24:05Z"}` + "\n" +
		// 4. USER source -> SKIP.
		`{"step_index":4,"source":"USER","status":"DONE","model":"gemini-4-neon","usage":{"input_tokens":500,"output_tokens":0},"timestamp":"2026-12-07T14:24:10Z"}` + "\n" +
		// 5. BYOM model -> SKIP.
		`{"step_index":5,"source":"MODEL","status":"DONE","model":"my-custom-BYOM-model","usage":{"input_tokens":1000,"output_tokens":500},"timestamp":"2026-12-07T14:24:15Z"}` + "\n" +
		// 6. Zero tokens -> SKIP.
		`{"step_index":6,"source":"MODEL","status":"COMPLETED","model":"gemini-4-neon","usage":{"input_tokens":0,"output_tokens":0},"timestamp":"2026-12-07T14:24:20Z"}` + "\n" +
		// 7. Valid finalized string COMPLETED with camelCase and cache_creation_tokens.
		`{"stepId":"s-7","source":"MODEL","status":"COMPLETED","modelName":"claude-sonnet-5-5","tokenUsage":{"inputTokens":3000,"cacheReadTokens":12000,"cacheCreationTokens":4500,"outputTokens":900},"completedAt":"2026-12-07T14:25:00.789Z"}` + "\n" +
		// 8. Valid finalized numeric status 7.
		`{"step_index":8,"source":"MODEL","status":7,"model":"gemini-4-hydrogen","input_tokens":500,"output_tokens":120,"event_ts":"2026-12-07T14:26:00Z"}` + "\n"

	if err := os.WriteFile(logPath, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}

	opts := ParseUsageOptions{
		ClientApp: "t3-code",
		OS:        "macos",
	}
	events, nextOffset, err := ParseUsageFile(logPath, opts)
	if err != nil {
		t.Fatalf("ParseUsageFile failed: %v", err)
	}
	if len(events) != 3 {
		t.Fatalf("expected 3 finalized events, got %d: %+v", len(events), events)
	}
	if nextOffset != int64(len(content)) {
		t.Fatalf("expected nextOffset=%d, got %d", len(content), nextOffset)
	}

	// Verify event 0 fields and timezone normalization.
	e0 := events[0]
	if !hex64Re.MatchString(e0.EventID) {
		t.Fatalf("event_id not 64-char hex: %q", e0.EventID)
	}
	if e0.EventTS != "2026-12-07T14:23:18Z" {
		t.Fatalf("expected UTC normalized ts 2026-12-07T14:23:18Z, got %q", e0.EventTS)
	}
	if e0.Model != "gemini-4-carbon-high" || e0.InputTokens != 12450 || e0.CacheReadTokens != 48200 || e0.CacheCreationTokens != 0 || e0.OutputTokens != 1820 {
		t.Fatalf("unexpected event 0: %+v", e0)
	}

	// Verify event 1 cache_creation_tokens and fractional second truncation to Z format.
	e1 := events[1]
	if e1.Model != "claude-sonnet-5-5" || e1.CacheCreationTokens != 4500 || e1.EventTS != "2026-12-07T14:25:00Z" {
		t.Fatalf("unexpected event 1: %+v", e1)
	}

	// Verify event 2 numeric status 7.
	e2 := events[2]
	if e2.Model != "gemini-4-hydrogen" || e2.InputTokens != 500 || e2.OutputTokens != 120 {
		t.Fatalf("unexpected event 2: %+v", e2)
	}

	// Determinism: re-parsing produces identical event_ids.
	events2, _, err := ParseUsageFile(logPath, opts)
	if err != nil {
		t.Fatal(err)
	}
	for i := range events {
		if events[i].EventID != events2[i].EventID {
			t.Fatalf("non-deterministic event_id at %d: %q != %q", i, events[i].EventID, events2[i].EventID)
		}
	}

	// Privacy/schema check: marshaled JSON has exact allowed keys only.
	b, err := json.Marshal(e0)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatal(err)
	}
	allowed := map[string]bool{
		"schema_version": true, "event_id": true, "os": true, "client_app": true,
		"model": true, "input_tokens": true, "cache_read_tokens": true,
		"cache_creation_tokens": true, "output_tokens": true, "event_ts": true,
	}
	for k := range m {
		if !allowed[k] {
			t.Fatalf("forbidden field %q present in UsageEvent JSON", k)
		}
	}
	if len(m) != len(allowed) {
		t.Fatalf("expected %d fields, got %d", len(allowed), len(m))
	}
}

func TestParseUsageFile_IncrementalOffsetResume(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "transcript.jsonl")

	line1 := `{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":100,"output_tokens":50,"event_ts":"2026-12-07T10:00:00Z"}` + "\n"
	partialLine2 := `{"step_index":2,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":200` // no newline yet!

	if err := os.WriteFile(logPath, []byte(line1+partialLine2), 0o600); err != nil {
		t.Fatal(err)
	}

	opts := ParseUsageOptions{ClientApp: "antigravity-app", OS: "macos"}
	evs1, off1, err := ParseUsageFile(logPath, opts)
	if err != nil {
		t.Fatal(err)
	}
	if len(evs1) != 1 {
		t.Fatalf("expected 1 event before partial line completes, got %d", len(evs1))
	}
	if off1 != int64(len(line1)) {
		t.Fatalf("offset should stop before partial line (%d), got %d", len(line1), off1)
	}

	// Finish writing line 2 and append line 3.
	rest := `,"output_tokens":75,"event_ts":"2026-12-07T10:05:00Z"}` + "\n" +
		`{"source":"MODEL","status":5,"model":"gemini-4-carbon","input_tokens":300,"output_tokens":80,"event_ts":"2026-12-07T10:06:00Z"}` + "\n"
	f, err := os.OpenFile(logPath, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(rest); err != nil {
		t.Fatal(err)
	}
	_ = f.Close()

	// Resume from off1.
	opts.Offset = off1
	evs2, off2, err := ParseUsageFile(logPath, opts)
	if err != nil {
		t.Fatal(err)
	}
	if len(evs2) != 2 {
		t.Fatalf("expected 2 resumed events, got %d", len(evs2))
	}
	if off2 <= off1 {
		t.Fatalf("expected offset to advance: off1=%d off2=%d", off1, off2)
	}

	// Verify event_ids match a full parse from offset 0 (even for line 3 which has no step_index and uses byte offset!).
	optsFull := ParseUsageOptions{ClientApp: "antigravity-app", OS: "macos", Offset: 0}
	allEvs, _, err := ParseUsageFile(logPath, optsFull)
	if err != nil {
		t.Fatal(err)
	}
	if len(allEvs) != 3 {
		t.Fatalf("expected 3 total events, got %d", len(allEvs))
	}
	if allEvs[1].EventID != evs2[0].EventID || allEvs[2].EventID != evs2[1].EventID {
		t.Fatalf("resumed event_ids do not match full-parse event_ids")
	}

	// Verify Since filter works.
	since := time.Date(2026, 12, 7, 10, 5, 30, 0, time.UTC)
	optsFull.Since = &since
	sinceEvs, _, err := ParseUsageFile(logPath, optsFull)
	if err != nil {
		t.Fatal(err)
	}
	if len(sinceEvs) != 1 || sinceEvs[0].Model != "gemini-4-carbon" {
		t.Fatalf("expected 1 event after Since, got %+v", sinceEvs)
	}
}

func TestDiscoverTranscriptFiles_SkipsFullAndChunks(t *testing.T) {
	dir := t.TempDir()

	keep := filepath.Join(dir, "conv1", ".system_generated", "logs", "transcript.jsonl")
	skipFull := filepath.Join(dir, "conv1", ".system_generated", "logs", "transcript_full.jsonl")
	skipChunk := filepath.Join(dir, "conv1", ".system_generated", "logs", "chunks", "transcript.jsonl")

	for _, p := range []string{keep, skipFull, skipChunk} {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("{}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	found, err := DiscoverTranscriptFiles(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(found) != 1 || found[0] != keep {
		t.Fatalf("expected only %q, got %v", keep, found)
	}
}
