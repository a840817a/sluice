package store

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// CheckDirs reports whether the gateway can work with its two directories,
// creating them if they do not exist: each can be written (CheckWritable),
// and neither is or holds the other. Every top-level directory of the data
// directory is a channel's, so Exports kept inside it would pass for a
// channel, and be counted, and purged, as one.
//
// An error starts with the setting it is about.
func CheckDirs(dataDir, exportDir string) error {
	// As written first, so that a refused pair leaves no directory behind.
	if err := checkApart(dataDir, exportDir, filepath.Abs); err != nil {
		return err
	}
	if err := CheckWritable(dataDir); err != nil {
		return fmt.Errorf("store.data_dir: %w", err)
	}
	if err := CheckWritable(exportDir); err != nil {
		return fmt.Errorf("store.export_dir: %w", err)
	}
	// Then as they resolve, now that both exist.
	return checkApart(dataDir, exportDir, func(dir string) (string, error) {
		real, err := filepath.EvalSymlinks(dir)
		if err != nil {
			return "", err
		}
		return filepath.Abs(real)
	})
}

func checkApart(dataDir, exportDir string, resolve func(string) (string, error)) error {
	data, err := resolve(dataDir)
	if err != nil {
		return fmt.Errorf("store.data_dir: %w", err)
	}
	exports, err := resolve(exportDir)
	if err != nil {
		return fmt.Errorf("store.export_dir: %w", err)
	}
	if within(data, exports) || within(exports, data) {
		return fmt.Errorf("store.export_dir: %s and store.data_dir %s must be separate directories, neither inside the other",
			exportDir, dataDir)
	}
	return nil
}

// within reports whether the absolute path dir is root or lies below it.
func within(dir, root string) bool {
	rel, err := filepath.Rel(root, dir)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// CheckWritable reports whether dir can actually be written to, creating it if
// it does not exist. It is meant to be called once at startup.
//
// It writes a file rather than consulting permission bits, because the failures
// worth catching are the ones the bits do not show. A container bind mount can
// be mode 0775 and still deny every write: the process's gid may not be the
// directory's group (an image that declares USER without a group gets its
// primary gid from its own /etc/passwd), the mount may be read-only, or SELinux
// may refuse a directory that was never relabelled. All three pass an
// access(2)-style check and then fail on first use.
//
// Creating a file and creating a subdirectory need the same bits on the parent,
// so one probe covers both the channel store's channels.json and the segment
// store's per-channel directories.
//
// Why at startup: nothing else fails early. /healthz never touches the
// directories, so a gateway that cannot store a single byte still reports healthy
// and passes a container healthcheck; the first symptom is a segment write
// failing minutes or days later, in a log line far from the cause.
func CheckWritable(dir string) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("directory %s cannot be created: %w%s", dir, err, ownership(dir))
	}

	f, err := os.CreateTemp(dir, ".writable-")
	if err != nil {
		return fmt.Errorf("directory %s is not writable: %w%s", dir, err, ownership(dir))
	}
	name := f.Name()
	// Remove before reporting a close error: leaving the probe behind would put
	// a stray dotfile in a directory that is served over HTTP.
	closeErr := f.Close()
	if err := os.Remove(name); err != nil {
		return fmt.Errorf("directory %s: probe file %s could not be removed: %w", dir, name, err)
	}
	if closeErr != nil {
		return fmt.Errorf("directory %s: probe file could not be closed: %w", dir, closeErr)
	}
	return nil
}

// ownership renders who owns dir and who this process is, as a parenthesised
// suffix for an error message. It is the part an operator cannot reconstruct
// from "permission denied" alone, and the reason this check exists at all: the
// mismatch between the two numbers is the answer nearly every time.
//
// Returns "" if the directory cannot be stat'ed — this decorates an error that
// is already being returned, and must not replace it with its own.
func ownership(dir string) string {
	fi, err := os.Stat(dir)
	if err != nil {
		return ""
	}
	uid, gid, ok := owner(fi)
	if !ok {
		return fmt.Sprintf(" (directory mode=%04o; process uid=%d gid=%d)",
			fi.Mode().Perm(), os.Geteuid(), os.Getegid())
	}
	return fmt.Sprintf(" (directory uid=%d gid=%d mode=%04o; process uid=%d gid=%d)",
		uid, gid, fi.Mode().Perm(), os.Geteuid(), os.Getegid())
}
