package parser

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
)

const (
	tailFingerprintWindowBytes int64 = 256
	maxUsageLineBytes          int64 = 16 << 20 // 16 MiB cap per JSONL line to prevent OOM
)

var validModelSlugRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._:/-]{0,127}$`)

// ParseUsageOptions configures incremental JSONL parsing for a single transcript file.
type ParseUsageOptions struct {
	ClientApp               string
	OS                      string
	RootID                  string // Stable root identifier (e.g. WatchRoot.SourceRootID or "t3:<instance>").
	ConversationID          string // Optional override; defaults to record/path conversation ID.
	Offset                  int64
	ExpectedFileID          string // If non-empty and differs from opened handle's FileID, rewind to 0.
	ExpectedTailFingerprint string // If non-empty and differs from pre-offset fingerprint, rewind to 0.
	Since                   *time.Time
	Until                   *time.Time // Optional exclusive upper bound: keeps events in [Since, Until).
}

// ParseUsageResult returns parsed events along with verified handle-scoped checkpoint metadata.
type ParseUsageResult struct {
	Events          []model.UsageEvent
	EventOffsets    []int64
	EventEndOffsets []int64
	NextOffset      int64
	Size            int64
	ModTimeUnix     int64
	FileID          string
	TailFingerprint string
	Rewound         bool
}

// EOFCheckpointInfo describes the last complete newline boundary at/near EOF for an opened file.
type EOFCheckpointInfo struct {
	Offset          int64
	Size            int64
	ModTimeUnix     int64
	FileID          string
	TailFingerprint string
}

// DiscoverTranscriptFiles recursively finds Antigravity transcript.jsonl files under rootDir,
// strictly skipping transcript_full.jsonl and anything under logs/chunks/.
func DiscoverTranscriptFiles(rootDir string) ([]string, error) {
	info, err := os.Stat(rootDir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	if !info.IsDir() {
		return nil, nil
	}

	var files []string
	err = filepath.WalkDir(rootDir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			// Skip unreadable subdirectories gracefully.
			return nil
		}
		name := d.Name()
		if d.IsDir() {
			if name == "chunks" {
				return filepath.SkipDir
			}
			return nil
		}
		if name != "transcript.jsonl" {
			return nil
		}
		// Double-check parent path does not pass through a chunks directory.
		slashed := filepath.ToSlash(path)
		if strings.Contains(slashed, "/chunks/") {
			return nil
		}
		files = append(files, path)
		return nil
	})
	sort.Strings(files)
	return files, err
}

// ExtractConversationID derives a stable, path-prefix-independent conversation identifier
// from a transcript path such as <brain>/<conv-id>/.system_generated/logs/transcript.jsonl.
func ExtractConversationID(path string) string {
	dir := filepath.Dir(filepath.Clean(path))
	for i := 0; i < 4; i++ {
		base := filepath.Base(dir)
		if base == "" || base == "." || base == string(filepath.Separator) {
			break
		}
		lower := strings.ToLower(base)
		if lower == "logs" || lower == ".system_generated" || lower == "transcripts" {
			parent := filepath.Dir(dir)
			if parent == dir {
				break
			}
			dir = parent
			continue
		}
		return base
	}
	return filepath.Base(filepath.Dir(filepath.Clean(path)))
}

// IsValidModelSlug validates an extracted model slug against the strict allowlist regex,
// rejecting '@', whitespace, path traversal ('..'), URI schemes, or raw filesystem paths.
func IsValidModelSlug(s string) bool {
	if len(s) == 0 || len(s) > 128 {
		return false
	}
	if !validModelSlugRe.MatchString(s) {
		return false
	}
	if strings.Contains(s, "..") || strings.Contains(s, "//") || strings.Contains(s, ":/") {
		return false
	}
	if strings.HasSuffix(s, "/") || strings.Count(s, "/") > 1 {
		return false
	}
	return true
}

// ComputeTailFingerprint computes the SHA-256 hex digest of the last min(offset, 256) bytes
// immediately preceding offset on the already-opened file handle.
func ComputeTailFingerprint(f *os.File, offset int64) (string, error) {
	if offset <= 0 {
		return "", nil
	}
	window := offset
	if window > tailFingerprintWindowBytes {
		window = tailFingerprintWindowBytes
	}
	start := offset - window
	buf := make([]byte, window)
	n, err := f.ReadAt(buf, start)
	if err != nil && err != io.EOF {
		return "", fmt.Errorf("read tail fingerprint at %d: %w", start, err)
	}
	if int64(n) != window {
		return "", fmt.Errorf("short read for tail fingerprint: got %d want %d", n, window)
	}
	sum := sha256.Sum256(buf)
	return hex.EncodeToString(sum[:]), nil
}

// TailFingerprintAt opens path and computes the pre-offset tail fingerprint at offset.
func TailFingerprintAt(path string, offset int64) (string, error) {
	if offset <= 0 {
		return "", nil
	}
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	return ComputeTailFingerprint(f, offset)
}

// InspectTranscriptEOF opens path once and returns the offset of the last complete
// newline-terminated boundary at/near EOF along with its FileID and TailFingerprint.
// Used on first-install live scans and conflict suppression so historical or conflicting
// lines are never emitted while partial trailing lines remain safely resumable.
func InspectTranscriptEOF(path string) (EOFCheckpointInfo, error) {
	f, err := os.Open(path)
	if err != nil {
		return EOFCheckpointInfo{}, fmt.Errorf("open usage log %q: %w", path, err)
	}
	defer f.Close()

	st, err := f.Stat()
	if err != nil {
		return EOFCheckpointInfo{}, fmt.Errorf("stat usage log %q: %w", path, err)
	}
	fileID := fsutil.FileIDFromFile(f, st)
	size := st.Size()

	eofOffset, err := findLastNewlineBoundary(f, size)
	if err != nil {
		return EOFCheckpointInfo{}, err
	}
	tailFP, err := ComputeTailFingerprint(f, eofOffset)
	if err != nil {
		return EOFCheckpointInfo{}, err
	}

	return EOFCheckpointInfo{
		Offset:          eofOffset,
		Size:            size,
		ModTimeUnix:     st.ModTime().UnixNano(),
		FileID:          fileID,
		TailFingerprint: tailFP,
	}, nil
}

func findLastNewlineBoundary(f *os.File, size int64) (int64, error) {
	if size <= 0 {
		return 0, nil
	}
	const chunkSize int64 = 64 * 1024
	buf := make([]byte, chunkSize)
	pos := size
	for pos > 0 {
		readLen := chunkSize
		if pos < readLen {
			readLen = pos
		}
		start := pos - readLen
		n, err := f.ReadAt(buf[:readLen], start)
		if err != nil && err != io.EOF {
			return 0, fmt.Errorf("scan newline boundary at %d: %w", start, err)
		}
		if idx := bytes.LastIndexByte(buf[:n], '\n'); idx >= 0 {
			return start + int64(idx) + 1, nil
		}
		pos = start
	}
	return 0, nil
}

// ParseUsageFile parses finalized MODEL usage records starting from opts.Offset.
// It only advances nextOffset past complete newline-terminated lines so partially written
// streaming lines are cleanly picked up on the next read.
func ParseUsageFile(path string, opts ParseUsageOptions) ([]model.UsageEvent, int64, error) {
	res, err := ParseUsageFileDetailed(path, opts)
	if err != nil {
		return res.Events, res.NextOffset, err
	}
	return res.Events, res.NextOffset, nil
}

// ParseUsageFileDetailed opens path once, verifies file identity and pre-offset tail fingerprint
// on the already-opened handle (rewinding to 0 on rotation, truncation, or in-place overwrite),
// and parses finalized MODEL usage records from the verified offset.
func ParseUsageFileDetailed(path string, opts ParseUsageOptions) (ParseUsageResult, error) {
	f, err := os.Open(path)
	if err != nil {
		return ParseUsageResult{NextOffset: opts.Offset}, fmt.Errorf("open usage log %q: %w", path, err)
	}
	defer f.Close()

	st, err := f.Stat()
	if err != nil {
		return ParseUsageResult{NextOffset: opts.Offset}, fmt.Errorf("stat usage log %q: %w", path, err)
	}

	size := st.Size()
	actualFileID := fsutil.FileIDFromFile(f, st)

	startOffset := opts.Offset
	rewound := false
	if startOffset < 0 || startOffset > size {
		startOffset = 0
		rewound = true
	} else if startOffset > 0 {
		if opts.ExpectedFileID != "" && actualFileID != "" && opts.ExpectedFileID != actualFileID {
			startOffset = 0
			rewound = true
		} else if opts.ExpectedTailFingerprint != "" {
			actualFP, fpErr := ComputeTailFingerprint(f, startOffset)
			if fpErr != nil || actualFP != opts.ExpectedTailFingerprint {
				startOffset = 0
				rewound = true
			}
		}
	}

	// Fast path: if file has not grown past startOffset and did not rewind, nothing new to read.
	if !rewound && startOffset == size {
		tailFP := opts.ExpectedTailFingerprint
		if startOffset > 0 && tailFP == "" {
			tailFP, _ = ComputeTailFingerprint(f, startOffset)
		}
		return ParseUsageResult{
			NextOffset:      startOffset,
			Size:            size,
			ModTimeUnix:     st.ModTime().UnixNano(),
			FileID:          actualFileID,
			TailFingerprint: tailFP,
			Rewound:         false,
		}, nil
	}

	if startOffset > 0 {
		if _, err := f.Seek(startOffset, io.SeekStart); err != nil {
			return ParseUsageResult{NextOffset: opts.Offset}, fmt.Errorf("seek usage log %q to %d: %w", path, startOffset, err)
		}
	} else {
		if _, err := f.Seek(0, io.SeekStart); err != nil {
			return ParseUsageResult{NextOffset: opts.Offset}, fmt.Errorf("seek usage log %q to 0: %w", path, err)
		}
	}

	normOS := opts.OS
	if normOS == "" {
		normOS = config.NormalizeOS(runtime.GOOS)
	} else {
		normOS = config.NormalizeOS(normOS)
	}

	rootID := strings.TrimSpace(opts.RootID)
	if rootID == "" {
		rootID = strings.TrimSpace(opts.ClientApp)
	}
	if rootID == "" {
		rootID = "default"
	}

	fallbackConvID := strings.TrimSpace(opts.ConversationID)
	if fallbackConvID == "" {
		fallbackConvID = ExtractConversationID(path)
	}

	reader := bufio.NewReaderSize(f, 64*1024)
	curOffset := startOffset
	var entries []parsedUsageEntry
	lastIdxByKey := make(map[string]int)
	lastModel := ""
	checkedPrecedingModel := false

	for {
		lineStart := curOffset
		lineBytes, nRead, complete, oversized, err := readLineBounded(reader, maxUsageLineBytes)
		if nRead > 0 {
			// Only consume complete newline-terminated lines to avoid skipping half-written JSONL lines.
			if !complete {
				break
			}
			curOffset += nRead
			if !oversized {
				trimmed := bytes.TrimSpace(lineBytes)
				if len(trimmed) > 0 {
					if rec, ok := parseUsageRecord(trimmed); ok {
						if isModelSource(rec) {
							if m := extractModel(rec); m != "" {
								lastModel = m
							}
						}
						fallbackModel := ""
						if isSystemCheckpoint(rec) && extractModel(rec) == "" {
							if lastModel == "" && startOffset > 0 && !checkedPrecedingModel {
								lastModel = findPrecedingModel(f, startOffset)
								checkedPrecedingModel = true
							}
							fallbackModel = lastModel
						}
						if ev, dedupeKey, ok := parseUsageRecordInRange(rec, opts.ClientApp, normOS, rootID, fallbackConvID, lineStart, opts.Since, opts.Until, fallbackModel); ok {
							if prevIdx, dup := lastIdxByKey[dedupeKey]; dup {
								entries[prevIdx].active = false
							}
							lastIdxByKey[dedupeKey] = len(entries)
							entries = append(entries, parsedUsageEntry{
								ev:        ev,
								offset:    lineStart,
								endOffset: curOffset,
								dedupeKey: dedupeKey,
								active:    true,
							})
						}
					}
				}
			}
		}
		if err != nil {
			if err == io.EOF {
				break
			}
			events, eventOffsets, eventEndOffsets := collectActiveEntries(entries)
			return ParseUsageResult{
				Events:          events,
				EventOffsets:    eventOffsets,
				EventEndOffsets: eventEndOffsets,
				NextOffset:      curOffset,
				Size:            size,
				ModTimeUnix:     st.ModTime().UnixNano(),
				FileID:          actualFileID,
				Rewound:         rewound,
			}, fmt.Errorf("read usage log %q: %w", path, err)
		}
	}

	events, eventOffsets, eventEndOffsets := collectActiveEntries(entries)

	tailFP, err := ComputeTailFingerprint(f, curOffset)
	if err != nil {
		return ParseUsageResult{
			Events:          events,
			EventOffsets:    eventOffsets,
			EventEndOffsets: eventEndOffsets,
			NextOffset:      curOffset,
			Size:            size,
			ModTimeUnix:     st.ModTime().UnixNano(),
			FileID:          actualFileID,
			Rewound:         rewound,
		}, err
	}

	return ParseUsageResult{
		Events:          events,
		EventOffsets:    eventOffsets,
		EventEndOffsets: eventEndOffsets,
		NextOffset:      curOffset,
		Size:            size,
		ModTimeUnix:     st.ModTime().UnixNano(),
		FileID:          actualFileID,
		TailFingerprint: tailFP,
		Rewound:         rewound,
	}, nil
}

type parsedUsageEntry struct {
	ev        model.UsageEvent
	offset    int64
	endOffset int64
	dedupeKey string
	active    bool
}

func collectActiveEntries(entries []parsedUsageEntry) ([]model.UsageEvent, []int64, []int64) {
	events := make([]model.UsageEvent, 0, len(entries))
	eventOffsets := make([]int64, 0, len(entries))
	eventEndOffsets := make([]int64, 0, len(entries))
	for _, ent := range entries {
		if !ent.active {
			continue
		}
		events = append(events, ent.ev)
		eventOffsets = append(eventOffsets, ent.offset)
		eventEndOffsets = append(eventEndOffsets, ent.endOffset)
	}
	return events, eventOffsets, eventEndOffsets
}

// readLineBounded reads up to a '\n' terminator while capping buffered memory at maxBytes.
// If a line exceeds maxBytes, it continues draining until '\n' (or EOF) without buffering more bytes,
// returning oversized=true so callers can safely skip it while advancing byte offsets accurately.
func readLineBounded(r *bufio.Reader, maxBytes int64) (line []byte, bytesRead int64, complete bool, oversized bool, err error) {
	var buf bytes.Buffer
	for {
		frag, readErr := r.ReadSlice('\n')
		bytesRead += int64(len(frag))
		if !oversized {
			if int64(buf.Len())+int64(len(frag)) > maxBytes {
				oversized = true
				buf.Reset()
			} else if len(frag) > 0 {
				buf.Write(frag)
			}
		}
		if readErr == nil {
			if oversized {
				return nil, bytesRead, true, true, nil
			}
			return buf.Bytes(), bytesRead, true, false, nil
		}
		if readErr == bufio.ErrBufferFull {
			continue
		}
		if oversized {
			return nil, bytesRead, false, true, readErr
		}
		return buf.Bytes(), bytesRead, false, false, readErr
	}
}

// ParseUsageLine parses a single finalized JSONL record into a strictly anonymized UsageEvent.
// Returns (event, true) only for finalized MODEL/DONE entries with tokens > 0, valid model slug,
// and non-BYOM models with event_ts >= since (when since != nil).
func ParseUsageLine(line []byte, clientApp, normOS, rootID, fallbackConversationID string, lineByteOffset int64, since *time.Time) (model.UsageEvent, bool) {
	return ParseUsageLineInRange(line, clientApp, normOS, rootID, fallbackConversationID, lineByteOffset, since, nil)
}

// ParseUsageLineInRange parses a single finalized JSONL record into a strictly anonymized UsageEvent,
// filtering event_ts into the half-open interval [since, until) when bounds are non-nil.
func ParseUsageLineInRange(line []byte, clientApp, normOS, rootID, fallbackConversationID string, lineByteOffset int64, since, until *time.Time) (model.UsageEvent, bool) {
	rec, ok := parseUsageRecord(line)
	if !ok {
		return model.UsageEvent{}, false
	}
	ev, _, ok := parseUsageRecordInRange(rec, clientApp, normOS, rootID, fallbackConversationID, lineByteOffset, since, until, "")
	return ev, ok
}

func parseUsageRecord(line []byte) (map[string]any, bool) {
	var raw map[string]any
	dec := json.NewDecoder(bytes.NewReader(line))
	dec.UseNumber()
	if err := dec.Decode(&raw); err != nil || raw == nil {
		return nil, false
	}

	// Unwrap optional nested "step" container if present.
	if nested, ok := asMap(raw["step"]); ok {
		return mergeMaps(raw, nested), true
	}
	return raw, true
}

func parseUsageRecordInRange(rec map[string]any, clientApp, normOS, rootID, fallbackConversationID string, lineByteOffset int64, since, until *time.Time, fallbackModel string) (model.UsageEvent, string, bool) {
	// 1. Check source & status:
	//    - MODEL steps accept finalized statuses (DONE/COMPLETED/FINALIZED/3,5,6,7) OR CANCELED when model+tokens > 0.
	//    - SYSTEM/CHECKPOINT steps accept finalized statuses (DONE/COMPLETED/FINALIZED/3,5,6,7) when tokens > 0.
	isModel := isModelSource(rec)
	isCheckpoint := !isModel && isSystemCheckpoint(rec)
	if !isModel && !isCheckpoint {
		return model.UsageEvent{}, "", false
	}
	if isCheckpoint {
		if !isFinalizedStatus(rec) {
			return model.UsageEvent{}, "", false
		}
	} else if !isFinalizedStatus(rec) && !isCanceledStatus(rec) {
		return model.UsageEvent{}, "", false
	}

	// 3. Extract model name (inheriting preceding MODEL step's model for CHECKPOINT),
	//    skip *byom* models, and enforce strict slug validation.
	modelName := extractModel(rec)
	if modelName == "" && isCheckpoint {
		modelName = strings.TrimSpace(fallbackModel)
	}
	if modelName == "" {
		return model.UsageEvent{}, "", false
	}
	if strings.Contains(strings.ToLower(modelName), "byom") {
		return model.UsageEvent{}, "", false
	}
	if !IsValidModelSlug(modelName) {
		return model.UsageEvent{}, "", false
	}

	// 4. Extract 4-bucket token counts (must total > 0, no negative values).
	inTok, cacheReadTok, cacheCreateTok, outTok := extractTokens(rec)
	if inTok < 0 || cacheReadTok < 0 || cacheCreateTok < 0 || outTok < 0 {
		return model.UsageEvent{}, "", false
	}
	if inTok+cacheReadTok+cacheCreateTok+outTok == 0 {
		return model.UsageEvent{}, "", false
	}

	// 5. Parse and UTC-normalize timestamp.
	ts, ok := extractTimestamp(rec)
	if !ok {
		return model.UsageEvent{}, "", false
	}
	tsUTC := ts.UTC()
	if since != nil && tsUTC.Before(since.UTC()) {
		return model.UsageEvent{}, "", false
	}
	if until != nil && !tsUTC.Before(until.UTC()) {
		return model.UsageEvent{}, "", false
	}
	eventTS := tsUTC.Format("2006-01-02T15:04:05Z")

	// 6. Compute deterministic 64-hex SHA-256 event_id from frozen contract tuple:
	//    sha256(root_id | conversation_id | step_index | step_type)
	convID := extractConversationIDFromRecord(rec, fallbackConversationID)
	stepIndex, hasExplicitStep := extractStepIDWithExplicit(rec, lineByteOffset)
	stepType := extractStepType(rec)
	eventID := ComputeEventID(rootID, convID, stepIndex, stepType)

	dedupeKey := eventID
	stepKey := ""
	if hasExplicitStep {
		// Keep dedupeKey and StepKey 1:1 with the frozen (rootID, convID, stepIndex, stepType)
		// event_id contract so full parse, pre-flush spool, and post-flush Hub dedupe agree
		// identically and distinct roots never collide.
		stepKey = fmt.Sprintf("%s:%s:%s:%s",
			strings.TrimSpace(rootID),
			strings.TrimSpace(convID),
			strings.TrimSpace(stepIndex),
			strings.TrimSpace(stepType),
		)
	}

	if clientApp == "" {
		clientApp = "acp-other"
	}
	if normOS == "" {
		normOS = config.NormalizeOS(runtime.GOOS)
	}

	return model.UsageEvent{
		SchemaVersion:       model.SchemaVersion,
		EventID:             eventID,
		OS:                  normOS,
		ClientApp:           clientApp,
		Model:               modelName,
		InputTokens:         inTok,
		CacheReadTokens:     cacheReadTok,
		CacheCreationTokens: cacheCreateTok,
		OutputTokens:        outTok,
		EventTS:             eventTS,
		StepKey:             stepKey,
	}, dedupeKey, true
}

// ComputeEventID computes a deterministic 32-byte (64 lowercase hex chars) SHA-256 digest
// from the frozen v2.1 contract tuple (root_id | conversation_id | step_index | step_type),
// matching usage-event.schema.json (^[0-9a-f]{64}$).
func ComputeEventID(rootID, conversationID, stepIndex, stepType string) string {
	payload := fmt.Sprintf("%s|%s|%s|%s",
		strings.TrimSpace(rootID),
		strings.TrimSpace(conversationID),
		strings.TrimSpace(stepIndex),
		strings.TrimSpace(stepType),
	)
	sum := sha256.Sum256([]byte(payload))
	return hex.EncodeToString(sum[:32])
}

func extractConversationIDFromRecord(rec map[string]any, fallback string) string {
	for _, k := range []string{"conversation_id", "conversationId", "trajectory_id", "trajectoryId", "cascade_id", "cascadeId", "session_id", "sessionId"} {
		if s, ok := asNonEmptyString(rec[k]); ok {
			return s
		}
	}
	if meta, ok := asMap(rec["metadata"]); ok {
		for _, k := range []string{"conversation_id", "conversationId", "trajectory_id", "trajectoryId", "cascade_id", "cascadeId", "session_id", "sessionId"} {
			if s, ok := asNonEmptyString(meta[k]); ok {
				return s
			}
		}
	}
	if fallback != "" {
		return fallback
	}
	return "unknown"
}

func extractStepType(rec map[string]any) string {
	for _, k := range []string{"step_type", "stepType", "type", "event_type", "eventType", "kind"} {
		if v, exists := rec[k]; exists && v != nil {
			s := strings.ToLower(strings.TrimSpace(fmt.Sprint(v)))
			if s != "" {
				return s
			}
		}
	}
	return "model"
}

func isModelSource(rec map[string]any) bool {
	for _, key := range []string{"source", "step_source", "stepSource", "role", "actor"} {
		if v, exists := rec[key]; exists && v != nil {
			s := strings.ToUpper(strings.TrimSpace(fmt.Sprint(v)))
			switch s {
			case "MODEL", "ASSISTANT", "CORTEX_STEP_SOURCE_MODEL", "2":
				return true
			default:
				return false
			}
		}
	}
	// If no explicit source field exists, check step type for planner/model response.
	for _, key := range []string{"type", "step_type", "stepType"} {
		if v, exists := rec[key]; exists && v != nil {
			s := strings.ToUpper(strings.TrimSpace(fmt.Sprint(v)))
			if strings.Contains(s, "PLANNER_RESPONSE") || strings.Contains(s, "MODEL") {
				return true
			}
		}
	}
	return false
}

func isSystemSource(rec map[string]any) bool {
	for _, key := range []string{"source", "step_source", "stepSource", "role", "actor"} {
		if v, exists := rec[key]; exists && v != nil {
			s := strings.ToUpper(strings.TrimSpace(fmt.Sprint(v)))
			switch s {
			case "SYSTEM", "CORTEX_STEP_SOURCE_SYSTEM":
				return true
			default:
				return false
			}
		}
	}
	return false
}

func isSystemCheckpoint(rec map[string]any) bool {
	if !isSystemSource(rec) {
		return false
	}
	for _, key := range []string{"type", "step_type", "stepType", "event_type", "eventType", "kind"} {
		if v, exists := rec[key]; exists && v != nil {
			s := strings.ToUpper(strings.TrimSpace(fmt.Sprint(v)))
			if s == "CHECKPOINT" || strings.HasSuffix(s, "_CHECKPOINT") {
				return true
			}
		}
	}
	return false
}

func extractStatusValue(rec map[string]any) (any, bool) {
	if val, exists := rec["status"]; exists && val != nil {
		return val, true
	}
	if v, ok := rec["step_status"]; ok && v != nil {
		return v, true
	}
	if meta, ok := asMap(rec["metadata"]); ok {
		if v, ok := meta["status"]; ok && v != nil {
			return v, true
		}
	}
	return nil, false
}

func isFinalizedStatus(rec map[string]any) bool {
	val, exists := extractStatusValue(rec)
	if !exists {
		return false
	}

	switch v := val.(type) {
	case json.Number:
		if n, err := v.Int64(); err == nil {
			return isFinalizedStatusCode(int(n))
		}
		if f, err := v.Float64(); err == nil {
			n := int(f)
			if float64(n) != f {
				return false
			}
			return isFinalizedStatusCode(n)
		}
		return false
	case float64:
		n := int(v)
		if float64(n) != v {
			return false
		}
		return isFinalizedStatusCode(n)
	case int:
		return isFinalizedStatusCode(v)
	case int64:
		return isFinalizedStatusCode(int(v))
	case string:
		s := strings.ToUpper(strings.TrimSpace(v))
		switch s {
		case "DONE", "COMPLETED", "CORTEX_STEP_STATUS_DONE", "FINALIZED":
			return true
		}
		if n, err := strconv.Atoi(s); err == nil {
			return isFinalizedStatusCode(n)
		}
		return false
	default:
		return false
	}
}

func isCanceledStatus(rec map[string]any) bool {
	val, exists := extractStatusValue(rec)
	if !exists {
		return false
	}
	s, ok := val.(string)
	if !ok {
		return false
	}
	switch strings.ToUpper(strings.TrimSpace(s)) {
	case "CANCELED", "CANCELLED", "CORTEX_STEP_STATUS_CANCELED", "CORTEX_STEP_STATUS_CANCELLED":
		return true
	default:
		return false
	}
}

func findPrecedingModel(f *os.File, beforeOffset int64) string {
	if f == nil || beforeOffset <= 0 {
		return ""
	}
	const chunkSize int64 = 64 * 1024
	pos := beforeOffset
	var carryChunks [][]byte
	var carryLen int64
	oversizedCarry := false
	buf := make([]byte, chunkSize)

	checkLine := func(line []byte) string {
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) == 0 {
			return ""
		}
		rec, ok := parseUsageRecord(trimmed)
		if !ok {
			return ""
		}
		if isModelSource(rec) {
			return extractModel(rec)
		}
		return ""
	}

	assembleCarry := func(prefix []byte) []byte {
		out := make([]byte, 0, len(prefix)+int(carryLen))
		out = append(out, prefix...)
		for i := len(carryChunks) - 1; i >= 0; i-- {
			out = append(out, carryChunks[i]...)
		}
		return out
	}

	for pos > 0 {
		readLen := chunkSize
		if pos < readLen {
			readLen = pos
		}
		start := pos - readLen
		n, err := f.ReadAt(buf[:readLen], start)
		if err != nil && err != io.EOF {
			return ""
		}
		chunk := buf[:n]
		lastNL := bytes.LastIndexByte(chunk, '\n')
		if lastNL < 0 {
			if !oversizedCarry {
				if carryLen+int64(len(chunk)) > maxUsageLineBytes {
					oversizedCarry = true
					carryChunks = nil
					carryLen = 0
				} else if len(chunk) > 0 {
					cp := make([]byte, len(chunk))
					copy(cp, chunk)
					carryChunks = append(carryChunks, cp)
					carryLen += int64(len(chunk))
				}
			}
			if start == 0 && !oversizedCarry && carryLen > 0 {
				if m := checkLine(assembleCarry(nil)); m != "" {
					return m
				}
			}
			pos = start
			continue
		}

		tail := chunk[lastNL+1:]
		if !oversizedCarry {
			// Include +1 for the trailing '\n' on disk to match readLineBounded's 16 MiB cap exactly.
			if carryLen+int64(len(tail))+1 > maxUsageLineBytes {
				// Exceeds 16 MiB limit: discard without parsing.
			} else if carryLen+int64(len(tail)) > 0 {
				if m := checkLine(assembleCarry(tail)); m != "" {
					return m
				}
			}
		}
		carryChunks = nil
		carryLen = 0
		oversizedCarry = false

		midLines := bytes.Split(chunk[:lastNL], []byte{'\n'})
		firstCompleteIdx := 0
		if start > 0 {
			firstCompleteIdx = 1
			head := midLines[0]
			if len(head) > 0 {
				if int64(len(head)) > maxUsageLineBytes {
					oversizedCarry = true
				} else {
					cp := make([]byte, len(head))
					copy(cp, head)
					carryChunks = append(carryChunks, cp)
					carryLen = int64(len(head))
				}
			}
		}
		for i := len(midLines) - 1; i >= firstCompleteIdx; i-- {
			if m := checkLine(midLines[i]); m != "" {
				return m
			}
		}
		pos = start
	}
	return ""
}

func isFinalizedStatusCode(code int) bool {
	return code == 3 || code == 5 || code == 6 || code == 7
}

func extractModel(rec map[string]any) string {
	candidates := []map[string]any{rec}
	for _, subKey := range []string{"metadata", "usage", "token_usage", "tokenUsage", "plannerResponse", "planner_response", "response"} {
		if m, ok := asMap(rec[subKey]); ok {
			candidates = append(candidates, m)
		}
	}
	for _, m := range candidates {
		for _, k := range []string{"model", "model_id", "modelId", "model_name", "modelName", "requested_model", "requestedModel"} {
			if s, ok := asNonEmptyString(m[k]); ok {
				return s
			}
		}
	}
	return ""
}

func extractTokens(rec map[string]any) (inTok, cacheReadTok, cacheCreateTok, outTok int64) {
	containers := []map[string]any{rec}
	for _, subKey := range []string{"usage", "token_usage", "tokenUsage", "usageMetadata", "usage_metadata", "tokens", "metadata", "plannerResponse", "planner_response"} {
		if m, ok := asMap(rec[subKey]); ok {
			containers = append(containers, m)
			for _, nestedKey := range []string{"usage", "token_usage", "tokenUsage", "usageMetadata", "usage_metadata", "tokens"} {
				if nm, ok := asMap(m[nestedKey]); ok {
					containers = append(containers, nm)
				}
			}
		}
	}

	inTok, inKey := firstInt64WithKey(containers, "input_tokens", "inputTokens", "prompt_tokens", "promptTokenCount", "prompt_token_count", "input")
	cacheReadTok, cacheReadKey := firstInt64WithKey(containers, "cache_read_tokens", "cacheReadTokens", "cache_read_input_tokens", "cacheReadInputTokens", "cached_content_token_count", "cachedContentTokenCount", "cache_read")
	cacheCreateTok = firstInt64(containers, "cache_creation_tokens", "cacheCreationTokens", "cache_creation_input_tokens", "cacheCreationInputTokens", "cache_write_tokens", "cacheWriteTokens", "cache_creation")
	outTok, outKey := firstInt64WithKey(containers, "output_tokens", "outputTokens", "completion_tokens", "candidates_token_count", "candidatesTokenCount", "output")

	// Google Gemini promptTokenCount includes cachedContentTokenCount; subtract to keep input_tokens uncached-only.
	if (inKey == "promptTokenCount" || inKey == "prompt_token_count") &&
		(cacheReadKey == "cachedContentTokenCount" || cacheReadKey == "cached_content_token_count") &&
		cacheReadTok > 0 {
		inTok -= cacheReadTok
		if inTok < 0 {
			inTok = 0
		}
	}

	// Extract Gemini thinking model thoughtsTokenCount when not already included in output tokens.
	thoughtsTok := firstInt64(containers, "thoughtsTokenCount", "thoughts_token_count")
	if thoughtsTok < 0 {
		return inTok, cacheReadTok, cacheCreateTok, thoughtsTok
	}
	if thoughtsTok > 0 {
		if outKey == "candidatesTokenCount" || outKey == "candidates_token_count" || outTok == 0 {
			outTok += thoughtsTok
		} else {
			totalTok := firstInt64(containers, "totalTokenCount", "total_token_count", "total_tokens", "totalTokens")
			alreadyIncluded := totalTok > 0 && (inTok+outTok == totalTok || inTok+cacheReadTok+cacheCreateTok+outTok == totalTok)
			if !alreadyIncluded {
				outTok += thoughtsTok
			}
		}
	}
	return inTok, cacheReadTok, cacheCreateTok, outTok
}

func extractTimestamp(rec map[string]any) (time.Time, bool) {
	containers := []map[string]any{rec}
	if m, ok := asMap(rec["metadata"]); ok {
		containers = append(containers, m)
	}
	keys := []string{"event_ts", "completed_at", "completedAt", "timestamp", "created_at", "createdAt", "ts", "time"}
	for _, m := range containers {
		for _, k := range keys {
			v, exists := m[k]
			if !exists || v == nil {
				continue
			}
			if ts, ok := parseFlexibleTime(v); ok {
				return ts, true
			}
		}
	}
	return time.Time{}, false
}

func extractStepIDWithExplicit(rec map[string]any, lineByteOffset int64) (string, bool) {
	for _, k := range []string{"step_index", "stepIndex", "step_id", "stepId", "id", "seq"} {
		if v, exists := rec[k]; exists && v != nil {
			switch t := v.(type) {
			case string:
				s := strings.TrimSpace(t)
				if s != "" {
					return s, true
				}
			case json.Number:
				s := strings.TrimSpace(t.String())
				if s != "" {
					return s, true
				}
			case float64:
				return strconv.FormatInt(int64(t), 10), true
			case int64:
				return strconv.FormatInt(t, 10), true
			case int:
				return strconv.Itoa(t), true
			}
		}
	}
	return fmt.Sprintf("offset:%d", lineByteOffset), false
}

func parseFlexibleTime(v any) (time.Time, bool) {
	switch t := v.(type) {
	case string:
		s := strings.TrimSpace(t)
		if s == "" {
			return time.Time{}, false
		}
		if parsed, err := time.Parse(time.RFC3339Nano, s); err == nil {
			return parsed.UTC(), true
		}
		if parsed, err := time.Parse(time.RFC3339, s); err == nil {
			return parsed.UTC(), true
		}
		if num, err := strconv.ParseInt(s, 10, 64); err == nil && num > 0 {
			return unixTimestampToTime(num), true
		}
		return time.Time{}, false
	case json.Number:
		if n, err := t.Int64(); err == nil {
			if n <= 0 {
				return time.Time{}, false
			}
			return unixTimestampToTime(n), true
		}
		if f, err := t.Float64(); err == nil {
			if f <= 0 {
				return time.Time{}, false
			}
			return unixTimestampToTime(int64(f)), true
		}
		return time.Time{}, false
	case float64:
		if t <= 0 {
			return time.Time{}, false
		}
		return unixTimestampToTime(int64(t)), true
	case int64:
		if t <= 0 {
			return time.Time{}, false
		}
		return unixTimestampToTime(t), true
	default:
		return time.Time{}, false
	}
}

func unixTimestampToTime(v int64) time.Time {
	switch {
	case v >= 1_000_000_000_000_000_000: // >= 1e18: Unix nanoseconds
		return time.Unix(0, v).UTC()
	case v >= 1_000_000_000_000_000: // >= 1e15: Unix microseconds
		return time.UnixMicro(v).UTC()
	case v >= 1_000_000_000_000: // >= 1e12: Unix milliseconds
		return time.UnixMilli(v).UTC()
	default:
		return time.Unix(v, 0).UTC()
	}
}

func firstInt64(containers []map[string]any, keys ...string) int64 {
	v, _ := firstInt64WithKey(containers, keys...)
	return v
}

func firstInt64WithKey(containers []map[string]any, keys ...string) (int64, string) {
	var zeroKey string
	for _, m := range containers {
		for _, k := range keys {
			v, exists := m[k]
			if !exists || v == nil {
				continue
			}
			if n, ok := toInt64(v); ok {
				// Only short-circuit immediately on non-zero values (positive counts or negative
				// values that must still be rejected by caller); keep searching nested containers
				// when an outer field holds a default/placeholder 0.
				if n != 0 {
					return n, k
				}
				if zeroKey == "" {
					zeroKey = k
				}
			}
		}
	}
	return 0, zeroKey
}

func toInt64(v any) (int64, bool) {
	switch t := v.(type) {
	case float64:
		return int64(t), true
	case int64:
		return t, true
	case int:
		return int64(t), true
	case json.Number:
		if n, err := t.Int64(); err == nil {
			return n, true
		}
		if f, err := t.Float64(); err == nil && float64(int64(f)) == f {
			return int64(f), true
		}
		return 0, false
	case string:
		n, err := strconv.ParseInt(strings.TrimSpace(t), 10, 64)
		return n, err == nil
	default:
		return 0, false
	}
}

func asMap(v any) (map[string]any, bool) {
	if v == nil {
		return nil, false
	}
	m, ok := v.(map[string]any)
	return m, ok
}

func asNonEmptyString(v any) (string, bool) {
	if v == nil {
		return "", false
	}
	s, ok := v.(string)
	if !ok {
		return "", false
	}
	s = strings.TrimSpace(s)
	return s, s != ""
}

func mergeMaps(base, overlay map[string]any) map[string]any {
	out := make(map[string]any, len(base)+len(overlay))
	for k, v := range base {
		out[k] = v
	}
	for k, v := range overlay {
		out[k] = v
	}
	return out
}
