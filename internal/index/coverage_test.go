package index

import "testing"

// Coverage is where the media of a Representation starts and ends, and
// whether it says so itself. Who decides by it reads both: where a VOD starts
// and ends, which of its qualities it offers and what it warns of.
func TestCoverageOf(t *testing.T) {
	ts := func(segs []SegmentState) []SegmentState {
		for i := range segs {
			segs[i].Path = "/data/p0/v0/1.ts"
		}
		return segs
	}
	vtt := func(segs []SegmentState) []SegmentState {
		for i := range segs {
			segs[i].Path = "/data/p0/t0/1.vtt"
		}
		return segs
	}
	for _, tc := range []struct {
		name string
		segs []SegmentState
		want Coverage
	}{
		{"nothing stored", nil, Coverage{}},
		{"from the first start to the last end", timed(3, 10, 0), Coverage{Stored: true, Start: 4, End: 20}},
		{"a hole is covered: a cut is for who lists it", append(timed(1, 2, 0), timed(9, 10, 0)...), Coverage{Stored: true, Start: 0, End: 20}},
		{"no timing", untimed(1, 3), Coverage{Stored: true, Unclear: true}},
		{"a segment with none among others", append(timed(1, 3, 0), untimed(4, 4)...), Coverage{Stored: true, Unclear: true}},
		{"MPEG-TS: counted from its own playlist", ts(timed(1, 5, 0)), Coverage{Stored: true, End: 10, Unclear: true}},
		{"WebVTT", vtt(timed(1, 5, 0)), Coverage{Stored: true, End: 10, Unclear: true}},
		{"time that goes back", append(timed(1, 3, 100_000), timed(4, 6, 0)...), Coverage{Stored: true, Start: 100, End: 12, Unclear: true}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := CoverageOf(tc.segs); got != tc.want {
				t.Errorf("CoverageOf = %+v, want %+v", got, tc.want)
			}
		})
	}
}

// Together, Representations cover from the earliest start to the latest end,
// and where one is unclear so is the whole.
func TestCoverageWith(t *testing.T) {
	a, b := Coverage{Stored: true, Start: 4, End: 10}, Coverage{Stored: true, Start: 6, End: 20}
	for _, tc := range []struct {
		name     string
		one, two Coverage
		want     Coverage
	}{
		{"two", a, b, Coverage{Stored: true, Start: 4, End: 20}},
		{"one inside the other", Coverage{Stored: true, Start: 0, End: 30}, a, Coverage{Stored: true, Start: 0, End: 30}},
		{"nothing stored of one", Coverage{}, a, a},
		{"one unclear", a, Coverage{Stored: true, Start: 6, End: 20, Unclear: true}, Coverage{Stored: true, Start: 4, End: 20, Unclear: true}},
	} {
		if got := tc.one.With(tc.two); got != tc.want {
			t.Errorf("%s: %+v, want %+v", tc.name, got, tc.want)
		}
		if got := tc.two.With(tc.one); got != tc.want {
			t.Errorf("%s, the other way round: %+v, want %+v", tc.name, got, tc.want)
		}
	}
}
