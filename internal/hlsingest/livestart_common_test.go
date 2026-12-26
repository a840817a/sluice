package hlsingest

import (
	"slices"
	"testing"

	"github.com/a840817a/sluice/internal/index"
	"github.com/a840817a/sluice/internal/index/indextest"
)

// A period waits by the Common start the live manifest lists from, where a
// track starts with its first segment: here the video's first segment is at
// 60 s and a later one of it lies at 0 s, and the audio holds 30 s to 36 s.
// The video starts at 60 s, so the audio holds nothing there and the period
// waits; with the audio at 60 s it does not.
func TestLiveStartWaitsByEachTracksFirstSegment(t *testing.T) {
	w, v, a := newTestWatcher(), videoVariant(), audioVariant()
	w.variants = []variant{v, a}
	w.noteLiveEdge(v, "0", fmp4Playlist(10, 5, 6), liveNow)
	w.noteLiveEdge(a, "0", fmp4Playlist(10, 5, 6), liveNow)
	storeAt(t, w, v, "0", 0, 10)   // 60 s
	storeAt(t, w, v, "0", -66, 11) // 0 s: time goes back
	storeAt(t, w, a, "0", -30, 10) // 30 s
	if _, pending := w.liveStartsAt(w.ci.Snapshot(), []string{"0"}, liveNow); !slices.Equal(pending, []string{"0"}) {
		t.Errorf("pending %v with no audio where the video's first segment starts, want period 0", pending)
	}
	storeAt(t, w, a, "0", -6, 11) // 60 s
	if _, pending := w.liveStartsAt(w.ci.Snapshot(), []string{"0"}, liveNow); len(pending) != 0 {
		t.Errorf("pending %v with the audio at the video's first segment, want none", pending)
	}
}

// A segment without timing is left out before the Common start is read: here
// the video holds one, then a segment from 66 s to 72 s, and the audio holds
// 60 s to 66 s. Without the first the video starts at 66 s, where the audio
// holds nothing, so the period waits.
func TestLiveStartWaitIsReadWithoutUntimedSegments(t *testing.T) {
	w, v, a := newTestWatcher(), videoVariant(), audioVariant()
	w.variants = []variant{v, a}
	w.noteLiveEdge(v, "0", fmp4Playlist(10, 5, 6), liveNow)
	w.noteLiveEdge(a, "0", fmp4Playlist(10, 5, 6), liveNow)
	ref := index.RepRef{PeriodID: "0", ASID: v.asID, RepID: v.RepID, MediaType: v.mediaType}
	indextest.Publish(t, w.ci, indextest.Segs(ref, index.SegmentState{SegNo: 10})...)
	storeAt(t, w, v, "0", 0, 11) // 66 s
	storeAt(t, w, a, "0", 0, 10) // 60 s
	if _, pending := w.liveStartsAt(w.ci.Snapshot(), []string{"0"}, liveNow); !slices.Equal(pending, []string{"0"}) {
		t.Errorf("pending %v with no audio at 66 s, want period 0", pending)
	}
}

// Where every start lies before second 0 the Common start does too: here the
// video holds -100 s to -94 s and -50 s to -44 s and the audio -50 s to
// -44 s, both from -50 s, so the period does not wait.
func TestLiveStartWaitBeforeSecondZero(t *testing.T) {
	w, v, a := newTestWatcher(), videoVariant(), audioVariant()
	w.variants = []variant{v, a}
	w.noteLiveEdge(v, "0", fmp4Playlist(10, 5, 6), liveNow)
	w.noteLiveEdge(a, "0", fmp4Playlist(10, 5, 6), liveNow)
	storeAt(t, w, v, "0", -160, 10) // -100 s
	storeAt(t, w, v, "0", -116, 11) // -50 s
	storeAt(t, w, a, "0", -110, 10) // -50 s
	if _, pending := w.liveStartsAt(w.ci.Snapshot(), []string{"0"}, liveNow); len(pending) != 0 {
		t.Errorf("pending %v with both from -50 s, want none", pending)
	}
}
