//go:build windows

package fsutil

import (
	"syscall"
	"time"
	"unsafe"
)

const (
	moveFileReplaceExisting = 0x1
	moveFileWriteThrough    = 0x8
)

var (
	modKernel32Atomic = syscall.NewLazyDLL("kernel32.dll")
	procMoveFileExW   = modKernel32Atomic.NewProc("MoveFileExW")
)

func replaceFile(tmpPath, dstPath string) error {
	srcPtr, err := syscall.UTF16PtrFromString(tmpPath)
	if err != nil {
		return err
	}
	dstPtr, err := syscall.UTF16PtrFromString(dstPath)
	if err != nil {
		return err
	}

	var lastErr error
	const attempts = 5
	for i := 0; i < attempts; i++ {
		r1, _, e1 := procMoveFileExW.Call(
			uintptr(unsafe.Pointer(srcPtr)),
			uintptr(unsafe.Pointer(dstPtr)),
			uintptr(moveFileReplaceExisting|moveFileWriteThrough),
		)
		if r1 != 0 {
			return nil
		}
		if e1 != nil {
			lastErr = e1
		} else {
			lastErr = syscall.EINVAL
		}
		if i < attempts-1 {
			time.Sleep(time.Duration(10*(i+1)) * time.Millisecond)
		}
	}
	return lastErr
}

func syncDir(dir string) error {
	// Windows MoveFileExW with MOVEFILE_WRITE_THROUGH flushes the rename metadata.
	return nil
}
