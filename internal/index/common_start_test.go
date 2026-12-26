package index

import (
	"slices"
	"testing"
)

// The Common start of a Period's audio and video is the later of where the
// two start, and each has reached it once it holds a segment that lies mostly
// after it. timed(first, last, shiftMs) is 2 s segments, number n at 2(n-1) s.
func TestCommonStartOf(t *testing.T) {
	reps := func(segs ...[]SegmentState) [][]SegmentState { return segs }
	for _, tc := range []struct {
		name   string
		tracks [][][]SegmentState
		at     float64
		from   []bool
	}{
		{"both from the same second",
			[][][]SegmentState{reps(timed(1, 3, 0)), reps(timed(1, 3, 0))}, 0, []bool{true, true}},
		{"the audio starts later, and the video holds a segment there",
			[][][]SegmentState{reps(timed(1, 5, 0)), reps(timed(4, 5, 0))}, 6, []bool{true, true}},
		{"the audio starts after the video's last segment",
			[][][]SegmentState{reps(timed(1, 2, 0)), reps(timed(4, 5, 0))}, 6, []bool{false, true}},
		{"half of the video's last segment lies after the audio's start",
			[][][]SegmentState{reps(timed(1, 2, 0)), reps(timed(2, 3, 1000))}, 3, []bool{true, true}},
		{"less than half of it does",
			[][][]SegmentState{reps(timed(1, 2, 0)), reps(timed(2, 3, 1001))}, 3.001, []bool{false, true}},
		{"only the audio holds a segment",
			[][][]SegmentState{reps(nil), reps(timed(3, 4, 0))}, 4, []bool{false, true}},
		{"only the audio is given a Representation",
			[][][]SegmentState{nil, reps(timed(3, 4, 0))}, 4, []bool{false, true}},
		{"neither holds a segment",
			[][][]SegmentState{reps(nil), reps(nil, nil)}, 0, []bool{false, false}},
		{"a track starts with the earliest of its Representations, and one of them there is enough",
			[][][]SegmentState{reps(timed(4, 6, 0), timed(2, 2, 0)), reps(timed(3, 3, 0), timed(6, 6, 0))}, 4, []bool{true, true}},
		{"a Representation starts where its first segment does, though a later one lies earlier",
			[][][]SegmentState{reps(append(timed(6, 7, 0), timed(1, 1, 0)...)), reps(timed(3, 4, 0))}, 10, []bool{true, false}},
		{"both start before second 0",
			[][][]SegmentState{reps(timed(1, 2, -10000)), reps(timed(1, 2, -8000))}, -8, []bool{true, true}},
		{"one track alone",
			[][][]SegmentState{reps(timed(2, 3, 0))}, 2, []bool{true}},
		{"one track alone that holds nothing",
			[][][]SegmentState{reps(nil)}, 0, []bool{false}},
		{"three tracks",
			[][][]SegmentState{reps(timed(1, 9, 0)), reps(timed(5, 9, 0)), reps(timed(2, 3, 0))}, 8, []bool{true, true, false}},
		{"no track", nil, 0, []bool{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := CommonStartOf(tc.tracks...)
			if got.At != tc.at || !slices.Equal(got.From, tc.from) {
				t.Errorf("CommonStartOf = at %v, from %v; want at %v, from %v", got.At, got.From, tc.at, tc.from)
			}
			if want := !slices.Contains(tc.from, false); got.Reached() != want {
				t.Errorf("Reached = %v, want %v", got.Reached(), want)
			}
		})
	}
}
