package channel

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/a840817a/sluice/internal/index"
	"github.com/a840817a/sluice/internal/store"
)

// playbackLines are the vod_warnings that say a VOD plays shorter than it is
// stored.
func playbackLines(rt *channelRuntime) []string {
	var out []string
	for _, w := range rt.vod.warnings() {
		if strings.Contains(w, "into the VOD") {
			out = append(out, w)
		}
	}
	return out
}

// A VOD with a hole in its stored video says so in vod_warnings at each
// publication, and the line goes once a republication finds the hole filled:
// the group is replaced whole, as ADR-0004 says. A segment withheld in the
// middle of a Representation is such a hole until the refetch stores it.
func TestVODPlaybackWarningFollowsTheHole(t *testing.T) {
	m := managerForTransition(t)
	rt := registerRuntime(t, m, "ch", ModeVOD)
	dataDir := m.gwCfg.Store.DataDir
	seedClearPeriod(t, dataDir, "ch", "p")

	// Video segment 2 is the withheld one: not on disk when the VOD is
	// entered, stored before the republish. Segments 3 and 4 follow it.
	loc := exportLoc(dataDir, "ch", "p", clearReps[0])
	seg := loc.SegmentPath(2, store.ExtFMP4)
	aside := filepath.Join(t.TempDir(), "aside")
	if err := os.Rename(seg, aside); err != nil {
		t.Fatal(err)
	}
	vodCI := index.NewChannelIndex(publishPolicy(rt.Config()), index.Retention{})
	if err := index.RebuildFromDisk(vodCI, dataDir, "ch", nil); err != nil {
		t.Fatal(err)
	}
	rt.enterVOD(vodCI, false)

	if _, whole := m.publishVOD(context.Background(), rt, publishConverted); !whole {
		t.Fatal("conversion publication not whole")
	}
	got := playbackLines(rt)
	if len(got) == 0 || !strings.HasPrefix(got[0], "DASH manifest ends ") || !strings.Contains(got[0], `in period "p"`) {
		t.Fatalf("after publishing a VOD with a hole, playback warnings = %q, want the DASH manifest's end", got)
	}

	if err := os.Rename(aside, seg); err != nil {
		t.Fatal(err)
	}
	if _, whole := m.publishVOD(context.Background(), rt, publishRefetched); !whole {
		t.Fatal("refetched publication not whole")
	}
	if got := playbackLines(rt); len(got) != 0 {
		t.Errorf("after the hole was filled, playback warnings = %q, want none", got)
	}
}

// Each group of vod_warnings is replaced on its own: recording the playback
// lines leaves the transition and manifest lines in place, and recording
// those leaves the playback lines.
func TestVODWarningGroupsAreRecordedApart(t *testing.T) {
	v := newChannelVOD()
	v.recordWarnings(transitionWarnings, []string{"t"})
	v.recordWarnings(manifestWarnings, []string{"m"})
	v.recordWarnings(playbackWarnings, []string{"p"})
	if got, want := strings.Join(v.warnings(), ","), "t,m,p"; got != want {
		t.Fatalf("warnings = %q, want %q", got, want)
	}

	v.recordWarnings(playbackWarnings, nil)
	if got, want := strings.Join(v.warnings(), ","), "t,m"; got != want {
		t.Errorf("after clearing playback, warnings = %q, want %q", got, want)
	}
	v.recordWarnings(playbackWarnings, []string{"p2"})
	v.recordWarnings(transitionWarnings, nil)
	v.recordWarnings(manifestWarnings, []string{"m2"})
	if got, want := strings.Join(v.warnings(), ","), "m2,p2"; got != want {
		t.Errorf("after recording the others, warnings = %q, want %q", got, want)
	}
}

// unstoredLines are the vod_warnings that name a Representation the VOD
// holds nothing of.
func unstoredLines(rt *channelRuntime) []string {
	var out []string
	for _, w := range rt.vod.warnings() {
		if strings.Contains(w, "has no stored segment") {
			out = append(out, w)
		}
	}
	return out
}

// A VOD that holds nothing of a Representation its source declared says so
// in vod_warnings at each publication, and the line goes once a republication
// finds the Representation stored: it is one of the playback group.
func TestVODWarningNamesARepresentationWithNothingStored(t *testing.T) {
	m := managerForTransition(t)
	rt := registerRuntime(t, m, "ch", ModeVOD)
	dataDir := m.gwCfg.Store.DataDir
	seedClearPeriod(t, dataDir, "ch", "p")

	// Nothing of the audio is on disk when the VOD is entered; all of it is
	// before the republish.
	dir := exportLoc(dataDir, "ch", "p", clearReps[1]).Dir()
	aside := filepath.Join(t.TempDir(), "aside")
	if err := os.Rename(dir, aside); err != nil {
		t.Fatal(err)
	}
	vodCI := index.NewChannelIndex(publishPolicy(rt.Config()), index.Retention{})
	if err := index.RebuildFromDisk(vodCI, dataDir, "ch", nil); err != nil {
		t.Fatal(err)
	}
	rt.enterVOD(vodCI, false)

	if _, whole := m.publishVOD(context.Background(), rt, publishConverted); !whole {
		t.Fatal("conversion publication not whole")
	}
	want := []string{`audio Representation "a" has no stored segment: the VOD does not offer it`}
	if got := unstoredLines(rt); !slices.Equal(got, want) {
		t.Fatalf("after publishing a VOD without its audio, vod_warnings = %q, want %q among them", rt.vod.warnings(), want)
	}

	if err := os.Rename(aside, dir); err != nil {
		t.Fatal(err)
	}
	if _, whole := m.publishVOD(context.Background(), rt, publishRefetched); !whole {
		t.Fatal("refetched publication not whole")
	}
	if got := unstoredLines(rt); len(got) != 0 {
		t.Errorf("after the audio was stored, vod_warnings still has %q", got)
	}
}

// A VOD restored at start names the Representation it holds nothing of too:
// the line is worked out from what is stored, not kept from the transition.
// Here the video's init is stored and none of its segments, as when every
// segment request failed.
func TestRestoredVODNamesARepresentationWithNothingStored(t *testing.T) {
	_, rt, _ := vodChannel(t, "ch", func(dataDir string) {
		seedClearPeriod(t, dataDir, "ch", "p")
		loc := exportLoc(dataDir, "ch", "p", clearReps[0])
		for n := 1; n <= clearReps[0].segments; n++ {
			if err := os.Remove(loc.SegmentPath(uint64(n), store.ExtFMP4)); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := os.Stat(loc.InitPath()); err != nil {
			t.Fatal(err)
		}
	})
	if rt.Mode() != ModeVOD {
		t.Fatalf("mode = %v, want VOD", rt.Mode())
	}
	want := `video Representation "v" (160x90) has no stored segment: the VOD does not offer it`
	if got := buildStatus(rt).VODWarnings; !slices.Contains(got, want) {
		t.Errorf("vod_warnings = %q, want %q", got, want)
	}
}
