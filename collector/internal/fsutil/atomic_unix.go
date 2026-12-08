//go:build !windows

package fsutil

import (
	"errors"
	"os"
	"syscall"
)

func replaceFile(tmpPath, dstPath string) error {
	return os.Rename(tmpPath, dstPath)
}

func syncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	if err := d.Sync(); err != nil {
		// Some virtual filesystems do not support fsync on directories; tolerate EINVAL/ENOTSUP/EROFS.
		if errors.Is(err, syscall.EINVAL) || errors.Is(err, syscall.ENOTSUP) || errors.Is(err, syscall.EROFS) {
			return nil
		}
		return err
	}
	return nil
}
