package index

import (
	"fmt"
	"reflect"
	"testing"
)

// storedTrack is what one Representation of a finished recording holds.
type storedTrack struct {
	period, as, mediaType, rep string
	segs                       []SegmentState
	follows                    bool
}

// follows is tr as a track made for trick mode.
func follows(tr storedTrack) storedTrack { tr.follows = true; return tr }

// timed is the 2 s segments numbered first to last, segment n starting at
// 2(n-1) s plus shiftMs.
func timed(first, last int, shiftMs int64) []SegmentState {
	var segs []SegmentState
	for n := first; n <= last; n++ {
		start := int64(n-1)*2000 + shiftMs
		segs = append(segs, SegmentState{SegNo: uint64(n), StartPTS: start, EndPTS: start + 2000, Timescale: 1000})
	}
	return segs
}

// untimed is segments first to last with no timing.
func untimed(first, last int) []SegmentState {
	var segs []SegmentState
	for n := first; n <= last; n++ {
		segs = append(segs, SegmentState{SegNo: uint64(n)})
	}
	return segs
}

// stored is segs as the gateway stores a track of that format.
func stored(ext string, segs []SegmentState) []SegmentState {
	for i := range segs {
		segs[i].Path = fmt.Sprintf("/data/%d%s", segs[i].SegNo, ext)
	}
	return segs
}

func video(period, as, rep string, segs ...[]SegmentState) storedTrack {
	return storedTrack{period, as, MediaVideo, rep, flatten(segs), false}
}

func audio(period, as, rep string, segs ...[]SegmentState) storedTrack {
	return storedTrack{period, as, MediaAudio, rep, flatten(segs), false}
}

func text(period, as, rep string, segs ...[]SegmentState) storedTrack {
	return storedTrack{period, as, MediaText, rep, flatten(segs), false}
}

func flatten(parts [][]SegmentState) []SegmentState {
	var all []SegmentState
	for _, p := range parts {
		all = append(all, p...)
	}
	return all
}

// rebuilt is an index under policy filled as RebuildFromDisk fills one:
// every segment committed, then each period published once, told which tracks
// follow.
func rebuilt(policy PublishPolicy, tracks []storedTrack) *ChannelIndex {
	ci := NewChannelIndex(policy, Retention{})
	following := map[RepRef]bool{}
	for _, tr := range tracks {
		following[RepRef{PeriodID: tr.period, ASID: tr.as, RepID: tr.rep}] = tr.follows
		as := ci.Period(tr.period).AS(tr.as)
		as.SetMediaType(tr.mediaType)
		rep := as.rep(tr.rep)
		for _, seg := range tr.segs {
			rep.commit(seg)
		}
	}
	ci.PublishStored(func(ref RepRef) bool {
		return following[RepRef{PeriodID: ref.PeriodID, ASID: ref.ASID, RepID: ref.RepID}]
	})
	return ci
}

// numbers is the segment numbers of segs.
func numbers(segs []SegmentState) []int {
	var nos []int
	for _, s := range segs {
		nos = append(nos, int(s.SegNo))
	}
	return nos
}

// nos is the numbers first to last.
func nos(first, last int) []int {
	var out []int
	for n := first; n <= last; n++ {
		out = append(out, n)
	}
	return out
}

// The index of a finished recording has nothing left to wait for: it
// publishes what is stored from where the audio and the video have both
// started to where the first of the two ends, each as long as its longest
// track (PublishFinished). Under the A/V barrier the same recording, rebuilt,
// was cut where its shortest audio AdaptationSet ended, while the live index
// had published all of it.
func TestFinishedIndexPublishesWhereBothPlay(t *testing.T) {
	type holds map[string][]int // "period/as/rep" → segment numbers
	for _, tc := range []struct {
		name     string
		tracks   []storedTrack
		want     holds // published
		withheld holds // committed and not published; nil for none
	}{
		{"audio and video of one length",
			[]storedTrack{video("p0", "0", "v0", timed(1, 10, 0)), audio("p0", "1", "a0", timed(1, 10, 21))},
			holds{"p0/0/v0": nos(1, 10), "p0/1/a0": nos(1, 10)}, nil},
		{"a second audio AdaptationSet that ends early: the others run on",
			[]storedTrack{video("p0", "0", "v0", timed(1, 10, 0)), audio("p0", "1", "a0", timed(1, 10, 0)), audio("p0", "2", "a1", timed(1, 5, 0))},
			holds{"p0/0/v0": nos(1, 10), "p0/1/a0": nos(1, 10), "p0/2/a1": nos(1, 5)}, nil},
		{"a second video Representation that ends early: the others run on",
			[]storedTrack{video("p0", "0", "v0", timed(1, 10, 0)), video("p0", "0", "v1", timed(1, 5, 0)), audio("p0", "1", "a0", timed(1, 10, 0))},
			holds{"p0/0/v0": nos(1, 10), "p0/0/v1": nos(1, 5), "p0/1/a0": nos(1, 10)}, nil},
		{"all of the audio ends early: the video after its longest is left out",
			[]storedTrack{video("p0", "0", "v0", timed(1, 10, 0)), video("p0", "0", "v1", timed(1, 10, 0)), audio("p0", "1", "a0", timed(1, 6, 0)), audio("p0", "2", "a1", timed(1, 4, 0))},
			holds{"p0/0/v0": nos(1, 6), "p0/0/v1": nos(1, 6), "p0/1/a0": nos(1, 6), "p0/2/a1": nos(1, 4)},
			holds{"p0/0/v0": nos(7, 10), "p0/0/v1": nos(7, 10)}},
		{"the video ends early: the audio after it is left out",
			[]storedTrack{video("p0", "0", "v0", timed(1, 6, 0)), audio("p0", "1", "a0", timed(1, 10, 0))},
			holds{"p0/0/v0": nos(1, 6), "p0/1/a0": nos(1, 6)},
			holds{"p0/1/a0": nos(7, 10)}},
		{"a last segment half of which the other covers is kept",
			[]storedTrack{video("p0", "0", "v0", timed(1, 10, 0)), audio("p0", "1", "a0", timed(1, 9, 1000))},
			holds{"p0/0/v0": nos(1, 10), "p0/1/a0": nos(1, 9)}, nil},
		{"and one it covers less of is not",
			[]storedTrack{video("p0", "0", "v0", timed(1, 10, 0)), audio("p0", "1", "a0", timed(1, 9, 999))},
			holds{"p0/0/v0": nos(1, 9), "p0/1/a0": nos(1, 9)},
			holds{"p0/0/v0": nos(10, 10)}},
		{"text runs to the end of the audio and video, not past it",
			[]storedTrack{video("p0", "0", "v0", timed(1, 6, 0)), audio("p0", "1", "a0", timed(1, 8, 0)), text("p0", "2", "t0", timed(1, 10, -1))},
			holds{"p0/0/v0": nos(1, 6), "p0/1/a0": nos(1, 6), "p0/2/t0": nos(1, 7)},
			holds{"p0/1/a0": nos(7, 8), "p0/2/t0": nos(8, 10)}},
		{"text that starts where they end is past it",
			[]storedTrack{video("p0", "0", "v0", timed(1, 6, 0)), audio("p0", "1", "a0", timed(1, 8, 0)), text("p0", "2", "t0", timed(1, 10, 0))},
			holds{"p0/0/v0": nos(1, 6), "p0/1/a0": nos(1, 6), "p0/2/t0": nos(1, 6)},
			holds{"p0/1/a0": nos(7, 8), "p0/2/t0": nos(7, 10)}},
		{"text without timing is published whole",
			[]storedTrack{video("p0", "0", "v0", timed(1, 6, 0)), audio("p0", "1", "a0", timed(1, 6, 0)), text("p0", "2", "t0", untimed(1, 10))},
			holds{"p0/0/v0": nos(1, 6), "p0/1/a0": nos(1, 6), "p0/2/t0": nos(1, 10)}, nil},
		{"a hole in the audio: the video beside it is published",
			[]storedTrack{video("p0", "0", "v0", timed(1, 10, 0)), audio("p0", "1", "a0", timed(1, 4, 0), timed(7, 10, 0))},
			holds{"p0/0/v0": nos(1, 10), "p0/1/a0": append(nos(1, 4), nos(7, 10)...)}, nil},

		{"the video starts later: the audio before it is left out",
			[]storedTrack{video("p0", "0", "v0", timed(8, 10, 0)), audio("p0", "1", "a0", timed(1, 10, 0))},
			holds{"p0/0/v0": nos(8, 10), "p0/1/a0": nos(8, 10)},
			holds{"p0/1/a0": nos(1, 7)}},
		{"the audio starts later: the video before it is left out",
			[]storedTrack{video("p0", "0", "v0", timed(1, 10, 0)), video("p0", "0", "v1", timed(1, 10, 0)), audio("p0", "1", "a0", timed(4, 10, 0))},
			holds{"p0/0/v0": nos(4, 10), "p0/0/v1": nos(4, 10), "p0/1/a0": nos(4, 10)},
			holds{"p0/0/v0": nos(1, 3), "p0/0/v1": nos(1, 3)}},
		{"the audio starts 21 ms later: nothing is left out",
			[]storedTrack{video("p0", "0", "v0", timed(1, 10, 0)), audio("p0", "1", "a0", timed(1, 10, 21))},
			holds{"p0/0/v0": nos(1, 10), "p0/1/a0": nos(1, 10)}, nil},
		{"the audio starts more than half a segment later: the video's first is left out",
			[]storedTrack{video("p0", "0", "v0", timed(1, 10, 0)), audio("p0", "1", "a0", timed(1, 9, 1200))},
			holds{"p0/0/v0": nos(2, 10), "p0/1/a0": nos(1, 9)},
			holds{"p0/0/v0": nos(1, 1)}},
		{"a second audio AdaptationSet that starts later moves nothing",
			[]storedTrack{video("p0", "0", "v0", timed(1, 10, 0)), audio("p0", "1", "a0", timed(1, 10, 0)), audio("p0", "2", "a1", timed(6, 10, 0))},
			holds{"p0/0/v0": nos(1, 10), "p0/1/a0": nos(1, 10), "p0/2/a1": nos(6, 10)}, nil},
		{"a second video Representation that starts later moves nothing",
			[]storedTrack{video("p0", "0", "v0", timed(1, 10, 0)), video("p0", "0", "v1", timed(6, 10, 0)), audio("p0", "1", "a0", timed(1, 10, 0))},
			holds{"p0/0/v0": nos(1, 10), "p0/0/v1": nos(6, 10), "p0/1/a0": nos(1, 10)}, nil},
		{"text is published from its start, also before the video's",
			[]storedTrack{video("p0", "0", "v0", timed(3, 10, 0)), audio("p0", "1", "a0", timed(1, 10, 0)), text("p0", "2", "t0", timed(1, 10, 0))},
			holds{"p0/0/v0": nos(3, 10), "p0/1/a0": nos(3, 10), "p0/2/t0": nos(1, 10)},
			holds{"p0/1/a0": nos(1, 2)}},

		{"audio alone", []storedTrack{audio("p0", "1", "a0", timed(1, 10, 0))},
			holds{"p0/1/a0": nos(1, 10)}, nil},
		{"video alone, with text", []storedTrack{video("p0", "0", "v0", timed(3, 10, 0)), text("p0", "2", "t0", timed(1, 10, 0))},
			holds{"p0/0/v0": nos(3, 10), "p0/2/t0": nos(1, 10)}, nil},
		{"a Representation without timing cannot say where it starts: nothing is left out",
			[]storedTrack{video("p0", "0", "v0", untimed(8, 10)), audio("p0", "1", "a0", timed(1, 10, 0))},
			holds{"p0/0/v0": nos(8, 10), "p0/1/a0": nos(1, 10)}, nil},
		{"nor when another Representation of its type says where that starts",
			[]storedTrack{video("p0", "0", "v0", timed(8, 10, 0)), audio("p0", "1", "a0", timed(1, 10, 0)), audio("p0", "2", "a1", untimed(1, 3))},
			holds{"p0/0/v0": nos(8, 10), "p0/1/a0": nos(1, 10), "p0/2/a1": nos(1, 3)}, nil},
		{"timestamps that put the video wholly before the audio leave nothing out",
			[]storedTrack{video("p0", "0", "v0", timed(1, 10, 0)), audio("p0", "1", "a0", timed(1, 10, 100_000))},
			holds{"p0/0/v0": nos(1, 10), "p0/1/a0": nos(1, 10)}, nil},
		{"a time that goes back cannot say where the audio ends: nothing is left out",
			// Audio 7 to 10 carry timestamps that start again from zero.
			[]storedTrack{video("p0", "0", "v0", timed(4, 10, 0)), audio("p0", "1", "a0", timed(1, 6, 0), timed(7, 10, -12_000))},
			holds{"p0/0/v0": nos(4, 10), "p0/1/a0": nos(1, 10)}, nil},
		{"MPEG-TS tracks do not say where they are beside one another: nothing is left out",
			[]storedTrack{video("p0", "0", "v0", stored(".ts", timed(1, 10, 0))), audio("p0", "1", "a0", stored(".ts", timed(1, 5, 0)))},
			holds{"p0/0/v0": nos(1, 10), "p0/1/a0": nos(1, 5)}, nil},
		{"nor does an fMP4 one beside an MPEG-TS one",
			[]storedTrack{video("p0", "0", "v0", stored(".m4s", timed(1, 10, 0))), audio("p0", "1", "a0", stored(".ts", timed(1, 5, 0)))},
			holds{"p0/0/v0": nos(1, 10), "p0/1/a0": nos(1, 5)}, nil},
		{"whichever of the two it is",
			[]storedTrack{video("p0", "0", "v0", stored(".ts", timed(1, 10, 0))), audio("p0", "1", "a0", stored(".m4s", timed(1, 5, 0)))},
			holds{"p0/0/v0": nos(1, 10), "p0/1/a0": nos(1, 5)}, nil},
		{"fMP4 tracks do, and WebVTT text beside them is published whole",
			[]storedTrack{video("p0", "0", "v0", stored(".m4s", timed(1, 10, 0))), audio("p0", "1", "a0", stored(".m4s", timed(1, 5, 0))), text("p0", "2", "t0", stored(".vtt", timed(1, 10, 0)))},
			holds{"p0/0/v0": nos(1, 5), "p0/1/a0": nos(1, 5), "p0/2/t0": nos(1, 10)},
			holds{"p0/0/v0": nos(6, 10)}},
		{"a trick-mode track longer than the video does not extend it, and is cut as text is",
			[]storedTrack{video("p0", "0", "v0", timed(1, 6, 0)), audio("p0", "1", "a0", timed(1, 10, 0)), follows(video("p0", "2", "f0", timed(1, 10, -1)))},
			holds{"p0/0/v0": nos(1, 6), "p0/1/a0": nos(1, 6), "p0/2/f0": nos(1, 7)},
			holds{"p0/1/a0": nos(7, 10), "p0/2/f0": nos(8, 10)}},
		{"one shorter than the video does not shorten it",
			[]storedTrack{video("p0", "0", "v0", timed(1, 10, 0)), audio("p0", "1", "a0", timed(1, 10, 0)), follows(video("p0", "2", "f0", timed(3, 5, 0)))},
			holds{"p0/0/v0": nos(1, 10), "p0/1/a0": nos(1, 10), "p0/2/f0": nos(3, 5)}, nil},
		{"one that starts before the video does not start it earlier, and is published from its start",
			[]storedTrack{video("p0", "0", "v0", timed(4, 10, 0)), audio("p0", "1", "a0", timed(1, 10, 0)), follows(video("p0", "2", "f0", timed(1, 10, 0)))},
			holds{"p0/0/v0": nos(4, 10), "p0/1/a0": nos(4, 10), "p0/2/f0": nos(1, 10)},
			holds{"p0/1/a0": nos(1, 3)}},
		{"one in the AdaptationSet of the video is told apart from it",
			[]storedTrack{video("p0", "0", "v0", timed(1, 6, 0)), follows(video("p0", "0", "f0", timed(1, 10, 0))), audio("p0", "1", "a0", timed(1, 10, 0))},
			holds{"p0/0/v0": nos(1, 6), "p0/0/f0": nos(1, 6), "p0/1/a0": nos(1, 6)},
			holds{"p0/0/f0": nos(7, 10), "p0/1/a0": nos(7, 10)}},
		{"trick-mode audio longer than the audio does not extend it either",
			[]storedTrack{video("p0", "0", "v0", timed(1, 10, 0)), audio("p0", "1", "a0", timed(1, 6, 0)), follows(audio("p0", "2", "f0", timed(1, 10, 0)))},
			holds{"p0/0/v0": nos(1, 6), "p0/1/a0": nos(1, 6), "p0/2/f0": nos(1, 6)},
			holds{"p0/0/v0": nos(7, 10), "p0/2/f0": nos(7, 10)}},
		{"one whose time is unclear leaves the audio and the video to say where the period ends",
			[]storedTrack{video("p0", "0", "v0", timed(1, 6, 0)), audio("p0", "1", "a0", timed(1, 10, 0)), follows(video("p0", "2", "f0", untimed(1, 10)))},
			holds{"p0/0/v0": nos(1, 6), "p0/1/a0": nos(1, 6), "p0/2/f0": nos(1, 10)},
			holds{"p0/1/a0": nos(7, 10)}},
		{"beside audio alone it is no video: all is published",
			[]storedTrack{audio("p0", "1", "a0", timed(1, 10, 0)), follows(video("p0", "2", "f0", timed(1, 5, 0)))},
			holds{"p0/1/a0": nos(1, 10), "p0/2/f0": nos(1, 5)}, nil},
		{"each period by itself",
			[]storedTrack{
				video("p0", "0", "v0", timed(3, 5, 0)), audio("p0", "1", "a0", timed(1, 5, 0)),
				video("p1", "0", "v0", timed(1, 5, 0)), audio("p1", "1", "a0", timed(2, 4, 0)),
			},
			holds{"p0/0/v0": nos(3, 5), "p0/1/a0": nos(3, 5), "p1/0/v0": nos(2, 4), "p1/1/a0": nos(2, 4)},
			holds{"p0/1/a0": nos(1, 2), "p1/0/v0": {1, 5}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			snap := rebuilt(PublishFinished, tc.tracks).Snapshot()
			got, withheld := holds{}, holds{}
			snap.ForEachRep(func(ref RepRef, published []SegmentState) {
				key := ref.PeriodID + "/" + ref.ASID + "/" + ref.RepID
				got[key] = numbers(published)
				if w := snap.Withheld(ref.PeriodID, ref.ASID, ref.RepID); len(w) > 0 {
					withheld[key] = numbers(w)
				}
			})
			if !reflect.DeepEqual(got, tc.want) {
				t.Errorf("published %v, want %v", got, tc.want)
			}
			if want := tc.withheld; len(withheld) != len(want) || len(want) > 0 && !reflect.DeepEqual(withheld, want) {
				t.Errorf("withheld %v, want %v", withheld, want)
			}
		})
	}
}

// The same recording under the A/V barrier, published once as the rebuild
// does: what PublishFinished is there to change. A live index under the
// barrier publishes every one of these segments in the end.
func TestBarrierInOnePassCutsAtTheShortestAudio(t *testing.T) {
	ci := rebuilt(PublishAVBarrier, []storedTrack{
		video("p0", "0", "v0", timed(1, 10, 0)), audio("p0", "1", "a0", timed(1, 10, 0)), audio("p0", "2", "a1", timed(1, 5, 0)),
	})
	snap := ci.Snapshot()
	for _, rep := range []struct{ as, id string }{{"0", "v0"}, {"1", "a0"}, {"2", "a1"}} {
		if got := numbers(snap.Published("p0", rep.as, rep.id)); !reflect.DeepEqual(got, nos(1, 5)) {
			t.Errorf("%s: published %v, want 1 to 5", rep.id, got)
		}
	}
	if got := numbers(snap.Withheld("p0", "0", "v0")); !reflect.DeepEqual(got, nos(6, 10)) {
		t.Errorf("v0: withheld %v, want 6 to 10", got)
	}
}

// A snapshot says nothing is withheld of a Representation it does not hold.
func TestSnapshotWithheldOfAnUnknownRepresentation(t *testing.T) {
	snap := rebuilt(PublishFinished, []storedTrack{audio("p0", "1", "a0", timed(1, 2, 0))}).Snapshot()
	if w := snap.Withheld("p0", "0", "v0"); w != nil {
		t.Errorf("withheld %v, want nil", w)
	}
}

// Without withholds what is published of the representations it is given,
// in order with what was withheld before, and changes neither the others nor
// the snapshot it is called on.
func TestSnapshotWithout(t *testing.T) {
	snap := rebuilt(PublishFinished, []storedTrack{video("p0", "0", "v0", timed(1, 10, 0)), audio("p0", "1", "a0", timed(3, 8, 0))}).Snapshot()
	v0 := RepRef{PeriodID: "p0", ASID: "0", RepID: "v0", MediaType: MediaVideo}
	out := snap.Without(map[RepRef]bool{v0: true})
	if got := out.Published("p0", "0", "v0"); got != nil {
		t.Errorf("published %v, want nothing", numbers(got))
	}
	if got := numbers(out.Withheld("p0", "0", "v0")); !reflect.DeepEqual(got, nos(1, 10)) {
		t.Errorf("withheld %v, want 1 to 10", got)
	}
	if !out.hasRep("p0", "0", "v0") {
		t.Error("the representation is gone from the snapshot")
	}
	if got := numbers(out.Published("p0", "1", "a0")); !reflect.DeepEqual(got, nos(3, 8)) {
		t.Errorf("a0: published %v, want 3 to 8", got)
	}
	if got := numbers(snap.Published("p0", "0", "v0")); !reflect.DeepEqual(got, nos(3, 8)) {
		t.Errorf("the original now publishes %v, want 3 to 8", got)
	}
	if got := numbers(snap.Withheld("p0", "0", "v0")); !reflect.DeepEqual(got, []int{1, 2, 9, 10}) {
		t.Errorf("the original now withholds %v, want 1, 2, 9, 10", got)
	}
}
