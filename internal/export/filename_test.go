package export

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func TestFilename(t *testing.T) {
	const id = "3f2b8c1e-0000-4000-8000-000000000001"
	long := strings.Repeat("晚間新聞", 40)
	for _, c := range []struct{ title, want string }{
		{"晚間新聞", "晚間新聞-3f2b8c1e.mp4"},
		{"BBC One (HD)", "BBC One (HD)-3f2b8c1e.mp4"},
		{"新聞 / 體育: \"現場\"", "新聞 _ 體育_ _現場-3f2b8c1e.mp4"},
		{"../../etc/passwd", "etc_passwd-3f2b8c1e.mp4"},
		{"a\x00b\r\nc\u202ed", "a_b_c_d-3f2b8c1e.mp4"},
		{"bad\xffutf8", "bad_utf8-3f2b8c1e.mp4"},
		{"-rf", "rf-3f2b8c1e.mp4"},
		{"", "ch-1-3f2b8c1e.mp4"},
		{" ./. ", "ch-1-3f2b8c1e.mp4"},
		{long, strings.Repeat("晚間新聞", 12) + "晚間-3f2b8c1e.mp4"},
		// The limit falls inside a character, which goes as a whole.
		{"a" + long, "a" + strings.Repeat("晚間新聞", 12) + "晚-3f2b8c1e.mp4"},
	} {
		got := filename(c.title, "ch-1", id)
		if got != c.want {
			t.Errorf("filename(%q) = %q, want %q", c.title, got, c.want)
		}
		if !validFilename(got) || !utf8.ValidString(got) || len(got)+len(".tmp") > 255 {
			t.Errorf("filename(%q) = %q is not a name this package accepts", c.title, got)
		}
	}
}

// A name in stored metadata is a path once it is joined to the channel's
// directory, so a doctored one must not lead out of it.
func TestRecoverDoesNotFollowADoctoredFilename(t *testing.T) {
	const id = "3f2b8c1e-0000-4000-8000-000000000001"
	for _, name := range []string{"../../data/victim.mp4", "/victim.mp4", "", ".mp4", "victim.json"} {
		root := t.TempDir()
		c := newCatalogue(filepath.Join(root, "exports"))
		raw, err := json.Marshal(Job{ID: id, State: StateRunning, Filename: name, CreatedAt: time.Now()})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(c.dir("c"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(c.dir("c"), id+".json"), raw, 0o600); err != nil {
			t.Fatal(err)
		}
		victim := filepath.Join(root, "data", "victim.mp4")
		if err := os.MkdirAll(filepath.Dir(victim), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(victim, []byte("keep"), 0o600); err != nil {
			t.Fatal(err)
		}
		// Recovery removes the file of an Export that was running.
		if err := c.recover(nil); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(victim); err != nil {
			t.Errorf("filename %q: a file outside the channel's directory is gone: %v", name, err)
		}
		if j, _ := c.get(id); j.Filename != "c-3f2b8c1e.mp4" {
			t.Errorf("filename %q was taken as %q", name, j.Filename)
		}
	}
}

// A channel's directory goes with its last Export and not before.
func TestRemoveTakesTheDirectoryWithTheLastExport(t *testing.T) {
	c := newCatalogue(t.TempDir())
	ids := []string{"00000000-0000-4000-8000-000000000001", "00000001-0000-4000-8000-000000000001"}
	for _, id := range ids {
		j := Job{ID: id, ChannelID: "c", State: StateCompleted, Filename: filename("t", "c", id), CreatedAt: time.Now()}
		if err := c.persistNew(j); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(c.filePath(j), []byte("mp4"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := c.recover(nil); err != nil {
		t.Fatal(err)
	}
	if err := c.remove(ids[0]); err != nil {
		t.Fatal(err)
	}
	if _, _, err := c.file(ids[1]); err != nil {
		t.Fatalf("the other Export went too: %v", err)
	}
	if err := c.remove(ids[1]); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(c.dir("c")); !os.IsNotExist(err) {
		t.Fatalf("the empty directory is still there: %v", err)
	}
}
