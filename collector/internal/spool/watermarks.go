package spool

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/JoJoJotarou/agy-fairshare/collector/internal/fsutil"
)

// WatermarkStore persists per-group confirmed live logs_flushed_until watermarks
// in baseDir/watermarks.json (0600 atomic write).
type WatermarkStore struct {
	mu         sync.Mutex
	path       string
	watermarks map[string]string
}

// NewWatermarkStore loads or initializes baseDir/watermarks.json.
func NewWatermarkStore(baseDir string) (*WatermarkStore, error) {
	path := filepath.Join(baseDir, "watermarks.json")
	st := &WatermarkStore{
		path:       path,
		watermarks: make(map[string]string),
	}
	if err := st.Load(); err != nil {
		return nil, err
	}
	return st, nil
}

// Load reloads watermarks.json from disk. Missing file is treated as empty.
func (w *WatermarkStore) Load() error {
	w.mu.Lock()
	defer w.mu.Unlock()

	raw, err := os.ReadFile(w.path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			w.watermarks = make(map[string]string)
			return nil
		}
		return fmt.Errorf("read watermarks %q: %w", w.path, err)
	}
	var payload struct {
		LogsFlushedUntil map[string]string `json:"logs_flushed_until"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return fmt.Errorf("parse watermarks %q: %w", w.path, err)
	}
	if payload.LogsFlushedUntil == nil {
		payload.LogsFlushedUntil = make(map[string]string)
	}
	w.watermarks = payload.LogsFlushedUntil
	return nil
}

// Get retrieves the last confirmed live logs_flushed_until watermark for groupID.
func (w *WatermarkStore) Get(groupID string) (time.Time, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()

	raw, ok := w.watermarks[groupID]
	if !ok || raw == "" {
		return time.Time{}, false
	}
	ts, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil {
		return time.Time{}, false
	}
	return ts.UTC(), true
}

// Set persists a confirmed live logs_flushed_until watermark for groupID.
func (w *WatermarkStore) Set(groupID string, ts time.Time) error {
	if ts.IsZero() {
		return nil
	}
	w.mu.Lock()
	defer w.mu.Unlock()

	w.watermarks[groupID] = ts.UTC().Format("2006-01-02T15:04:05Z")
	payload := struct {
		LogsFlushedUntil map[string]string `json:"logs_flushed_until"`
	}{
		LogsFlushedUntil: w.watermarks,
	}
	data, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal watermarks: %w", err)
	}
	data = append(data, '\n')
	return fsutil.WriteFileAtomic(w.path, data, 0o600)
}
