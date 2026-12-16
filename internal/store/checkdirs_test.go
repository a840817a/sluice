package store

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCheckDirsCreatesBoth(t *testing.T) {
	root := t.TempDir()
	// The same prefix is not the same directory.
	data, exports := filepath.Join(root, "data"), filepath.Join(root, "data-exports")
	if err := CheckDirs(data, exports); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{data, exports} {
		if es, err := os.ReadDir(dir); err != nil || len(es) != 0 {
			t.Errorf("%s holds %v, %v; want it there and empty", dir, es, err)
		}
	}
}

// The two directories must lie apart however the settings spell them, and a
// refusal for what the settings say leaves nothing on disk.
func TestCheckDirsRefusesNestedDirectories(t *testing.T) {
	root := t.TempDir()
	t.Chdir(root)
	for name, dirs := range map[string][2]string{
		"same":              {"data", "data"},
		"same, spelled out": {"./data", filepath.Join(root, "data")},
		"exports in data":   {"data", "data/exports"},
		"data in exports":   {"all/data", "all"},
	} {
		err := CheckDirs(dirs[0], dirs[1])
		if err == nil || !strings.Contains(err.Error(), "store.export_dir") {
			t.Errorf("%s: CheckDirs = %v, want a refusal that names store.export_dir", name, err)
		}
	}
	if es, _ := os.ReadDir(root); len(es) != 0 {
		t.Errorf("refused directories were created: %v", es)
	}
}

func TestCheckDirsSeesThroughSymlinks(t *testing.T) {
	root := t.TempDir()
	data := filepath.Join(root, "data")
	if err := os.MkdirAll(filepath.Join(data, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "exports")
	if err := os.Symlink(filepath.Join(data, "sub"), link); err != nil {
		t.Fatal(err)
	}
	if err := CheckDirs(data, link); err == nil {
		t.Fatal("an export directory that resolves into the data directory was accepted")
	}
}

func TestCheckDirsNamesTheSettingItCannotWrite(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root writes to a directory of any mode")
	}
	denied := t.TempDir()
	if err := os.Chmod(denied, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(denied, 0o755) })
	for setting, dirs := range map[string][2]string{
		"store.data_dir: ":   {denied, t.TempDir()},
		"store.export_dir: ": {t.TempDir(), denied},
	} {
		if err := CheckDirs(dirs[0], dirs[1]); err == nil || !strings.HasPrefix(err.Error(), setting) || !strings.Contains(err.Error(), denied) {
			t.Errorf("CheckDirs = %v, want it to start with %q and name %s", err, setting, denied)
		}
	}
}
