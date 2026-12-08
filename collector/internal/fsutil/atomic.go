package fsutil

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"time"
)

// WriteFileAtomic writes data to path atomically via a temporary file in the
// same directory, fsyncs it, enforces mode (e.g. 0600), and renames it into place.
func WriteFileAtomic(path string, data []byte, mode os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create parent dir %q: %w", dir, err)
	}

	tmp, err := os.CreateTemp(dir, ".agy-fairshare-*.tmp")
	if err != nil {
		return fmt.Errorf("create temp file in %q: %w", dir, err)
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if err := tmp.Chmod(mode); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("chmod temp file: %w", err)
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write temp file: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("fsync temp file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temp file: %w", err)
	}

	// Retry briefly on Windows where antivirus or readers can momentarily lock the target file.
	attempts := 1
	if runtime.GOOS == "windows" {
		attempts = 5
	}
	var renameErr error
	for i := 0; i < attempts; i++ {
		if err := os.Rename(tmpPath, path); err == nil {
			cleanup = false
			// Ensure final mode on POSIX systems where umask or existing files might differ.
			if runtime.GOOS != "windows" {
				_ = os.Chmod(path, mode)
			}
			return nil
		} else {
			renameErr = err
			if i < attempts-1 {
				time.Sleep(time.Duration(10*(i+1)) * time.Millisecond)
			}
		}
	}
	return fmt.Errorf("rename %q to %q: %w", tmpPath, path, renameErr)
}
