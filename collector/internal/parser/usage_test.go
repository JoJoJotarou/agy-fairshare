package parser

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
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
		RootID:    "t3:china0001-20x",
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

func TestParseUsageFile_FrozenEventIDTupleAndModelSlugValidation(t *testing.T) {
	// P1-15: event_id MUST depend ONLY on (root_id | conversation_id | step_index | step_type),
	// independent of mutable absolute file path or corrected token counts!
	dirA := t.TempDir()
	dirB := t.TempDir()
	pathA := filepath.Join(dirA, "conv-42", ".system_generated", "logs", "transcript.jsonl")
	pathB := filepath.Join(dirB, "conv-42", ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(pathA), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(pathB), 0o755); err != nil {
		t.Fatal(err)
	}

	lineA := `{"step_index":7,"step_type":"planner_response","source":"MODEL","status":"DONE","model":"gemini-4-carbon-high","input_tokens":100,"output_tokens":20,"event_ts":"2026-12-07T14:00:00Z"}` + "\n"
	// Different path AND different corrected token count AND different timestamp -> SAME event_id!
	lineB := `{"step_index":7,"step_type":"planner_response","source":"MODEL","status":"DONE","model":"gemini-4-carbon-high","input_tokens":999,"output_tokens":88,"event_ts":"2026-12-07T14:00:05Z"}` + "\n"
	if err := os.WriteFile(pathA, []byte(lineA), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pathB, []byte(lineB), 0o600); err != nil {
		t.Fatal(err)
	}

	evA, _, err := ParseUsageFile(pathA, ParseUsageOptions{ClientApp: "antigravity-app", RootID: "agy_app", OS: "macos"})
	if err != nil || len(evA) != 1 {
		t.Fatalf("parse A failed: len=%d err=%v", len(evA), err)
	}
	evB, _, err := ParseUsageFile(pathB, ParseUsageOptions{ClientApp: "antigravity-app", RootID: "agy_app", OS: "macos"})
	if err != nil || len(evB) != 1 {
		t.Fatalf("parse B failed: len=%d err=%v", len(evB), err)
	}

	wantID := ComputeEventID("agy_app", "conv-42", "7", "planner_response")
	if evA[0].EventID != wantID || evB[0].EventID != wantID {
		t.Fatalf("event_id did not match frozen tuple: gotA=%s gotB=%s want=%s", evA[0].EventID, evB[0].EventID, wantID)
	}

	// P1-15: strict model slug validation MUST reject '@', whitespace, '..', raw paths, and uppercase.
	invalidModels := []string{
		"alice@gmail.com",
		"gemini 4 carbon",
		"../etc/passwd",
		"gemini/../evil",
		"/usr/local/bin/model",
		"users/alice/secret/model",
		"https://evil.example/model",
		"c:/windows/system32",
		"Gemini-Uppercase",
		"",
	}
	for _, bad := range invalidModels {
		if IsValidModelSlug(bad) {
			t.Fatalf("expected invalid model slug %q to be rejected", bad)
		}
		line := `{"step_index":1,"source":"MODEL","status":"DONE","model":` + mustJSON(t, bad) + `,"input_tokens":100,"output_tokens":50,"event_ts":"2026-12-07T14:00:00Z"}`
		if _, ok := ParseUsageLine([]byte(line), "antigravity-app", "macos", "agy_app", "conv-1", 0, nil); ok {
			t.Fatalf("expected ParseUsageLine to reject invalid model %q", bad)
		}
	}

	validModels := []string{
		"gemini-4-carbon-high",
		"claude-sonnet-5-5",
		"google/gemini-2.5-pro",
		"gemini:2.5-flash_001",
	}
	for _, good := range validModels {
		if !IsValidModelSlug(good) {
			t.Fatalf("expected valid model slug %q to be accepted", good)
		}
	}
}

func TestParseUsageFileDetailed_RotationTruncationAndInPlaceOverwriteRewind(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "conv-rot", ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(logPath), 0o755); err != nil {
		t.Fatal(err)
	}

	line1 := `{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":111,"output_tokens":11,"event_ts":"2026-12-07T10:00:00Z"}` + "\n"
	if err := os.WriteFile(logPath, []byte(line1), 0o600); err != nil {
		t.Fatal(err)
	}

	res1, err := ParseUsageFileDetailed(logPath, ParseUsageOptions{
		ClientApp: "antigravity-app",
		RootID:    "agy_app",
		OS:        "macos",
	})
	if err != nil || len(res1.Events) != 1 || res1.FileID == "" || res1.TailFingerprint == "" {
		t.Fatalf("initial detailed parse failed: res=%+v err=%v", res1, err)
	}

	// 1. Same-size in-place overwrite (same inode, same byte length, different content!) -> MUST rewind via TailFingerprint!
	lineOverwrite := `{"step_index":2,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":222,"output_tokens":22,"event_ts":"2026-12-07T10:05:00Z"}` + "\n"
	if len(lineOverwrite) != len(line1) {
		t.Fatalf("test setup error: overwrite length mismatch %d != %d", len(lineOverwrite), len(line1))
	}
	f, err := os.OpenFile(logPath, os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(lineOverwrite); err != nil {
		f.Close()
		t.Fatal(err)
	}
	f.Close()

	res2, err := ParseUsageFileDetailed(logPath, ParseUsageOptions{
		ClientApp:               "antigravity-app",
		RootID:                  "agy_app",
		OS:                      "macos",
		Offset:                  res1.NextOffset,
		ExpectedFileID:          res1.FileID,
		ExpectedTailFingerprint: res1.TailFingerprint,
	})
	if err != nil {
		t.Fatalf("overwrite parse failed: %v", err)
	}
	if !res2.Rewound || len(res2.Events) != 1 || res2.Events[0].InputTokens != 222 {
		t.Fatalf("expected rewind on same-size in-place overwrite, got rewound=%v events=%+v", res2.Rewound, res2.Events)
	}

	// 2. Rotation via rename (new FileID, LARGER file so size >= offset!) -> MUST rewind via FileID!
	// Hold old fd open on Unix so the OS cannot reuse the old inode; on Windows move the old file aside.
	var oldFD *os.File
	if runtime.GOOS != "windows" {
		var openErr error
		oldFD, openErr = os.Open(logPath)
		if openErr != nil {
			t.Fatal(openErr)
		}
		defer oldFD.Close()
	}

	rotated := filepath.Join(filepath.Dir(logPath), "transcript.rotated.jsonl")
	line3 := `{"step_index":3,"source":"MODEL","status":"DONE","model":"gemini-4-carbon","input_tokens":333,"output_tokens":33,"event_ts":"2026-12-07T10:10:00Z"}` + "\n" +
		`{"step_index":4,"source":"MODEL","status":"DONE","model":"gemini-4-carbon","input_tokens":444,"output_tokens":44,"event_ts":"2026-12-07T10:11:00Z"}` + "\n"
	if err := os.WriteFile(rotated, []byte(line3), 0o600); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS == "windows" {
		if err := os.Rename(logPath, logPath+".old"); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Rename(rotated, logPath); err != nil {
		t.Fatal(err)
	}

	res3, err := ParseUsageFileDetailed(logPath, ParseUsageOptions{
		ClientApp:               "antigravity-app",
		RootID:                  "agy_app",
		OS:                      "macos",
		Offset:                  res2.NextOffset,
		ExpectedFileID:          res2.FileID,
		ExpectedTailFingerprint: res2.TailFingerprint,
	})
	if err != nil {
		t.Fatalf("rotated parse failed: %v", err)
	}
	if !res3.Rewound || len(res3.Events) != 2 || res3.Events[0].InputTokens != 333 || res3.Events[1].InputTokens != 444 {
		t.Fatalf("expected rewind on file rotation (new inode), got rewound=%v events=%+v", res3.Rewound, res3.Events)
	}
}

func TestInspectTranscriptEOF_StopsAtLastCompleteNewline(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "transcript.jsonl")
	line1 := `{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":100,"output_tokens":50,"event_ts":"2026-12-07T10:00:00Z"}` + "\n"
	partial := `{"step_index":2,"source":"MODEL"`
	if err := os.WriteFile(logPath, []byte(line1+partial), 0o600); err != nil {
		t.Fatal(err)
	}

	info, err := InspectTranscriptEOF(logPath)
	if err != nil {
		t.Fatalf("InspectTranscriptEOF failed: %v", err)
	}
	if info.Offset != int64(len(line1)) {
		t.Fatalf("expected EOF checkpoint offset=%d (before partial line), got %d", len(line1), info.Offset)
	}
	if info.FileID == "" || info.TailFingerprint == "" {
		t.Fatalf("expected FileID and TailFingerprint populated: %+v", info)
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

	opts := ParseUsageOptions{ClientApp: "antigravity-app", RootID: "agy_app", OS: "macos"}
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
	optsFull := ParseUsageOptions{ClientApp: "antigravity-app", RootID: "agy_app", OS: "macos", Offset: 0}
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

func TestParseUsageFile_SinceUntilHalfOpenRange(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "conv-range", ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(logPath), 0o755); err != nil {
		t.Fatal(err)
	}
	content := strings.Join([]string{
		`{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":10,"output_tokens":1,"event_ts":"2026-12-08T01:59:59Z"}`,
		`{"step_index":2,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":20,"output_tokens":1,"event_ts":"2026-12-08T02:00:00Z"}`,
		`{"step_index":3,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":30,"output_tokens":1,"event_ts":"2026-12-08T03:30:00Z"}`,
		`{"step_index":4,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":40,"output_tokens":1,"event_ts":"2026-12-08T04:00:00Z"}`,
		`{"step_index":5,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":50,"output_tokens":1,"event_ts":"2026-12-08T05:00:00Z"}`,
	}, "\n") + "\n"
	if err := os.WriteFile(logPath, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}

	t2 := time.Date(2026, 12, 8, 2, 0, 0, 0, time.UTC)
	t4 := time.Date(2026, 12, 8, 4, 0, 0, 0, time.UTC)

	// Half-open [02:00, 04:00) MUST include step 2 (02:00) and step 3 (03:30), exclude step 1 and step 4 (04:00)!
	seg1, _, err := ParseUsageFile(logPath, ParseUsageOptions{
		ClientApp: "antigravity-app",
		OS:        "macos",
		RootID:    "agy_app",
		Since:     &t2,
		Until:     &t4,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(seg1) != 2 || seg1[0].InputTokens != 20 || seg1[1].InputTokens != 30 {
		t.Fatalf("expected [02:00, 04:00) to match steps 2 & 3, got %+v", seg1)
	}

	// Next contiguous segment [04:00, +inf) starts cleanly at step 4 with zero overlap!
	seg2, _, err := ParseUsageFile(logPath, ParseUsageOptions{
		ClientApp: "antigravity-app",
		OS:        "macos",
		RootID:    "agy_app",
		Since:     &t4,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(seg2) != 2 || seg2[0].InputTokens != 40 || seg2[1].InputTokens != 50 {
		t.Fatalf("expected [04:00, +inf) to match steps 4 & 5, got %+v", seg2)
	}
}

func TestParseUsageFileDetailed_EventOffsets(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "conv-offsets", ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(logPath), 0o755); err != nil {
		t.Fatal(err)
	}

	l1 := `{"step_index":1,"source":"USER","status":"DONE","model":"gemini-4-neon","input_tokens":10,"output_tokens":1,"event_ts":"2026-12-08T01:00:00Z"}` + "\n"
	l2 := `{"step_index":2,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":20,"output_tokens":2,"event_ts":"2026-12-08T01:01:00Z"}` + "\n"
	l3 := "\n"
	l4 := `{"step_index":3,"source":"MODEL","status":"STREAMING","model":"gemini-4-neon","input_tokens":30,"output_tokens":3,"event_ts":"2026-12-08T01:02:00Z"}` + "\n"
	l5 := `{"step_index":4,"source":"MODEL","status":"DONE","model":"gemini-4-carbon","input_tokens":40,"output_tokens":4,"event_ts":"2026-12-08T01:03:00Z"}` + "\n"

	content := l1 + l2 + l3 + l4 + l5
	if err := os.WriteFile(logPath, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}

	opts := ParseUsageOptions{
		ClientApp: "antigravity-app",
		OS:        "macos",
		RootID:    "agy_app",
	}
	res, err := ParseUsageFileDetailed(logPath, opts)
	if err != nil {
		t.Fatalf("ParseUsageFileDetailed failed: %v", err)
	}
	if len(res.Events) != 2 || len(res.EventOffsets) != 2 {
		t.Fatalf("expected 2 events and 2 offsets, got events=%d offsets=%d", len(res.Events), len(res.EventOffsets))
	}
	wantOff0 := int64(len(l1))
	wantOff1 := int64(len(l1) + len(l2) + len(l3) + len(l4))
	if res.EventOffsets[0] != wantOff0 || res.EventOffsets[1] != wantOff1 {
		t.Fatalf("unexpected EventOffsets: got %v, want [%d %d]", res.EventOffsets, wantOff0, wantOff1)
	}

	// Resuming from mid-file offset preserves exact absolute byte offsets.
	resResume, err := ParseUsageFileDetailed(logPath, ParseUsageOptions{
		ClientApp:               "antigravity-app",
		OS:                      "macos",
		RootID:                  "agy_app",
		Offset:                  int64(len(l1) + len(l2)),
		ExpectedFileID:          res.FileID,
		ExpectedTailFingerprint: "",
	})
	if err != nil {
		t.Fatalf("resumed ParseUsageFileDetailed failed: %v", err)
	}
	if len(resResume.Events) != 1 || len(resResume.EventOffsets) != 1 {
		t.Fatalf("expected 1 resumed event and 1 offset, got events=%d offsets=%d", len(resResume.Events), len(resResume.EventOffsets))
	}
	if resResume.EventOffsets[0] != wantOff1 {
		t.Fatalf("unexpected resumed EventOffsets[0]: got %d, want %d", resResume.EventOffsets[0], wantOff1)
	}
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestParseUsageLine_FirstInt64ZeroFallbackAndThoughtsTokens(t *testing.T) {
	// 1. Top-level input_tokens=0 MUST NOT short-circuit nested usage.input_tokens=1500.
	lineZeroTop := `{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":0,"output_tokens":0,"usage":{"input_tokens":1500,"output_tokens":320},"event_ts":"2026-12-08T01:00:00Z"}`
	ev1, ok := ParseUsageLine([]byte(lineZeroTop), "antigravity-app", "macos", "agy_app", "conv-1", 0, nil)
	if !ok || ev1.InputTokens != 1500 || ev1.OutputTokens != 320 {
		t.Fatalf("expected nested non-zero tokens after top-level 0, got ok=%v ev=%+v", ok, ev1)
	}

	// 2. Outer > 0 still wins over nested value.
	lineOuterPos := `{"step_index":2,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":400,"usage":{"input_tokens":1500,"output_tokens":100},"event_ts":"2026-12-08T01:00:00Z"}`
	ev2, ok := ParseUsageLine([]byte(lineOuterPos), "antigravity-app", "macos", "agy_app", "conv-1", 0, nil)
	if !ok || ev2.InputTokens != 400 || ev2.OutputTokens != 100 {
		t.Fatalf("expected outer positive input_tokens=400 to win, got ok=%v ev=%+v", ok, ev2)
	}

	// 3. Gemini usageMetadata: promptTokenCount (2000) includes cachedContentTokenCount (1200) -> uncached input=800;
	//    thoughtsTokenCount (750) added to candidatesTokenCount (300) = 1050.
	lineGeminiThoughts := `{"step_index":3,"source":"MODEL","status":"DONE","model":"gemini-2.5-pro","usageMetadata":{"promptTokenCount":2000,"cachedContentTokenCount":1200,"candidatesTokenCount":300,"thoughtsTokenCount":750,"totalTokenCount":3050},"event_ts":"2026-12-08T01:00:00Z"}`
	ev3, ok := ParseUsageLine([]byte(lineGeminiThoughts), "antigravity-app", "macos", "agy_app", "conv-1", 0, nil)
	if !ok || ev3.InputTokens != 800 || ev3.CacheReadTokens != 1200 || ev3.OutputTokens != 1050 {
		t.Fatalf("expected uncached input=800 (2000-1200), cache_read=1200, output=1050 (300+750), got ok=%v ev=%+v", ok, ev3)
	}

	// 3b. Antigravity flat input_tokens MUST NOT subtract cache_read_tokens (already uncached-only).
	lineAgyFlat := `{"step_index":30,"source":"MODEL","status":"DONE","model":"claude-sonnet-4-5","usage":{"input_tokens":3149,"cache_read_tokens":16783,"output_tokens":420},"event_ts":"2026-12-08T01:00:00Z"}`
	evFlat, ok := ParseUsageLine([]byte(lineAgyFlat), "antigravity-app", "macos", "agy_app", "conv-1", 0, nil)
	if !ok || evFlat.InputTokens != 3149 || evFlat.CacheReadTokens != 16783 || evFlat.OutputTokens != 420 {
		t.Fatalf("flat input_tokens must NOT subtract cache_read_tokens: got ok=%v ev=%+v", ok, evFlat)
	}

	// 3c. Gemini promptTokenCount < cachedContentTokenCount clamps uncached input_tokens to 0 (>= 0).
	lineGeminiClamp := `{"step_index":31,"source":"MODEL","status":"DONE","model":"gemini-2.5-pro","usageMetadata":{"promptTokenCount":500,"cachedContentTokenCount":1200,"candidatesTokenCount":100},"event_ts":"2026-12-08T01:00:00Z"}`
	evClamp, ok := ParseUsageLine([]byte(lineGeminiClamp), "antigravity-app", "macos", "agy_app", "conv-1", 0, nil)
	if !ok || evClamp.InputTokens != 0 || evClamp.CacheReadTokens != 1200 || evClamp.OutputTokens != 100 {
		t.Fatalf("expected promptTokenCount clamped to >= 0, got ok=%v ev=%+v", ok, evClamp)
	}

	// 4. If output_tokens ALREADY includes thoughtsTokenCount (verified via total_tokens), do NOT double-count.
	lineAlreadyIncluded := `{"step_index":4,"source":"MODEL","status":"DONE","model":"gemini-2.5-pro","usage":{"input_tokens":1000,"output_tokens":900,"thoughtsTokenCount":600,"total_tokens":1900},"event_ts":"2026-12-08T01:00:00Z"}`
	ev4, ok := ParseUsageLine([]byte(lineAlreadyIncluded), "antigravity-app", "macos", "agy_app", "conv-1", 0, nil)
	if !ok || ev4.OutputTokens != 900 {
		t.Fatalf("expected thoughtsTokenCount NOT double-counted when already included in output_tokens, got ok=%v ev=%+v", ok, ev4)
	}
}

func TestParseUsageLine_MicroNanoTimestampsAndLargeStepIDPrecision(t *testing.T) {
	// Target time: 2026-12-08T10:20:30Z -> unix sec = 1796725230
	wantTime := time.Date(2026, 12, 8, 10, 20, 30, 0, time.UTC)
	sec := wantTime.Unix()
	ms := sec * 1_000
	us := sec * 1_000_000
	ns := sec * 1_000_000_000

	for name, tsVal := range map[string]int64{
		"seconds":      sec,
		"milliseconds": ms,
		"microseconds": us,
		"nanoseconds":  ns,
	} {
		line := `{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":100,"output_tokens":10,"timestamp":` + mustJSON(t, tsVal) + `}`
		ev, ok := ParseUsageLine([]byte(line), "antigravity-app", "macos", "agy_app", "conv-ts", 0, nil)
		if !ok || ev.EventTS != "2026-12-08T10:20:30Z" {
			t.Fatalf("%s timestamp (%d): expected 2026-12-08T10:20:30Z, got ok=%v ev=%+v", name, tsVal, ok, ev)
		}
	}

	// Large 64-bit integer step_id (> 2^53) MUST NOT collapse via float64 rounding!
	lineA := `{"step_id":9007199254740992,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":100,"output_tokens":10,"event_ts":"2026-12-08T10:20:30Z"}`
	lineB := `{"step_id":9007199254740993,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":100,"output_tokens":10,"event_ts":"2026-12-08T10:20:30Z"}`
	evA, okA := ParseUsageLine([]byte(lineA), "antigravity-app", "macos", "agy_app", "conv-big", 0, nil)
	evB, okB := ParseUsageLine([]byte(lineB), "antigravity-app", "macos", "agy_app", "conv-big", 0, nil)
	if !okA || !okB {
		t.Fatalf("expected both large step_id lines to parse, got okA=%v okB=%v", okA, okB)
	}
	if evA.EventID == evB.EventID {
		t.Fatalf("large 64-bit step_ids collided due to float64 rounding: %s", evA.EventID)
	}
	if wantB := ComputeEventID("agy_app", "conv-big", "9007199254740993", "model"); evB.EventID != wantB {
		t.Fatalf("step_id precision lost: got %s want %s", evB.EventID, wantB)
	}
}

func TestParseUsageFileDetailed_SkipsOversizedLineWithoutOOM(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "conv-huge", ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(logPath), 0o755); err != nil {
		t.Fatal(err)
	}

	line1 := `{"step_index":1,"source":"MODEL","status":"DONE","model":"gemini-4-neon","input_tokens":10,"output_tokens":1,"event_ts":"2026-12-08T01:00:00Z"}` + "\n"
	oversizedLine := `{"step_index":2,"blob":"` + strings.Repeat("a", int(maxUsageLineBytes)+1024) + `"}` + "\n"
	line3 := `{"step_index":3,"source":"MODEL","status":"DONE","model":"gemini-4-carbon","input_tokens":30,"output_tokens":3,"event_ts":"2026-12-08T01:02:00Z"}` + "\n"

	f, err := os.Create(logPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, part := range []string{line1, oversizedLine, line3} {
		if _, err := f.WriteString(part); err != nil {
			_ = f.Close()
			t.Fatal(err)
		}
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}

	res, err := ParseUsageFileDetailed(logPath, ParseUsageOptions{
		ClientApp: "antigravity-app",
		OS:        "macos",
		RootID:    "agy_app",
	})
	if err != nil {
		t.Fatalf("ParseUsageFileDetailed failed on oversized line: %v", err)
	}
	if len(res.Events) != 2 || res.Events[0].InputTokens != 10 || res.Events[1].InputTokens != 30 {
		t.Fatalf("expected oversized line skipped and surrounding events parsed, got %+v", res.Events)
	}
	wantOff1 := int64(len(line1) + len(oversizedLine))
	if res.EventOffsets[1] != wantOff1 {
		t.Fatalf("expected accurate offset after oversized line (%d), got %d", wantOff1, res.EventOffsets[1])
	}
	if res.NextOffset != int64(len(line1)+len(oversizedLine)+len(line3)) {
		t.Fatalf("unexpected NextOffset: got %d", res.NextOffset)
	}
}

func TestParseUsageFileDetailed_CheckpointCanceledAndDuplicateStepIndex(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "conv-real", ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(logPath), 0o755); err != nil {
		t.Fatal(err)
	}

	// 1. CHECKPOINT before any MODEL step -> skipped (no resolvable model).
	l0 := `{"step_index":0,"source":"SYSTEM","type":"CHECKPOINT","status":"DONE","model":null,"usage":{"input_tokens":50,"output_tokens":10},"timestamp":"2026-12-08T01:00:00Z"}` + "\n"
	// 2. MODEL/DONE establishes preceding model "gemini-4-carbon-high".
	l1 := `{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-carbon-high","usage":{"input_tokens":3149,"cache_read_tokens":16783,"output_tokens":200},"timestamp":"2026-12-08T01:01:00Z"}` + "\n"
	// 3. Duplicate step_index=1 (updated final row) -> MUST replace earlier step_index=1 with LAST valid row!
	l2 := `{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-4-carbon-high","usage":{"input_tokens":3500,"cache_read_tokens":16783,"output_tokens":450},"timestamp":"2026-12-08T01:01:05Z"}` + "\n"
	// 4. Invalid/STREAMING duplicate step_index=1 -> ignored, does NOT overwrite valid l2.
	l3 := `{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"STREAMING","model":"gemini-4-carbon-high","usage":{"input_tokens":9999,"output_tokens":999},"timestamp":"2026-12-08T01:01:06Z"}` + "\n"
	// 5. SYSTEM/CHECKPOINT with model:null and FINALIZED status -> inherits "gemini-4-carbon-high"!
	l4 := `{"step_index":2,"source":"SYSTEM","type":"CHECKPOINT","status":"FINALIZED","model":null,"usage":{"input_tokens":400,"output_tokens":80},"timestamp":"2026-12-08T01:02:00Z"}` + "\n"
	// 6. SYSTEM/CHECKPOINT with zero tokens -> skipped.
	l5 := `{"step_index":3,"source":"SYSTEM","type":"CHECKPOINT","status":"DONE","model":null,"usage":{"input_tokens":0,"output_tokens":0},"timestamp":"2026-12-08T01:02:30Z"}` + "\n"
	// 7. MODEL/CANCELED with model and positive tokens -> accepted!
	l6 := `{"step_index":4,"source":"MODEL","type":"PLANNER_RESPONSE","status":"CANCELED","model":"gemini-4-neon","usage":{"input_tokens":1200,"output_tokens":35},"timestamp":"2026-12-08T01:03:00Z"}` + "\n"
	// 8. GENERIC/CANCELED (non-MODEL) and zero-token MODEL/CANCELED -> skipped!
	l7 := `{"step_index":5,"source":"GENERIC","type":"GENERIC","status":"CANCELED","model":"gemini-4-neon","usage":{"input_tokens":100,"output_tokens":10},"timestamp":"2026-12-08T01:03:10Z"}` + "\n"
	l8 := `{"step_index":6,"source":"MODEL","type":"PLANNER_RESPONSE","status":"CANCELED","model":"gemini-4-neon","usage":{"input_tokens":0,"output_tokens":0},"timestamp":"2026-12-08T01:03:20Z"}` + "\n"
	l9 := `{"step_index":7,"source":"MODEL","type":"PLANNER_RESPONSE","status":"CANCELED","model":"","usage":{"input_tokens":100,"output_tokens":10},"timestamp":"2026-12-08T01:03:30Z"}` + "\n"

	content := l0 + l1 + l2 + l3 + l4 + l5 + l6 + l7 + l8 + l9
	if err := os.WriteFile(logPath, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}

	opts := ParseUsageOptions{
		ClientApp: "antigravity-app",
		OS:        "macos",
		RootID:    "agy_app",
	}
	res, err := ParseUsageFileDetailed(logPath, opts)
	if err != nil {
		t.Fatalf("ParseUsageFileDetailed failed: %v", err)
	}
	if len(res.Events) != 3 {
		t.Fatalf("expected 3 events (last valid step 1, checkpoint step 2, canceled model step 4), got %d: %+v", len(res.Events), res.Events)
	}

	// Event 0: last valid step_index=1 (l2 at offset len(l0)+len(l1)), NOT l1!
	if res.Events[0].InputTokens != 3500 || res.Events[0].CacheReadTokens != 16783 || res.Events[0].OutputTokens != 450 {
		t.Fatalf("expected last valid step_index=1 (3500/450), got %+v", res.Events[0])
	}
	if res.EventOffsets[0] != int64(len(l0)+len(l1)) {
		t.Fatalf("expected EventOffsets[0]=%d, got %d", len(l0)+len(l1), res.EventOffsets[0])
	}

	// Event 1: SYSTEM/CHECKPOINT inherited model gemini-4-carbon-high.
	if res.Events[1].Model != "gemini-4-carbon-high" || res.Events[1].InputTokens != 400 || res.Events[1].OutputTokens != 80 {
		t.Fatalf("expected CHECKPOINT to inherit gemini-4-carbon-high, got %+v", res.Events[1])
	}

	// Event 2: MODEL/CANCELED with positive tokens accepted.
	if res.Events[2].Model != "gemini-4-neon" || res.Events[2].InputTokens != 1200 || res.Events[2].OutputTokens != 35 {
		t.Fatalf("expected MODEL/CANCELED accepted, got %+v", res.Events[2])
	}

	// Incremental resume starting right at l6..l9 + a new CHECKPOINT at EOF MUST look back before startOffset
	// and inherit "gemini-4-neon" from l6!
	offsetBeforeCheckpoint := int64(len(content))
	l10 := `{"step_index":8,"source":"SYSTEM","type":"CHECKPOINT","status":"DONE","model":null,"usage":{"input_tokens":250,"output_tokens":40},"timestamp":"2026-12-08T01:04:00Z"}` + "\n"
	f, err := os.OpenFile(logPath, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(l10); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	_ = f.Close()

	resInc, err := ParseUsageFileDetailed(logPath, ParseUsageOptions{
		ClientApp: "antigravity-app",
		OS:        "macos",
		RootID:    "agy_app",
		Offset:    offsetBeforeCheckpoint,
	})
	if err != nil {
		t.Fatalf("incremental resume failed: %v", err)
	}
	if len(resInc.Events) != 1 || resInc.Events[0].Model != "gemini-4-neon" || resInc.Events[0].InputTokens != 250 {
		t.Fatalf("expected incremental CHECKPOINT to inherit preceding model gemini-4-neon, got %+v", resInc.Events)
	}
}

func TestFindPrecedingModel_Enforces16MiBLimit(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "conv-oversize", ".system_generated", "logs", "transcript.jsonl")
	if err := os.MkdirAll(filepath.Dir(logPath), 0o755); err != nil {
		t.Fatal(err)
	}

	padding := strings.Repeat("x", int(maxUsageLineBytes)+1024)
	oversizedModelRow := fmt.Sprintf(
		`{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","model":"claude-opus-4-6","usage":{"input_tokens":100,"output_tokens":20},"timestamp":"2026-12-08T01:00:00Z","blob":"%s"}`+"\n",
		padding,
	)
	checkpointRow := `{"step_index":2,"source":"SYSTEM","type":"CHECKPOINT","status":"DONE","model":null,"usage":{"input_tokens":50,"output_tokens":10},"timestamp":"2026-12-08T01:01:00Z"}` + "\n"

	// Case 1: Only an oversized (>16 MiB) MODEL row precedes CHECKPOINT -> MUST NOT inherit its model!
	if err := os.WriteFile(logPath, []byte(oversizedModelRow+checkpointRow), 0o600); err != nil {
		t.Fatal(err)
	}
	resInc, err := ParseUsageFileDetailed(logPath, ParseUsageOptions{
		ClientApp: "antigravity-app",
		OS:        "macos",
		RootID:    "agy_app",
		Offset:    int64(len(oversizedModelRow)),
	})
	if err != nil {
		t.Fatalf("ParseUsageFileDetailed (no valid preceding) failed: %v", err)
	}
	if len(resInc.Events) != 0 {
		t.Fatalf("expected 0 events when only >16 MiB MODEL row precedes CHECKPOINT, got %+v", resInc.Events)
	}

	// Case 2: Valid MODEL row -> oversized (>16 MiB) MODEL row -> CHECKPOINT.
	// Both full parse and incremental parse MUST skip the >16 MiB row and inherit the earlier valid model.
	validEarlierRow := `{"step_index":0,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","model":"gemini-2.5-pro","usage":{"input_tokens":200,"output_tokens":30},"timestamp":"2026-12-08T00:59:00Z"}` + "\n"
	content := validEarlierRow + oversizedModelRow + checkpointRow
	if err := os.WriteFile(logPath, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}

	fullRes, err := ParseUsageFileDetailed(logPath, ParseUsageOptions{
		ClientApp: "antigravity-app",
		OS:        "macos",
		RootID:    "agy_app",
	})
	if err != nil {
		t.Fatalf("full parse failed: %v", err)
	}
	incRes, err := ParseUsageFileDetailed(logPath, ParseUsageOptions{
		ClientApp: "antigravity-app",
		OS:        "macos",
		RootID:    "agy_app",
		Offset:    int64(len(validEarlierRow) + len(oversizedModelRow)),
	})
	if err != nil {
		t.Fatalf("incremental parse failed: %v", err)
	}
	if len(fullRes.Events) != 2 || fullRes.Events[1].Model != "gemini-2.5-pro" {
		t.Fatalf("expected full parse to inherit gemini-2.5-pro, got %+v", fullRes.Events)
	}
	if len(incRes.Events) != 1 || incRes.Events[0].Model != "gemini-2.5-pro" {
		t.Fatalf("expected incremental parse to skip >16 MiB row and inherit gemini-2.5-pro, got %+v", incRes.Events)
	}
	if incRes.Events[0].StepKey != "agy_app:conv-oversize:2:checkpoint" {
		t.Fatalf("expected StepKey agy_app:conv-oversize:2:checkpoint, got %q", incRes.Events[0].StepKey)
	}
	rawJSON, err := json.Marshal(incRes.Events[0])
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(rawJSON), "step_key") || strings.Contains(string(rawJSON), "StepKey") {
		t.Fatalf("UsageEvent JSON MUST NOT serialize StepKey: %s", string(rawJSON))
	}
}
