package store

import (
	"os"
	"path/filepath"
	"testing"
)

func TestRemoveTempFilesRemovesAndReportsOnlyRegularTempFilesOfOneDirectory(t *testing.T) {
	dir := t.TempDir()
	touch := func(p string) {
		t.Helper()
		if err := os.WriteFile(p, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	gone := []string{filepath.Join(dir, ".tmp-abc"), filepath.Join(dir, ".tmp-")}
	stay := []string{
		filepath.Join(dir, "1.m4s"), filepath.Join(dir, "init.mp4"), filepath.Join(dir, "segments.jsonl"),
		filepath.Join(dir, "x.tmp-1"), filepath.Join(dir, "tmp-1"),
		filepath.Join(dir, ".tmp-dir", "inner"), filepath.Join(dir, "sub", ".tmp-deep"),
	}
	for _, p := range append(append([]string{}, gone...), stay...) {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		touch(p)
	}
	if err := os.Symlink(filepath.Join(dir, "1.m4s"), filepath.Join(dir, ".tmp-link")); err != nil {
		t.Fatal(err)
	}
	stay = append(stay, filepath.Join(dir, ".tmp-link"))

	lost := 0
	RemoveTempFiles(dir, func(size int64) {
		if size != 1 {
			t.Errorf("reported %d bytes lost, want the file's 1", size)
		}
		lost++
	})
	if lost != len(gone) {
		t.Errorf("%d files reported lost, want %d", lost, len(gone))
	}
	for _, p := range gone {
		if _, err := os.Lstat(p); !os.IsNotExist(err) {
			t.Errorf("%s stayed: %v", p, err)
		}
	}
	for _, p := range stay {
		if _, err := os.Lstat(p); err != nil {
			t.Errorf("%s was removed: %v", p, err)
		}
	}
	RemoveTempFiles(filepath.Join(dir, "nonexistent"), func(int64) { t.Error("a missing directory lost something") })
}
