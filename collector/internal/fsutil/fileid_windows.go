//go:build windows

package fsutil

import (
	"fmt"
	"os"
	"syscall"
)

// FileIDFromFile extracts a stable Windows file identity using
// GetFileInformationByHandle (VolumeSerialNumber:FileIndexHigh:FileIndexLow)
// from an already-opened *os.File, with fallback to Win32 file metadata.
func FileIDFromFile(f *os.File, fi os.FileInfo) string {
	if f != nil {
		var info syscall.ByHandleFileInformation
		if err := syscall.GetFileInformationByHandle(syscall.Handle(f.Fd()), &info); err == nil {
			return fmt.Sprintf("%x:%x:%x", info.VolumeSerialNumber, info.FileIndexHigh, info.FileIndexLow)
		}
	}
	if fi != nil {
		if attr, ok := fi.Sys().(*syscall.Win32FileAttributeData); ok && attr != nil {
			return fmt.Sprintf("ctime:%d:%d", attr.CreationTime.HighDateTime, attr.CreationTime.LowDateTime)
		}
	}
	return ""
}
