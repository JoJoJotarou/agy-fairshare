//go:build !windows

package fsutil

import (
	"errors"
	"fmt"
	"syscall"
)

func acquireLock(lockPath string, blocking bool) (*FileLock, error) {
	f, err := openLockFile(lockPath)
	if err != nil {
		return nil, err
	}

	how := syscall.LOCK_EX
	if !blocking {
		how |= syscall.LOCK_NB
	}

	for {
		err = syscall.Flock(int(f.Fd()), how)
		if err == nil {
			return &FileLock{f: f, path: lockPath}, nil
		}
		if errors.Is(err, syscall.EINTR) {
			continue
		}
		_ = f.Close()
		if !blocking && (errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EAGAIN)) {
			return nil, fmt.Errorf("%w (%s)", ErrLockHeld, lockPath)
		}
		return nil, fmt.Errorf("flock %q: %w", lockPath, err)
	}
}

// Release unlocks and closes the lock file. Safe to call multiple times.
func (l *FileLock) Release() error {
	if l == nil {
		return nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.released || l.f == nil {
		return nil
	}
	l.released = true
	unlockErr := syscall.Flock(int(l.f.Fd()), syscall.LOCK_UN)
	closeErr := l.f.Close()
	l.f = nil
	if unlockErr != nil {
		return unlockErr
	}
	return closeErr
}
