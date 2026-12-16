package store

import (
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
)

// Write atomically writes data to dest using a temp file in the same directory
// followed by os.Rename (atomic on POSIX filesystems).
//
// The destination directory is created if it doesn't exist.
// Returns the final path on success.
func Write(dest string, data []byte) error {
	dir := filepath.Dir(dest)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("mkdir %s: %w", dir, err)
	}

	// Create temp file in same directory to ensure same filesystem for Rename.
	tmp, err := os.CreateTemp(dir, TempPrefix)
	if err != nil {
		return fmt.Errorf("create temp: %w", err)
	}
	tmpName := tmp.Name()

	// Clean up temp file on any error path.
	success := false
	defer func() {
		if !success {
			_ = os.Remove(tmpName)
		}
	}()

	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write temp: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("sync temp: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temp: %w", err)
	}

	// Atomic rename: on POSIX this is guaranteed atomic within the same filesystem.
	if err := os.Rename(tmpName, dest); err != nil {
		return fmt.Errorf("rename %s → %s: %w", tmpName, dest, err)
	}

	success = true
	return nil
}

// TempPrefix starts the name of the temporary file Write and WriteDurable
// create beside their destination.
const TempPrefix = ".tmp-"

// RemoveTempFiles removes the regular files whose names start with TempPrefix
// from directory dir, the leftovers of a write that was killed before it
// renamed or removed its temporary file. A directory that does not exist has
// none. Only dir itself is read, and a directory or link named like one is
// left alone. It must not run while a writer is active in dir.
//
// Each file it removes is reported to lost, as RemoveFiles does: a walk may
// have counted it. Nothing reported it gained, so a figure it was never in
// comes out smaller than what is stored, which keeps more.
func RemoveTempFiles(dir string, lost func(size int64)) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		if !os.IsNotExist(err) {
			slog.Warn("looking for leftover temp files failed", "dir", dir, "err", err)
		}
		return
	}
	var paths []string
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), TempPrefix) && e.Type().IsRegular() {
			paths = append(paths, filepath.Join(dir, e.Name()))
		}
	}
	RemoveFiles(paths, lost)
}
