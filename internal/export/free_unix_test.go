//go:build unix

package export

import (
	"path/filepath"
	"testing"
)

// The free space an Export is checked against is the export directory's, which
// can be another filesystem than the data directory's. A test cannot count on
// having two filesystems, so this asks about a directory that is not there.
func TestFreeAsksAboutTheExportDirectory(t *testing.T) {
	dir := t.TempDir()
	if free, err := NewRunner(dir, nil).Free(); err != nil || free == 0 {
		t.Fatalf("Free() = %d, %v", free, err)
	}
	if free, err := NewRunner(filepath.Join(dir, "missing"), nil).Free(); err == nil {
		t.Fatalf("Free() = %d for a directory that is not there: it asked about another one", free)
	}
}
