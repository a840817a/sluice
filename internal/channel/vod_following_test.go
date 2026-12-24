package channel

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/a840817a/sluice/internal/index"
	imdp "github.com/a840817a/sluice/internal/mpd"
	"github.com/a840817a/sluice/internal/store"
)

// trickRep is a track made for trick mode: the clear fixture's video again, in
// an AdaptationSet of its own.
var trickRep = fixtureRep{repID: "f", mediaType: "video", asID: "2", dir: "video/avc1", segments: 4}

// seedTrickPeriod is seedClearPeriod with only the first two video segments,
// and trickRep whole beside them. property is the element that says what
// trickRep is. It returns the origin MPD.
func seedTrickPeriod(t *testing.T, dataDir, property string) []byte {
	t.Helper()
	seedClearPeriod(t, dataDir, "ch", "p")
	for n := 3; n <= clearReps[0].segments; n++ {
		if err := os.Remove(exportLoc(dataDir, "ch", "p", clearReps[0]).SegmentPath(uint64(n), store.ExtFMP4)); err != nil {
			t.Fatal(err)
		}
	}
	loc := exportLoc(dataDir, "ch", "p", trickRep)
	if err := os.MkdirAll(loc.Dir(), 0o755); err != nil {
		t.Fatal(err)
	}
	copyFile(t, filepath.Join(clearFixtures, trickRep.dir, "init.mp4"), loc.InitPath())
	for n := 1; n <= trickRep.segments; n++ {
		copyFile(t, filepath.Join(clearFixtures, trickRep.dir, fmt.Sprintf("seg-%d.m4s", n)), loc.SegmentPath(uint64(n), store.ExtFMP4))
	}
	set := `<AdaptationSet mimeType="video/mp4">` + property + `<SegmentTemplate timescale="12288" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/seg-$Number$.m4s" startNumber="1"><SegmentTimeline><S d="6144" r="3"/></SegmentTimeline></SegmentTemplate><Representation id="f" codecs="avc1.42D00B" width="160" height="90" bandwidth="9000"/></AdaptationSet></Period>`
	mpd := []byte(strings.Replace(string(clearOriginMPD(t, "p")), "</Period>", set, 1))
	for _, path := range []string{store.PeriodOriginMPDPath(dataDir, "ch", "p"), store.ChannelOriginMPDPath(dataDir, "ch")} {
		if err := store.Write(path, mpd); err != nil {
			t.Fatal(err)
		}
	}
	return mpd
}

// A trick-mode track that is longer than the video does not run a VOD on past
// the end of the picture, whichever way the VOD came to be served: its
// transition, a republication, a restart. The disk does not say what the track
// is, so each has to ask the DASH description before it publishes.
func TestVODEndsWithThePictureBesideALongerTrickModeTrack(t *testing.T) {
	const trick = `<EssentialProperty schemeIdUri="http://dashif.org/guidelines/trickmode" value="0"/>`
	ctx := context.Background()
	served := func(rt *channelRuntime) map[string]int {
		t.Helper()
		if rt.Mode() != ModeVOD {
			t.Fatalf("mode = %v, want VOD", rt.Mode())
		}
		got := map[string]int{}
		rt.ActiveIndex().Snapshot().ForEachRep(func(ref index.RepRef, published []index.SegmentState) { got[ref.RepID] = len(published) })
		return got
	}
	manifest := func(m *Manager, rt *channelRuntime) string {
		t.Helper()
		ch := rt.Serving().Channel
		out, err := m.vod.render.DASH(ch, ch.Index.Snapshot())
		if err != nil {
			t.Fatal(err)
		}
		return string(out)
	}
	for _, tc := range []struct {
		name, property string
		want           map[string]int
	}{
		{"a trick-mode track", trick, map[string]int{"v": 2, "a": 2, "f": 2}},
		// The same media without the property is a quality like any other.
		{"a second quality", "", map[string]int{"v": 2, "a": 4, "f": 4}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m := managerForTransition(t)
			dataDir := m.gwCfg.Store.DataDir
			if err := m.store.Put("ch", Config{}); err != nil {
				t.Fatal(err)
			}
			rt := registerRuntime(t, m, "ch", ModeLive)
			mpd := seedTrickPeriod(t, dataDir, tc.property)
			parsed, err := imdp.Parse(mpd)
			if err != nil {
				t.Fatal(err)
			}
			rt.watcher.Description().Accept(mpd, parsed, nil, time.Now())
			if from, ok := rt.modes.Claim(claimManual); !ok {
				t.Fatalf("claim refused from %s", from)
			}
			if got, _ := m.publishVOD(ctx, rt, publishFirst); got != vodCompleted {
				t.Fatalf("outcome = %v, want completed", got)
			}
			if got := served(rt); !reflect.DeepEqual(got, tc.want) {
				t.Errorf("after the transition the VOD serves %v, want %v", got, tc.want)
			}
			warnings := buildStatus(rt).VODWarnings
			before := manifest(m, rt)
			if _, whole := m.publishVOD(ctx, rt, publishRefetched); !whole {
				t.Fatal("republish not whole")
			}
			if got := served(rt); !reflect.DeepEqual(got, tc.want) {
				t.Errorf("after a republication the VOD serves %v, want %v", got, tc.want)
			}

			restart := func() (*Manager, *channelRuntime) {
				t.Helper()
				m := newTestManager(t, gocfgFor(dataDir))
				t.Cleanup(m.StopAll)
				rt, err := m.startForTest(ctx, "ch", Config{SourceURL: "http://127.0.0.1:1/manifest.mpd", Enabled: true, IsVOD: true})
				if err != nil {
					t.Fatal(err)
				}
				return m, rt
			}
			m2, again := restart()
			if got := served(again); !reflect.DeepEqual(got, tc.want) {
				t.Errorf("after a restart the VOD serves %v, want %v", got, tc.want)
			}
			if got := manifest(m2, again); got != before {
				t.Errorf("after a restart the manifest is\n%s\nwant the one before it\n%s", got, before)
			}
			if got := buildStatus(again).VODWarnings; !reflect.DeepEqual(got, warnings) {
				t.Errorf("after a restart vod_warnings = %q, want the transition's %q", got, warnings)
			}

			// Without its origin MPD the channel starts VOD failed, its index
			// published by media type alone, and a retry that finds the file
			// serves what the transition did.
			path := store.ChannelOriginMPDPath(dataDir, "ch")
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
			m3, failed := restart()
			if failed.Mode() != ModeVODFailed {
				t.Fatalf("mode without an origin MPD = %v, want VOD failed", failed.Mode())
			}
			if n := servedSegments(failed); n != 10 {
				t.Errorf("a VOD failed channel's index publishes %d segments, want 10 as before", n)
			}
			if err := store.Write(path, mpd); err != nil {
				t.Fatal(err)
			}
			if from, ok := failed.modes.Claim(claimManual); !ok {
				t.Fatalf("claim refused from %s", from)
			}
			if got := newVODTransition(m3, failed).Run(ctx); got != vodCompleted {
				t.Fatalf("retry outcome = %v, want completed", got)
			}
			if got := served(failed); !reflect.DeepEqual(got, tc.want) {
				t.Errorf("after a retry the VOD serves %v, want %v", got, tc.want)
			}
		})
	}
}
