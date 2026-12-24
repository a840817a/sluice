package presentation

import (
	"fmt"
	"reflect"
	"testing"

	"github.com/a840817a/sluice/internal/index"
)

// unevenTrack is what a VOD stores of one Representation: 2 s segments
// numbered first to last, segment n starting at 2(n-1) s plus shiftMs. From
// segment back on, if set, they start 1000 s earlier than that, as after an
// HLS discontinuity. They are fMP4 files, or MPEG-TS ones with ts.
type unevenTrack struct {
	period, as, mediaType, rep string
	first, last                int
	shiftMs                    int64
	untimed, ts                bool
	back                       int
	follows                    bool // made for trick mode
}

// unevenVOD is a DASH channel's VOD over an index of a finished recording
// that holds tracks, published in one pass as the rebuild from disk does.
func unevenVOD(t *testing.T, tracks ...unevenTrack) (Channel, index.Snapshot) {
	t.Helper()
	ci := index.NewChannelIndex(index.PublishFinished, index.Retention{})
	for _, tr := range tracks {
		ref := index.RepRef{PeriodID: tr.period, ASID: tr.as, RepID: tr.rep, MediaType: tr.mediaType, Follows: tr.follows}
		for n := tr.first; n <= tr.last; n++ {
			start := int64(n-1)*2000 + tr.shiftMs
			if tr.back > 0 && n >= tr.back {
				start -= 1000_000
			}
			ext := ".m4s"
			if tr.ts {
				ext = ".ts"
			}
			seg := index.SegmentState{SegNo: uint64(n), StartPTS: start, EndPTS: start + 2000, Timescale: 1000,
				Path: fmt.Sprintf("/data/%s/%s/%d%s", tr.period, tr.rep, n, ext)}
			if tr.untimed {
				seg.StartPTS, seg.EndPTS, seg.Timescale = 0, 0, 0
			}
			ci.Commit(ref, seg)
		}
	}
	ci.PublishStored(nil)
	return Channel{ID: "c1", Index: ci, VOD: true, KeepAll: true}, ci.Snapshot()
}

// A VOD plays a period from where its audio and video have both started to
// where the first of them ends, and its warnings say what is stored outside
// that, and which Representations miss part of it.
func TestVODWarningsSayWhereTracksDoNotCoverTheSameTime(t *testing.T) {
	track := func(as, mediaType, rep string) func(first, last int) unevenTrack {
		return func(first, last int) unevenTrack {
			return unevenTrack{period: "p0", as: as, mediaType: mediaType, rep: rep, first: first, last: last}
		}
	}
	v, v1 := track("0", index.MediaVideo, "v0"), track("0", index.MediaVideo, "v1")
	a, a1, a2 := track("1", index.MediaAudio, "a0"), track("2", index.MediaAudio, "a1"), track("3", index.MediaAudio, "a2")
	shifted := func(tr unevenTrack, ms int64) unevenTrack { tr.shiftMs = ms; return tr }
	in := func(period string, tr unevenTrack) unevenTrack { tr.period = period; return tr }
	untimed := func(tr unevenTrack) unevenTrack { tr.untimed = true; return tr }
	ts := func(tr unevenTrack) unevenTrack { tr.ts = true; return tr }
	back := func(tr unevenTrack, at int) unevenTrack { tr.shiftMs, tr.back = 1000_000, at; return tr }

	for _, tc := range []struct {
		name   string
		tracks []unevenTrack
		want   []string
	}{
		{"tracks of one length", []unevenTrack{v(1, 20), a(1, 20)}, nil},
		{"audio 21 ms off the video", []unevenTrack{v(1, 20), shifted(a(1, 20), 21)}, nil},

		{"a second audio that ends early is offered",
			[]unevenTrack{v(1, 20), a(1, 20), a1(1, 5)},
			[]string{`audio Representation "a1" ends 30s before period "p0" does: with this track a player can stop there`}},
		{"a second audio that starts late is offered",
			[]unevenTrack{v(1, 20), a(1, 20), a1(11, 20)},
			[]string{`audio Representation "a1" starts 20s after period "p0" does: with this track a player can skip to there`}},
		{"a second audio that ends exactly half a segment early",
			[]unevenTrack{v(1, 20), a(1, 20), shifted(a1(1, 20), -1000)}, nil},
		{"and one that ends earlier than that",
			[]unevenTrack{v(1, 20), a(1, 20), shifted(a1(1, 20), -1001)},
			[]string{`audio Representation "a1" ends 1.001s before period "p0" does: with this track a player can stop there`}},
		{"a second audio that starts exactly half a segment late",
			[]unevenTrack{v(1, 20), a(1, 20), shifted(a1(1, 19), 1000)}, nil},
		{"late and early at once: the starts, then the ends",
			[]unevenTrack{v(1, 20), a(1, 20), a1(3, 18)},
			[]string{
				`audio Representation "a1" starts 4s after period "p0" does: with this track a player can skip to there`,
				`audio Representation "a1" ends 4s before period "p0" does: with this track a player can stop there`,
			}},
		{"two of one type off by the same: one line",
			[]unevenTrack{v(1, 20), a(1, 20), a1(1, 5), a2(1, 5)},
			[]string{`audio Representations "a1", "a2" end 30s before period "p0" does: with this track a player can stop there`}},
		{"by different amounts: a line each",
			[]unevenTrack{v(1, 20), a(1, 20), a1(1, 5), a2(1, 6)},
			[]string{
				`audio Representation "a1" ends 30s before period "p0" does: with this track a player can stop there`,
				`audio Representation "a2" ends 28s before period "p0" does: with this track a player can stop there`,
			}},

		{"a second quality that ends 10 s early is offered",
			[]unevenTrack{v(1, 20), v1(1, 15), a(1, 20)},
			[]string{`video Representation "v1" ends 10s before period "p0" does: with this track a player can stop there`}},
		{"one that ends earlier is not",
			[]unevenTrack{v(1, 20), v1(1, 14), a(1, 20)},
			[]string{`video Representation "v1" ends 12s before period "p0" does: left out of the VOD`}},
		{"nor one that starts late",
			[]unevenTrack{v(1, 20), v1(7, 20), a(1, 20)},
			[]string{`video Representation "v1" starts 12s after period "p0" does: left out of the VOD`}},

		{"one segment of the video before the audio starts, and one after it ends",
			[]unevenTrack{v(1, 20), a(2, 19)}, nil},
		{"two of each",
			[]unevenTrack{v(1, 20), a(3, 18)},
			[]string{
				`video stored for 4s before the audio starts, in period "p0", is not served: the VOD starts where both do`,
				`video stored for 4s after the audio ends, in period "p0", is not served: the VOD ends where the first of them does`,
			}},
		{"all of the audio ends early",
			[]unevenTrack{v(1, 20), a(1, 12), a1(1, 10)},
			[]string{
				`video stored for 16s after the audio ends, in period "p0", is not served: the VOD ends where the first of them does`,
				`audio Representation "a1" ends 4s before period "p0" does: with this track a player can stop there`,
			}},
		{"the video ends early: the most that one of the audio Representations stores",
			[]unevenTrack{v(1, 12), a(1, 20), a1(1, 15)},
			[]string{`audio stored for 16s after the video ends, in period "p0", is not served: the VOD ends where the first of them does`}},
		{"whichever of them it is",
			[]unevenTrack{v(1, 12), a(1, 15), a1(1, 20)},
			[]string{`audio stored for 16s after the video ends, in period "p0", is not served: the VOD ends where the first of them does`}},
		{"the video starts late",
			[]unevenTrack{v(8, 20), a(1, 20), a1(5, 20)},
			[]string{`audio stored for 14s before the video starts, in period "p0", is not served: the VOD starts where both do`}},
		{"the audio starts late and ends early",
			[]unevenTrack{v(1, 20), a(4, 18)},
			[]string{
				`video stored for 6s before the audio starts, in period "p0", is not served: the VOD starts where both do`,
				`video stored for 4s after the audio ends, in period "p0", is not served: the VOD ends where the first of them does`,
			}},
		{"a second audio stored only after the video ends",
			[]unevenTrack{v(1, 12), a(1, 12), a1(14, 20)},
			[]string{
				`audio stored for 14s after the video ends, in period "p0", is not served: the VOD ends where the first of them does`,
				`audio Representation "a1" has nothing stored where period "p0" plays: left out of the VOD`,
			}},

		{"a Representation without timing is not spoken of, nor measured against",
			[]unevenTrack{v(1, 20), a(1, 20), untimed(a1(1, 3))}, nil},
		// The time of an MPEG-TS segment is counted up from its own track's
		// playlist, so a track that missed segments only seems to end early.
		{"MPEG-TS tracks are not: their time does not say where they are",
			[]unevenTrack{ts(v(1, 20)), ts(v1(1, 8)), ts(a(1, 10))}, nil},
		{"nor is an MPEG-TS track beside fMP4 ones",
			[]unevenTrack{v(1, 20), a(1, 20), ts(a1(1, 3)), a2(1, 18)},
			[]string{`audio Representation "a2" ends 4s before period "p0" does: with this track a player can stop there`}},
		{"nor one whose time goes back, whatever the others lack",
			[]unevenTrack{back(v(1, 20), 11), shifted(v1(1, 10), 1000_000), back(a(1, 20), 11)}, nil},
		{"text is not spoken of",
			[]unevenTrack{v(1, 20), a(1, 20), {period: "p0", as: "4", mediaType: index.MediaText, rep: "t0", first: 1, last: 3}}, nil},
		{"each period by itself, in the order they play",
			[]unevenTrack{in("p1", v(1, 20)), in("p1", a(1, 20)), in("p1", a1(1, 10)), v(1, 20), a(1, 20), a1(1, 18)},
			[]string{
				`audio Representation "a1" ends 4s before period "p0" does: with this track a player can stop there`,
				`audio Representation "a1" ends 20s before period "p1" does: with this track a player can stop there`,
			}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ch, snap := unevenVOD(t, tc.tracks...)
			if got := vodUneven(ch, snap); !reflect.DeepEqual(got, tc.want) {
				t.Errorf("vodUneven:\n got %q\nwant %q", got, tc.want)
			}
			ch.VOD = false
			if got := vodUneven(ch, snap); got != nil {
				t.Errorf("a channel that is not VOD: %q, want nothing", got)
			}
		})
	}
}

// The lines come after the cuts and before the Representations nothing is
// stored of.
func TestVODPlaybackWarningsSayUnevenTracksAfterTheCuts(t *testing.T) {
	// Video 1 to 3 and 5 to 6 (a hole), audio 1 to 10: the DASH manifest ends
	// at the hole, and the video ends 8 s before the audio.
	held := allHeld("p0", append(numbers(1, 3), numbers(5, 6)...), numbers(1, 10), nil)
	ch, snap := vodCutChannel(t, held, "p0")
	got := (&Generator{}).VODPlaybackWarnings(ch, snap)
	want := []string{
		`DASH manifest ends 6s into the VOD, in period "p0": segments stored after a hole in the segment numbers are not served`,
		`HLS playlist of v0 ends 6s into the VOD, in period "p0": segments stored after a hole in the segment numbers are not served`,
		`video Representation "v0" ends 8s before period "p0" does: with this track a player can stop there`,
		`text Representation "t0" (en) has no stored segment: the VOD does not offer it`,
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("VODPlaybackWarnings:\n got %q\nwant %q", got, want)
	}
}
