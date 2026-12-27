package index

import (
	"testing"
	"time"
)

// committedAndPublished commits seg under ref and fails the test unless that
// commit published it.
func committedAndPublished(t *testing.T, ci *ChannelIndex, ref RepRef, seg SegmentState) {
	t.Helper()
	res := ci.Commit(ref, seg)
	published := numbers(ci.Snapshot().Published(ref.PeriodID, ref.ASID, ref.RepID))
	if res.Published != 1 || len(published) == 0 || published[len(published)-1] != int(seg.SegNo) {
		t.Errorf("commit of %s %d published %d segments, the Representation now publishes %v; want that segment published",
			ref.RepID, seg.SegNo, res.Published, published)
	}
}

// Under PublishImmediately a commit publishes its segment whatever the
// Period's other track holds at that time.
func TestCommitPublishesWithoutTheOtherTrack(t *testing.T) {
	video := RepRef{PeriodID: "p0", ASID: "0", RepID: "v0", MediaType: MediaVideo}
	audio := RepRef{PeriodID: "p0", ASID: "1", RepID: "a0", MediaType: MediaAudio}
	for _, tc := range []struct {
		name string
		// pair says whether segment 1 of both tracks is committed first.
		pair bool
		ref  RepRef
		no   int
	}{
		{"a video segment with no audio covering its time", true, video, 2},
		{"an audio segment with no video covering its time", true, audio, 2},
		{"the first video segment of a Period that has no audio yet", false, video, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ci := NewChannelIndex(PublishImmediately, Retention{})
			if tc.pair {
				committedAndPublished(t, ci, video, timed(1, 1, 0)[0])
				committedAndPublished(t, ci, audio, timed(1, 1, 0)[0])
			}
			committedAndPublished(t, ci, tc.ref, timed(tc.no, tc.no, 0)[0])
		})
	}
}

// On a channel that keeps a window, video goes on being published after the
// audio has stopped and all of it has aged out.
func TestCommitPublishesVideoAfterTheAudioAgedOut(t *testing.T) {
	video := RepRef{PeriodID: "p0", ASID: "0", RepID: "v0", MediaType: MediaVideo}
	audio := RepRef{PeriodID: "p0", ASID: "1", RepID: "a0", MediaType: MediaAudio}
	ci := NewChannelIndex(PublishImmediately, Retention{Bounded: true, Window: Window{Depth: 6 * time.Second}})
	for n := 1; n <= 3; n++ {
		committedAndPublished(t, ci, video, timed(n, n, 0)[0])
		committedAndPublished(t, ci, audio, timed(n, n, 0)[0])
	}
	// The 2 s video segment 7 ends at 14 s, so the window starts at 8 s, past
	// the audio's end at 6 s.
	for n := 4; n <= 7; n++ {
		committedAndPublished(t, ci, video, timed(n, n, 0)[0])
	}
	if published, committed, expired := ci.FindRep("p0", "1", "a0").StatusCounts(); published != 0 || committed != 0 || expired != 3 {
		t.Fatalf("audio published %d, committed %d, expired %d, want all 3 expired", published, committed, expired)
	}
	for n := 8; n <= 10; n++ {
		committedAndPublished(t, ci, video, timed(n, n, 0)[0])
	}
}
