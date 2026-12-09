package fsutil

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
)

// ErrLockHeld is returned by TryAcquireLock when another process or open handle
// already holds the exclusive lock.
var ErrLockHeld = errors.New("exclusive lock is already held by another process")

// DefaultDataDirLockFilename is the daemon lock file placed inside <dataDir>/state/.locks/.
const DefaultDataDirLockFilename = "daemon.lock"

// LocksDir returns <dataDir>/state/.locks.
func LocksDir(dataDir string) string {
	return filepath.Join(dataDir, "state", ".locks")
}

// DataDirLockPath returns the exclusive lock file path for a collector data directory.
func DataDirLockPath(dataDir string) string {
	return filepath.Join(LocksDir(dataDir), DefaultDataDirLockFilename)
}

// FileLock represents an active cross-process exclusive file lock.
type FileLock struct {
	mu       sync.Mutex
	f        *os.File
	path     string
	released bool
}

// Path returns the lock file path.
func (l *FileLock) Path() string {
	if l == nil {
		return ""
	}
	return l.path
}

// TryAcquireLock acquires an exclusive cross-process lock on lockPath without blocking.
// Returns ErrLockHeld if the lock is currently held by another process/handle.
func TryAcquireLock(lockPath string) (*FileLock, error) {
	return acquireLock(lockPath, false)
}

// AcquireLock acquires an exclusive cross-process lock on lockPath, blocking until available.
func AcquireLock(lockPath string) (*FileLock, error) {
	return acquireLock(lockPath, true)
}

// WithFileLock acquires an exclusive cross-process lock on lockPath, executes fn,
// and always releases the lock before returning.
func WithFileLock(lockPath string, fn func() error) error {
	lock, err := AcquireLock(lockPath)
	if err != nil {
		return err
	}
	defer func() { _ = lock.Release() }()
	return fn()
}

func openLockFile(lockPath string) (*os.File, error) {
	dir := filepath.Dir(lockPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create lock parent dir %q: %w", dir, err)
	}
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open lock file %q: %w", lockPath, err)
	}
	return f, nil
}
