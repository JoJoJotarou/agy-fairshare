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
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/config"
	"github.com/JoJoJotarou/agy-fairshare/collector/internal/model"
)

// ParseUsageOptions configures incremental JSONL parsing for a single transcript file.
type ParseUsageOptions struct {
	ClientApp  string
	OS         string
	Offset     int64
	Since      *time.Time
	SourcePath string // Optional override for deterministic event_id hashing; defaults to filepath.Clean(path).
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
	return files, err
}

// ParseUsageFile parses finalized MODEL usage records starting from opts.Offset.
// It only advances nextOffset past complete newline-terminated lines so partially written
// streaming lines are cleanly picked up on the next read.
func ParseUsageFile(path string, opts ParseUsageOptions) ([]model.UsageEvent, int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, opts.Offset, fmt.Errorf("open usage log %q: %w", path, err)
	}
	defer f.Close()

	st, err := f.Stat()
	if err != nil {
		return nil, opts.Offset, fmt.Errorf("stat usage log %q: %w", path, err)
	}

	startOffset := opts.Offset
	if startOffset < 0 || startOffset > st.Size() {
		// File was rotated or truncated; restart from beginning.
		startOffset = 0
	}
	if startOffset > 0 {
		if _, err := f.Seek(startOffset, io.SeekStart); err != nil {
			return nil, opts.Offset, fmt.Errorf("seek usage log %q to %d: %w", path, startOffset, err)
		}
	}

	normOS := opts.OS
	if normOS == "" {
		normOS = config.NormalizeOS(runtime.GOOS)
	} else {
		normOS = config.NormalizeOS(normOS)
	}

	sourcePath := opts.SourcePath
	if sourcePath == "" {
		sourcePath = filepath.ToSlash(filepath.Clean(path))
	}

	reader := bufio.NewReaderSize(f, 64*1024)
	curOffset := startOffset
	var events []model.UsageEvent

	for {
		lineStart := curOffset
		lineBytes, err := reader.ReadBytes('\n')
		if len(lineBytes) > 0 {
			// Only consume complete newline-terminated lines to avoid skipping half-written JSONL lines.
			if lineBytes[len(lineBytes)-1] != '\n' {
				break
			}
			curOffset += int64(len(lineBytes))
			trimmed := bytes.TrimSpace(lineBytes)
			if len(trimmed) > 0 {
				if ev, ok := ParseUsageLine(trimmed, opts.ClientApp, normOS, sourcePath, lineStart, opts.Since); ok {
					events = append(events, ev)
				}
			}
		}
		if err != nil {
			if err == io.EOF {
				break
			}
			return events, curOffset, fmt.Errorf("read usage log %q: %w", path, err)
		}
	}

	return events, curOffset, nil
}

// ParseUsageLine parses a single finalized JSONL record into a strictly anonymized UsageEvent.
// Returns (event, true) only for finalized MODEL/DONE entries with tokens > 0 and non-BYOM models.
func ParseUsageLine(line []byte, clientApp, normOS, sourcePath string, lineByteOffset int64, since *time.Time) (model.UsageEvent, bool) {
	var raw map[string]any
	if err := json.Unmarshal(line, &raw); err != nil {
		return model.UsageEvent{}, false
	}

	// Unwrap optional nested "step" container if present.
	rec := raw
	if nested, ok := asMap(raw["step"]); ok {
		rec = mergeMaps(raw, nested)
	}

	// 1. Check source is MODEL (reject USER / TOOL / SYSTEM / non-model entries).
	if !isModelSource(rec) {
		return model.UsageEvent{}, false
	}

	// 2. Check finalized status: numeric in {3,5,6,7} or string DONE/COMPLETED.
	if !isFinalizedStatus(rec) {
		return model.UsageEvent{}, false
	}

	// 3. Extract model name and skip *byom* models.
	modelName := extractModel(rec)
	if modelName == "" || len(modelName) > 128 {
		return model.UsageEvent{}, false
	}
	if strings.Contains(strings.ToLower(modelName), "byom") {
		return model.UsageEvent{}, false
	}

	// 4. Extract 4-bucket token counts (must total > 0, no negative values).
	inTok, cacheReadTok, cacheCreateTok, outTok := extractTokens(rec)
	if inTok < 0 || cacheReadTok < 0 || cacheCreateTok < 0 || outTok < 0 {
		return model.UsageEvent{}, false
	}
	if inTok+cacheReadTok+cacheCreateTok+outTok == 0 {
		return model.UsageEvent{}, false
	}

	// 5. Parse and UTC-normalize timestamp.
	ts, ok := extractTimestamp(rec)
	if !ok {
		return model.UsageEvent{}, false
	}
	tsUTC := ts.UTC()
	if since != nil && tsUTC.Before(since.UTC()) {
		return model.UsageEvent{}, false
	}
	eventTS := tsUTC.Format("2006-01-02T15:04:05Z")

	// 6. Compute deterministic 64-hex SHA-256 event_id.
	stepOrLineID := extractStepID(rec, lineByteOffset)
	eventID := ComputeEventID(clientApp, sourcePath, stepOrLineID, eventTS, modelName, inTok, cacheReadTok, cacheCreateTok, outTok)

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
	}, true
}

// ComputeEventID computes a deterministic 32-byte (64 lowercase hex chars) SHA-256 digest
// matching usage-event.schema.json (^[0-9a-f]{64}$).
func ComputeEventID(clientApp, sourcePath, lineOrStepID, eventTS, modelName string, inputTokens, cacheReadTokens, cacheCreationTokens, outputTokens int64) string {
	payload := fmt.Sprintf("%s|%s|%s|%s|%s|%d:%d:%d:%d",
		clientApp,
		filepath.ToSlash(sourcePath),
		lineOrStepID,
		eventTS,
		modelName,
		inputTokens,
		cacheReadTokens,
		cacheCreationTokens,
		outputTokens,
	)
	sum := sha256.Sum256([]byte(payload))
	return hex.EncodeToString(sum[:32])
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

func isFinalizedStatus(rec map[string]any) bool {
	val, exists := rec["status"]
	if !exists || val == nil {
		// Also check metadata.status or step_status.
		if v, ok := rec["step_status"]; ok {
			val = v
			exists = true
		} else if meta, ok := asMap(rec["metadata"]); ok {
			if v, ok := meta["status"]; ok {
				val = v
				exists = true
			}
		}
	}
	if !exists || val == nil {
		return false
	}

	switch v := val.(type) {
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

	inTok = firstInt64(containers, "input_tokens", "inputTokens", "prompt_tokens", "promptTokenCount", "input")
	cacheReadTok = firstInt64(containers, "cache_read_tokens", "cacheReadTokens", "cache_read_input_tokens", "cacheReadInputTokens", "cached_content_token_count", "cachedContentTokenCount", "cache_read")
	cacheCreateTok = firstInt64(containers, "cache_creation_tokens", "cacheCreationTokens", "cache_creation_input_tokens", "cacheCreationInputTokens", "cache_write_tokens", "cacheWriteTokens", "cache_creation")
	outTok = firstInt64(containers, "output_tokens", "outputTokens", "completion_tokens", "candidates_token_count", "candidatesTokenCount", "output")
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

func extractStepID(rec map[string]any, lineByteOffset int64) string {
	for _, k := range []string{"step_id", "stepId", "step_index", "stepIndex", "id", "seq"} {
		if v, exists := rec[k]; exists && v != nil {
			switch t := v.(type) {
			case string:
				s := strings.TrimSpace(t)
				if s != "" {
					return s
				}
			case float64:
				return strconv.FormatInt(int64(t), 10)
			case int64:
				return strconv.FormatInt(t, 10)
			case int:
				return strconv.Itoa(t)
			}
		}
	}
	return fmt.Sprintf("offset:%d", lineByteOffset)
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
		if num, err := strconv.ParseInt(s, 10, 64); err == nil {
			return unixTimestampToTime(num), true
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
	// Heuristic: values >= 1e12 are Unix milliseconds; smaller values are Unix seconds.
	if v >= 1_000_000_000_000 {
		return time.UnixMilli(v).UTC()
	}
	return time.Unix(v, 0).UTC()
}

func firstInt64(containers []map[string]any, keys ...string) int64 {
	for _, m := range containers {
		for _, k := range keys {
			v, exists := m[k]
			if !exists || v == nil {
				continue
			}
			if n, ok := toInt64(v); ok {
				return n
			}
		}
	}
	return 0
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
		n, err := t.Int64()
		return n, err == nil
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
