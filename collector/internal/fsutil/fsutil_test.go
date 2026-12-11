package fsutil

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestWriteFileAtomic_ReplaceAndPermissions(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "nested", "state.json")

	if err := WriteFileAtomic(target, []byte(`{"v":1}`), 0o600); err != nil {
		t.Fatalf("first WriteFileAtomic failed: %v", err)
	}
	if err := WriteFileAtomic(target, []byte(`{"v":2}`), 0o600); err != nil {
		t.Fatalf("overwrite WriteFileAtomic failed: %v", err)
	}

	got, err := os.ReadFile(target)
	if err != nil {
		t.Fatalf("read target: %v", err)
	}
	if string(got) != `{"v":2}` {
		t.Fatalf("unexpected content: %q", string(got))
	}
	if runtime.GOOS != "windows" {
		st, err := os.Stat(target)
		if err != nil {
			t.Fatal(err)
		}
		if st.Mode().Perm() != 0o600 {
			t.Fatalf("expected 0600 permissions, got %04o", st.Mode().Perm())
		}
	}
}

func TestTryAcquireLock_ExclusiveAndRelease(t *testing.T) {
	dir := t.TempDir()
	lockPath := DataDirLockPath(dir)

	lock1, err := TryAcquireLock(lockPath)
	if err != nil {
		t.Fatalf("first TryAcquireLock failed: %v", err)
	}

	// Second concurrent attempt MUST fail with ErrLockHeld.
	if lock2, err := TryAcquireLock(lockPath); !errors.Is(err, ErrLockHeld) {
		if lock2 != nil {
			_ = lock2.Release()
		}
		t.Fatalf("expected ErrLockHeld on concurrent lock, got err=%v", err)
	}

	if err := lock1.Release(); err != nil {
		t.Fatalf("Release failed: %v", err)
	}
	// Idempotent second release.
	if err := lock1.Release(); err != nil {
		t.Fatalf("second Release failed: %v", err)
	}

	// After release, acquiring again MUST succeed.
	lock3, err := TryAcquireLock(lockPath)
	if err != nil {
		t.Fatalf("TryAcquireLock after release failed: %v", err)
	}
	_ = lock3.Release()

	// WithFileLock acquires, executes fn, and releases cleanly.
	ran := false
	if err := WithFileLock(lockPath, func() error {
		ran = true
		if l, lErr := TryAcquireLock(lockPath); !errors.Is(lErr, ErrLockHeld) {
			if l != nil {
				_ = l.Release()
			}
			t.Fatalf("expected ErrLockHeld inside WithFileLock, got %v", lErr)
		}
		return nil
	}); err != nil || !ran {
		t.Fatalf("WithFileLock failed: ran=%v err=%v", ran, err)
	}
	lock4, err := TryAcquireLock(lockPath)
	if err != nil {
		t.Fatalf("expected lock released after WithFileLock: %v", err)
	}
	defer func() { _ = lock4.Release() }()
}

func TestFileIDFromFile_StableAndChangesOnRotation(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "transcript.jsonl")
	if err := os.WriteFile(p, []byte("line1\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	f1, err := os.Open(p)
	if err != nil {
		t.Fatal(err)
	}
	st1, _ := f1.Stat()
	id1 := FileIDFromFile(f1, st1)
	if id1 == "" {
		f1.Close()
		t.Fatalf("expected non-empty FileID")
	}

	// Rotate by creating a new file and renaming it over p.
	// On Unix keep f1 open so the inode cannot be immediately reused; on Windows NTFS forbids
	// renaming over an open file, so close f1 and move p aside to keep its FileIndex occupied.
	tmp := filepath.Join(dir, "transcript.new.jsonl")
	if err := os.WriteFile(tmp, []byte("line2\n"), 0o600); err != nil {
		f1.Close()
		t.Fatal(err)
	}
	if runtime.GOOS == "windows" {
		_ = f1.Close()
		if err := os.Rename(p, p+".old"); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Rename(tmp, p); err != nil {
		_ = f1.Close()
		t.Fatal(err)
	}

	f2, err := os.Open(p)
	if err != nil {
		_ = f1.Close()
		t.Fatal(err)
	}
	defer f2.Close()
	if runtime.GOOS != "windows" {
		defer f1.Close()
	}

	st2, _ := f2.Stat()
	id2 := FileIDFromFile(f2, st2)
	if id2 == "" || id2 == id1 {
		t.Fatalf("expected rotated file to have different FileID: id1=%q id2=%q", id1, id2)
	}
}
