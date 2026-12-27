package hlsingest

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/a840817a/sluice/internal/config"
	"github.com/a840817a/sluice/internal/hlsdesc"
	"github.com/a840817a/sluice/internal/hlssrc"
	"github.com/a840817a/sluice/internal/index"
	"github.com/a840817a/sluice/internal/index/indextest"
	"github.com/a840817a/sluice/internal/queue"
)

var liveNow = time.Date(2026, 5, 4, 3, 2, 1, 0, time.UTC)

// fmp4Playlist is mediaPlaylist for an fMP4 source.
func fmp4Playlist(startSeq uint64, n int, durSec float64) *hlssrc.Media {
	m := mediaPlaylist(startSeq, n, durSec)
	for i := range m.Segments {
		m.Segments[i].Map = &hlssrc.MapInfo{URI: "https://origin.example.com/live/init.mp4"}
	}
	return m
}

func videoVariant() variant {
	v := testVariant()
	v.asID, v.mediaType = VideoASID, "video"
	return v
}

// storeAt publishes 6 s segments of v, number n starting at media second
// n*6 + offset, as the processor does from their own timestamps.
func storeAt(t testing.TB, w *Watcher, v variant, periodID string, offset float64, nums ...uint64) {
	t.Helper()
	ref := index.RepRef{PeriodID: periodID, ASID: v.asID, RepID: v.RepID, MediaType: v.mediaType}
	for _, n := range nums {
		start := int64(math.Round((float64(n)*6 + offset) * 48000))
		indextest.Publish(t, w.ci, indextest.Segs(ref, index.SegmentState{
			SegNo: n, StartPTS: start, EndPTS: start + 6*48000, Timescale: 48000,
		})...)
	}
}

// startsOf is what LiveStarts measures at liveNow.
func startsOf(w *Watcher, periodIDs ...string) map[string]hlsdesc.LiveStart {
	starts, _ := w.liveStartsAt(w.ci.Snapshot(), periodIDs, liveNow)
	return starts
}

func wantStart(t *testing.T, got map[string]hlsdesc.LiveStart, periodID string, at time.Time, media float64) {
	t.Helper()
	start, ok := got[periodID]
	if !ok {
		t.Fatalf("no start of period %q in %v", periodID, got)
	}
	if !start.At.Equal(at) || math.Abs(start.MediaSec-media) > 0.001 {
		t.Errorf("period %q starts at %v with media %v, want %v with %v", periodID, start.At, start.MediaSec, at, media)
	}
}

// The media a live playlist ends with has just come out when the playlist is
// read, whichever of its segments is stored first, and what was measured
// stays as it is.
func TestLiveStartIsMeasuredOnceFromThePlaylistsEnd(t *testing.T) {
	path := filepath.Join(t.TempDir(), "hls-source.json")
	ci := index.NewChannelIndex(index.PublishImmediately, index.Retention{})
	open := func() *Watcher {
		return NewWatcher(config.Config{}, "ch1", "https://origin.example.com/live/master.m3u8", nil, path, ci, queue.NewBroker(64))
	}
	w, v := open(), videoVariant()

	w.noteLiveEdge(v, "0", fmp4Playlist(10, 5, 6), liveNow)
	if got := startsOf(w, "0"); len(got) != 0 {
		t.Fatalf("LiveStarts = %v with nothing stored, want none", got)
	}

	// Segments 10 to 14, 30 s, at media seconds 1060 to 1090.
	storeAt(t, w, v, "0", 1000, 11)
	began := liveNow.Add(-30 * time.Second)
	wantStart(t, startsOf(w, "0"), "0", began, 1060)

	w.noteLiveEdge(v, "0", fmp4Playlist(12, 5, 6), liveNow.Add(17*time.Second))
	storeAt(t, w, v, "0", 1000, 12, 13, 14, 15, 16)
	wantStart(t, startsOf(w, "0"), "0", began, 1060)

	restarted := open()
	restarted.noteLiveEdge(v, "0", fmp4Playlist(14, 5, 6), liveNow.Add(31*time.Second))
	wantStart(t, startsOf(restarted, "0"), "0", began, 1060)
}

// With nothing stored, what a saved start says of the origin cannot be
// checked against anything.
func TestLiveStartIsNotRestoredWithoutItsMedia(t *testing.T) {
	path := filepath.Join(t.TempDir(), "hls-source.json")
	w := stateWatcher(t, path)
	w.liveStarts["0"] = hlsdesc.LiveStart{At: liveNow, MediaSec: 60}
	w.saveState()
	if got := startsOf(stateWatcher(t, path)); len(got) != 0 {
		t.Errorf("LiveStarts = %v over an empty index, want none", got)
	}
}

// An upgraded channel has media from before the playlist it reads first.
func TestLiveStartReachesBackToTheOldestStored(t *testing.T) {
	w, v := newTestWatcher(), videoVariant()
	storeAt(t, w, v, "0", 0, 2, 3, 4, 5, 6)
	w.noteLiveEdge(v, "0", fmp4Playlist(5, 5, 6), liveNow) // ends at media second 60
	wantStart(t, startsOf(w, "0"), "0", liveNow.Add(-48*time.Second), 12)
}

// A period starts where its audio and its video have both started, and of two
// readings the one taken sooner after its playlist changed tells the clock.
func TestLiveStartIsWhereAudioAndVideoHaveBothStarted(t *testing.T) {
	w, v, a := newTestWatcher(), videoVariant(), audioVariant()
	a.asID = AudioASID
	w.noteLiveEdge(v, "0", fmp4Playlist(10, 5, 6), liveNow)
	w.noteLiveEdge(a, "0", fmp4Playlist(11, 5, 6), liveNow.Add(2*time.Second))
	storeAt(t, w, v, "0", 0, 10)
	storeAt(t, w, a, "0", 0, 11)
	// Media 0 came out at 90 s before the video was read, 94 s before the
	// audio was.
	wantStart(t, startsOf(w, "0"), "0", liveNow.Add((2-96+66)*time.Second), 66)
}

// The start is the first segment's own, to the tick: the one the manifest
// lists first, whether the audio or the video it lists starts a frame later,
// and whatever the playlist rounds its durations to.
func TestLiveStartIsTheFirstListedSegmentsOwn(t *testing.T) {
	for _, tc := range []struct{ video, audio float64 }{{0, 0.021}, {0.021, 0}} {
		w, v, a := newTestWatcher(), videoVariant(), audioVariant()
		w.noteLiveEdge(v, "0", fmp4Playlist(9, 6, 6.002), liveNow)
		w.noteLiveEdge(a, "0", fmp4Playlist(10, 5, 6.002), liveNow)
		storeAt(t, w, v, "0", tc.video, 9, 10, 11, 12, 13, 14)
		storeAt(t, w, a, "0", tc.audio, 10, 11, 12, 13, 14)
		if got := startsOf(w, "0")["0"].MediaSec; got != 60 {
			t.Errorf("video %v s late, audio %v: the period starts at media %v, want 60", tc.video, tc.audio, got)
		}
	}
}

// An origin that starts over gets a start of its own, and none comes before
// the one it follows.
func TestLiveStartOfEachPeriod(t *testing.T) {
	w, v := newTestWatcher(), videoVariant()
	w.noteLiveEdge(v, "0", fmp4Playlist(100, 5, 6), liveNow)
	storeAt(t, w, v, "0", 0, 100)
	startsOf(w, "0")
	first := liveNow.Add(-30 * time.Second)

	w.noteLiveEdge(v, "1", fmp4Playlist(0, 2, 6), liveNow.Add(time.Minute))
	storeAt(t, w, v, "1", 0, 0)
	if got := startsOf(w); len(got) != 1 {
		t.Errorf("LiveStarts = %v, want period 1 measured only when it is asked for", got)
	}
	got := startsOf(w, "0", "1")
	wantStart(t, got, "0", first, 600)
	wantStart(t, got, "1", liveNow.Add(48*time.Second), 0)

	// The gateway's clock was set back.
	w.noteLiveEdge(v, "2", fmp4Playlist(0, 2, 6), liveNow.Add(-time.Hour))
	storeAt(t, w, v, "2", 0, 0)
	wantStart(t, startsOf(w, "2"), "2", liveNow.Add(48*time.Second), 0)
}

// Until something is stored the reading follows the playlist, but one that
// has nothing new is older news than the reading there is.
func TestLiveStartReadingFollowsThePlaylist(t *testing.T) {
	w, v := newTestWatcher(), videoVariant()
	w.noteLiveEdge(v, "0", fmp4Playlist(0, 5, 6), liveNow)
	w.noteLiveEdge(v, "0", fmp4Playlist(20, 5, 6), liveNow.Add(2*time.Minute))
	w.noteLiveEdge(v, "0", fmp4Playlist(20, 5, 6), liveNow.Add(2*time.Minute+5*time.Second))
	storeAt(t, w, v, "0", 0, 22)
	wantStart(t, startsOf(w, "0"), "0", liveNow.Add(90*time.Second), 120)
}

// A reading that one of its segments is stored of is kept, however many follow
// before a manifest is asked for: the start does not depend on when that is.
func TestLiveStartKeepsTheFirstReadingThatServes(t *testing.T) {
	w, v := newTestWatcher(), videoVariant()
	w.noteLiveEdge(v, "0", fmp4Playlist(0, 5, 6), liveNow)
	storeAt(t, w, v, "0", 0, 0, 1, 2, 3, 4)
	w.noteLiveEdge(v, "0", fmp4Playlist(1, 5, 6), liveNow.Add(11*time.Second)) // 5 s after segment 5 came out
	wantStart(t, startsOf(w, "0"), "0", liveNow.Add(-30*time.Second), 0)
}

// A segment stored with no timescale says nothing of time, not that it is 0.
func TestLiveStartPassesOverAnUntimedSegment(t *testing.T) {
	w, v := newTestWatcher(), videoVariant()
	w.noteLiveEdge(v, "0", fmp4Playlist(10, 5, 6), liveNow)
	indextest.Publish(t, w.ci, indextest.Segs(
		index.RepRef{PeriodID: "0", ASID: v.asID, RepID: v.RepID, MediaType: v.mediaType}, index.SegmentState{SegNo: 10})...)
	if got := startsOf(w, "0"); len(got) != 0 {
		t.Fatalf("LiveStarts = %v from an untimed segment, want none", got)
	}
	storeAt(t, w, v, "0", 0, 11)
	wantStart(t, startsOf(w, "0"), "0", liveNow.Add(-30*time.Second), 60)
}

// Media times on the two sides of a discontinuity are unrelated.
func TestLiveStartDoesNotCountAcrossADiscontinuity(t *testing.T) {
	w, v := newTestWatcher(), videoVariant()
	m := fmp4Playlist(10, 5, 6)
	m.Segments[3].Discontinuity = true
	w.noteLiveEdge(v, "0", m, liveNow)
	storeAt(t, w, v, "0", 0, 12)
	if got := startsOf(w, "0"); len(got) != 0 {
		t.Fatalf("LiveStarts = %v from a segment before the discontinuity, want none", got)
	}
	storeAt(t, w, v, "0", 0, 13)
	wantStart(t, startsOf(w, "0"), "0", liveNow.Add(-18*time.Second), 72)
}

// Only a live fMP4 playlist of audio or video has an edge to measure.
func TestLiveStartIsOnlyMeasuredOnLiveFMP4Media(t *testing.T) {
	ended := fmp4Playlist(0, 5, 6)
	ended.EndList = true
	text := videoVariant()
	text.kind = renditionSubtitle
	for name, tc := range map[string]struct {
		v variant
		m *hlssrc.Media
	}{
		"finished":  {videoVariant(), ended},
		"mpeg-ts":   {videoVariant(), mediaPlaylist(0, 5, 6)},
		"subtitles": {text, fmp4Playlist(0, 5, 6)},
		"empty":     {videoVariant(), fmp4Playlist(0, 0, 6)},
	} {
		t.Run(name, func(t *testing.T) {
			w := newTestWatcher()
			w.noteLiveEdge(tc.v, "0", tc.m, liveNow)
			storeAt(t, w, tc.v, "0", 0, 0, 1, 2)
			if got := startsOf(w, "0"); len(got) != 0 {
				t.Errorf("LiveStarts = %v, want none", got)
			}
		})
	}
}

// The audio and the video are stored one after the other. A start measured
// from the first of them would be that of one track for good.
func TestLiveStartWaitsForAudioAndVideo(t *testing.T) {
	v, a := videoVariant(), audioVariant()
	low := v
	low.RepID = "v1"
	text := variant{Variant: hlsdesc.Variant{RepID: "s0"}, asID: "2", rendition: true, kind: renditionSubtitle}
	open := func() *Watcher {
		w := newTestWatcher()
		w.variants = []variant{v, low, a, text} // low, a quality that never comes
		w.noteLiveEdge(a, "0", fmp4Playlist(10, 5, 6), liveNow)
		storeAt(t, w, a, "0", 0.3, 10, 11)
		return w
	}
	periods := []string{"0", "7"} // no playlist of 7 was read

	w := open()
	if starts, pending := w.liveStartsAt(w.ci.Snapshot(), periods, liveNow.Add(liveStartWait-1)); len(starts) != 0 || !slices.Equal(pending, []string{"0"}) {
		t.Fatalf("with the audio alone: starts %v, pending %v; want none, and period 0", starts, pending)
	}
	w.noteLiveEdge(v, "0", fmp4Playlist(10, 5, 6), liveNow.Add(time.Second))
	storeAt(t, w, v, "0", 0, 10)
	starts, pending := w.liveStartsAt(w.ci.Snapshot(), periods, liveNow.Add(2*time.Second))
	if len(pending) != 0 {
		t.Errorf("pending %v with both stored, want none", pending)
	}
	wantStart(t, starts, "0", liveNow.Add(-30300*time.Millisecond), 60)

	w = open() // whose video never comes
	starts, pending = w.liveStartsAt(w.ci.Snapshot(), periods, liveNow.Add(liveStartWait))
	if len(pending) != 0 {
		t.Errorf("pending %v after %v, want none", pending, liveStartWait)
	}
	wantStart(t, starts, "0", liveNow.Add(-30*time.Second), 60.3)
}

// The other track's first segments may come late: one further on does not
// make a manifest of both.
func TestLiveStartWaitsForWhereAudioAndVideoMeet(t *testing.T) {
	w, v, a := newTestWatcher(), videoVariant(), audioVariant()
	w.variants = []variant{v, a}
	w.noteLiveEdge(v, "0", fmp4Playlist(10, 5, 6), liveNow)
	w.noteLiveEdge(a, "0", fmp4Playlist(10, 5, 6), liveNow)
	storeAt(t, w, v, "0", 0, 10, 11)
	storeAt(t, w, a, "0", 0, 12)
	pending := func() []string {
		_, pending := w.liveStartsAt(w.ci.Snapshot(), []string{"0"}, liveNow)
		return pending
	}
	for range 20 { // in whichever order the two are looked at
		if got := pending(); len(got) != 1 {
			t.Fatalf("pending %v with the audio past the video's end, want period 0", got)
		}
	}
	before := w.ci.Snapshot()
	storeAt(t, w, v, "0", 0, 12)
	if _, got := w.liveStartsAt(before, []string{"0"}, liveNow); len(got) != 1 {
		t.Errorf("pending %v for a manifest of what was there before, want period 0", got)
	}
	if got := pending(); len(got) != 0 {
		t.Errorf("pending %v with both at segment 12, want none", got)
	}
}

// The wait is counted from the first reading, also when others replace it.
func TestLiveStartWaitIsCountedFromTheFirstReading(t *testing.T) {
	w, v := newTestWatcher(), videoVariant()
	w.variants = []variant{v, audioVariant()}
	w.noteLiveEdge(v, "0", fmp4Playlist(0, 5, 6), liveNow)
	w.noteLiveEdge(v, "0", fmp4Playlist(1, 5, 6), liveNow.Add(6*time.Second))
	w.noteLiveEdge(v, "0", fmp4Playlist(2, 5, 6), liveNow.Add(9*time.Second))
	storeAt(t, w, v, "0", 0, 4)
	if starts, _ := w.liveStartsAt(w.ci.Snapshot(), []string{"0"}, liveNow.Add(liveStartWait)); len(starts) != 1 {
		t.Errorf("still waiting %v after the first reading", liveStartWait)
	}
}

// What the wait reads as published is the snapshot a manifest is about to list
// from: a segment stored after it was taken does not end the wait.
func TestLiveStartWaitsForWhatTheSnapshotHasPublished(t *testing.T) {
	v, a := videoVariant(), audioVariant()
	w := NewWatcher(config.Config{}, "ch1", "https://origin.example.com/live/master.m3u8", nil, "",
		index.NewChannelIndex(index.PublishImmediately, index.Retention{}), queue.NewBroker(16))
	w.variants = []variant{v, a}
	w.noteLiveEdge(v, "0", fmp4Playlist(10, 5, 6), liveNow)
	commit := func(v variant, n uint64) {
		w.ci.Commit(index.RepRef{PeriodID: "0", ASID: v.asID, RepID: v.RepID, MediaType: v.mediaType}, index.SegmentState{
			SegNo: n, StartPTS: int64(n) * 6000, EndPTS: int64(n+1) * 6000, Timescale: 1000,
		})
	}
	commit(a, 8)
	commit(v, 10)
	if _, pending := w.liveStartsAt(w.ci.Snapshot(), []string{"0"}, liveNow); len(pending) != 1 {
		t.Errorf("pending %v with no audio beside the video, want period 0", pending)
	}
	before := w.ci.Snapshot()
	commit(a, 10)
	if _, pending := w.liveStartsAt(before, []string{"0"}, liveNow); len(pending) != 1 {
		t.Errorf("pending %v on the snapshot from before the audio, want period 0", pending)
	}
	if _, pending := w.liveStartsAt(w.ci.Snapshot(), []string{"0"}, liveNow); len(pending) != 0 {
		t.Errorf("pending %v with both published, want none", pending)
	}
}

// Of writers at the same time, the last to write has seen what all of them
// saved.
func TestConcurrentSavesKeepEveryLiveStart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "hls-source.json")
	w := stateWatcher(t, path)
	const writers = 64
	var wg sync.WaitGroup
	for i := range writers {
		wg.Go(func() {
			w.mu.Lock()
			w.liveStarts[strconv.Itoa(i)] = hlsdesc.LiveStart{At: liveNow}
			w.mu.Unlock()
			w.saveState()
		})
	}
	wg.Wait()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var st sourceState
	if err := json.Unmarshal(data, &st); err != nil {
		t.Fatal(err)
	}
	if len(st.LiveStarts) != writers {
		t.Errorf("%d live starts in the file, want %d", len(st.LiveStarts), writers)
	}
}
