//go:build !windows

package fsutil

import (
	"fmt"
	"os"
	"syscall"
)

// FileIDFromFile extracts a stable platform file identity (dev:inode on Unix)
// from an already-opened *os.File and its FileInfo.
func FileIDFromFile(f *os.File, fi os.FileInfo) string {
	if fi == nil && f != nil {
		var err error
		fi, err = f.Stat()
		if err != nil {
			return ""
		}
	}
	if fi == nil {
		return ""
	}
	if st, ok := fi.Sys().(*syscall.Stat_t); ok && st != nil {
		return fmt.Sprintf("%d:%d", st.Dev, st.Ino)
	}
	return ""
}
