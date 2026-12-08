//go:build windows

package fsutil

import (
	"fmt"
	"syscall"
	"unsafe"
)

const (
	lockfileFailImmediately = 0x00000001
	lockfileExclusiveLock   = 0x00000002
	errLockViolation        = syscall.Errno(33) // ERROR_LOCK_VIOLATION
)

var (
	modKernel32Lock  = syscall.NewLazyDLL("kernel32.dll")
	procLockFileEx   = modKernel32Lock.NewProc("LockFileEx")
	procUnlockFileEx = modKernel32Lock.NewProc("UnlockFileEx")
)

func acquireLock(lockPath string, blocking bool) (*FileLock, error) {
	f, err := openLockFile(lockPath)
	if err != nil {
		return nil, err
	}

	flags := uint32(lockfileExclusiveLock)
	if !blocking {
		flags |= lockfileFailImmediately
	}

	var ol syscall.Overlapped
	r1, _, e1 := procLockFileEx.Call(
		f.Fd(),
		uintptr(flags),
		0,
		1,
		0,
		uintptr(unsafe.Pointer(&ol)),
	)
	if r1 == 0 {
		_ = f.Close()
		if !blocking && e1 == errLockViolation {
			return nil, fmt.Errorf("%w (%s)", ErrLockHeld, lockPath)
		}
		return nil, fmt.Errorf("LockFileEx %q: %w", lockPath, e1)
	}
	return &FileLock{f: f, path: lockPath}, nil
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
	var ol syscall.Overlapped
	r1, _, e1 := procUnlockFileEx.Call(
		l.f.Fd(),
		0,
		1,
		0,
		uintptr(unsafe.Pointer(&ol)),
	)
	closeErr := l.f.Close()
	l.f = nil
	if r1 == 0 {
		return e1
	}
	return closeErr
}
