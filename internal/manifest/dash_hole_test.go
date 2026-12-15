package manifest

import (
	"encoding/xml"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/a840817a/sluice/internal/index"
	"github.com/a840817a/sluice/internal/index/indextest"
	imdp "github.com/a840817a/sluice/internal/mpd"
)

// A DASH client numbers the segments of a $Number$ SegmentTemplate by
// position, from startNumber: the third entry of the timeline is segment
// startNumber+2. Stored numbers that skip (1,2,3,7,8,9) therefore send the
// client for segment 4 where segment 7 starts, a 404 or the wrong media. The
// served manifest lists one run of consecutive numbers instead: the oldest for
// a VOD, the static modes, the newest for live.

// servedRep is what a served manifest lists for one Representation.
type servedRep struct {
	nos         []uint64 // the numbers a client derives by position
	startNumber uint64
	pto         uint64
	end         int64 // where the last listed segment ends, in ticks
	timeline    bool  // false: named before any segment is stored
	empty       bool  // named with a SegmentTimeline that has no entry, as a dynamic manifest does
}

type servedPeriod struct {
	id, start, duration string
}

// servedMPD is a served manifest read back, keyed "period/representation".
type servedMPD struct {
	raw      string
	duration string // mediaPresentationDuration
	periods  []servedPeriod
	reps     map[string]servedRep
}

type xmlServed struct {
	Duration string `xml:"mediaPresentationDuration,attr"`
	Periods  []struct {
		ID       string `xml:"id,attr"`
		Start    string `xml:"start,attr"`
		Duration string `xml:"duration,attr"`
		Sets     []struct {
			Reps []struct {
				ID       string `xml:"id,attr"`
				Template struct {
					StartNumber *uint64 `xml:"startNumber,attr"`
					PTO         uint64  `xml:"presentationTimeOffset,attr"`
					Timeline    *struct {
						S []struct {
							T *int64 `xml:"t,attr"`
							D int64  `xml:"d,attr"`
							R int64  `xml:"r,attr"`
						} `xml:"S"`
					} `xml:"SegmentTimeline"`
				} `xml:"SegmentTemplate"`
			} `xml:"Representation"`
		} `xml:"AdaptationSet"`
	} `xml:"Period"`
}

// serve generates the manifest of origin over snap and reads it back. It also
// checks, for every segment the manifest lists, what a client does: the number
// it derives by position is the stored number of the segment that starts at
// that time, and that segment is in the index.
func serve(t *testing.T, origin string, snap index.Snapshot, cfg GeneratorConfig) servedMPD {
	t.Helper()
	p, err := imdp.Parse([]byte(origin))
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	return serveParsed(t, p, snap, cfg)
}

// serveParsed is serve for a description that has no origin MPD to parse.
func serveParsed(t *testing.T, p *imdp.ParsedMPD, snap index.Snapshot, cfg GeneratorConfig) servedMPD {
	t.Helper()
	if cfg.GatewayBaseURL == "" {
		cfg.GatewayBaseURL = "https://gw.example.com"
		cfg.ChannelID = "ch1"
	}
	out, err := Generate(p, snap, cfg)
	if err != nil {
		t.Fatalf("Generate: %v", err)
	}
	var doc xmlServed
	if err := xml.Unmarshal(out, &doc); err != nil {
		t.Fatalf("decode: %v", err)
	}
	got := servedMPD{raw: string(out), duration: doc.Duration, reps: map[string]servedRep{}}
	for _, period := range doc.Periods {
		got.periods = append(got.periods, servedPeriod{period.ID, period.Start, period.Duration})
		for _, set := range period.Sets {
			for _, rep := range set.Reps {
				key := period.ID + "/" + rep.ID
				tmpl := rep.Template
				if tmpl.Timeline == nil || len(tmpl.Timeline.S) == 0 {
					got.reps[key] = servedRep{empty: tmpl.Timeline != nil}
					continue
				}
				sr := servedRep{timeline: true, startNumber: 1, pto: tmpl.PTO}
				if tmpl.StartNumber != nil {
					sr.startNumber = *tmpl.StartNumber
				}
				stored := storedSegments(p, snap, period.ID, rep.ID)
				num, cur := sr.startNumber, int64(0)
				for _, s := range tmpl.Timeline.S {
					if s.T != nil {
						cur = *s.T
					}
					for i := int64(0); i <= s.R; i++ {
						sr.nos = append(sr.nos, num)
						// Rewound timestamps can give two segments one start time.
						ok := slices.ContainsFunc(stored[cur], func(seg index.SegmentState) bool {
							return seg.SegNo == num && seg.EndPTS-seg.StartPTS == s.D
						})
						if !ok {
							t.Errorf("%s: a client derives segment %d (d=%d) at t=%d, but no stored segment with that number starts there (stored there: %v):\n%s",
								key, num, s.D, cur, stored[cur], out)
						}
						num++
						cur += s.D
					}
				}
				sr.end = cur
				got.reps[key] = sr
			}
		}
	}
	return got
}

// storedSegments are the published segments of representation repID of period
// periodID by the time they start.
func storedSegments(p *imdp.ParsedMPD, snap index.Snapshot, periodID, repID string) map[int64][]index.SegmentState {
	out := map[int64][]index.SegmentState{}
	for _, pp := range p.Periods {
		if pp.ID != periodID {
			continue
		}
		for _, as := range pp.AdaptationSets {
			for _, rep := range as.Representations {
				if rep.ID != repID {
					continue
				}
				for _, s := range snap.Published(pp.ID, as.ID, rep.ID) {
					out[s.StartPTS] = append(out[s.StartPTS], s)
				}
			}
		}
	}
	return out
}

// lists fails the test unless key lists exactly the numbers want; none means
// the Representation is left out of the manifest.
func (m servedMPD) lists(t *testing.T, key string, want ...uint64) {
	t.Helper()
	got, ok := m.reps[key]
	switch {
	case len(want) == 0 && ok:
		t.Errorf("%s is listed (%v, timeline %v), want it left out:\n%s", key, got.nos, got.timeline, m.raw)
	case len(want) > 0 && !got.timeline:
		t.Errorf("%s lists no timeline, want %v:\n%s", key, want, m.raw)
	case len(want) > 0 && !slices.Equal(got.nos, want):
		t.Errorf("%s lists %v, want %v:\n%s", key, got.nos, want, m.raw)
	case len(want) > 0 && got.startNumber != want[0]:
		t.Errorf("%s startNumber = %d, want %d", key, got.startNumber, want[0])
	}
}

func (m servedMPD) periodIDs() []string {
	var ids []string
	for _, p := range m.periods {
		ids = append(ids, p.id)
	}
	return ids
}

func (m servedMPD) wantPeriods(t *testing.T, want ...string) {
	t.Helper()
	if got := m.periodIDs(); !slices.Equal(got, want) {
		t.Errorf("periods = %v, want %v:\n%s", got, want, m.raw)
	}
}

// holeConfig is the configuration of a mode with no live window: a window would
// hide segments, and these cases are about holes.
func holeConfig(mode Mode) GeneratorConfig {
	cfg := goldenConfig(mode)
	cfg.Window = index.Window{}
	return cfg
}

// holeRuns is what the modes list of the same hole: the VOD and the static
// modes keep the oldest run, live the newest.
type holeRuns struct{ oldest, newest []uint64 }

func nums(first, last uint64) []uint64 {
	var out []uint64
	for n := first; n <= last; n++ {
		out = append(out, n)
	}
	return out
}

func TestServedManifestListsOneRunOfSegments(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))
	const t0 = 1000 // the stream's first timestamp, in seconds

	for _, tc := range []struct {
		name   string
		spans  []span
		oldest []uint64
		newest []uint64
	}{
		{"no hole", nos(1, 9), nums(1, 9), nums(1, 9)},
		{"first segment missing", nos(3, 9), nums(3, 9), nums(3, 9)},
		{"segment 2 missing", nos(1, 1, 3, 9), nums(1, 1), nums(3, 9)},
		{"middle hole", nos(1, 3, 7, 9), nums(1, 3), nums(7, 9)},
		{"end hole", nos(1, 8, 10, 10), nums(1, 8), nums(10, 10)},
		{"two holes", nos(1, 2, 4, 5, 7, 9), nums(1, 2), nums(7, 9)},
		{"numbers run on across a gap in time", []span{{1, 4, 0}, {5, 9, 180000 * 3}}, nums(1, 9), nums(1, 9)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, m := range []struct {
				name      string
				mode      Mode
				endedLive bool
				want      []uint64
			}{
				{"vod", ModeVOD, false, tc.oldest},
				{"static", ModeStatic, false, tc.oldest},
				{"static ingesting", ModeStaticIngesting, false, tc.oldest},
				{"static ingesting, of a live source that ended", ModeStaticIngesting, true, tc.newest},
				{"live", ModeLive, false, tc.newest},
				// Only a source still downloading can have ended live.
				{"vod, of a live source that ended", ModeVOD, true, tc.oldest},
			} {
				t.Run(m.name, func(t *testing.T) {
					snap := publish(t, index.PublishImmediately, at(t0, goldenTracks("p0", tc.spans)...)...)
					cfg := holeConfig(m.mode)
					cfg.EndedLive = m.endedLive
					got := serve(t, origin, snap, cfg)
					for _, rep := range []string{"p0/v0", "p0/a0", "p0/t0"} {
						got.lists(t, rep, m.want...)
					}
				})
			}
		})
	}
}

// A live cut starts every Representation at one time but leaves every
// presentationTimeOffset at the Period's anchor, where the first stored
// segments start, so that audio and video stay in step.
func TestServedLiveCutKeepsThePresentationTimeOffset(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))
	snap := publish(t, index.PublishImmediately, at(1000, goldenTracks("p0", nos(1, 3, 7, 9))...)...)
	got := serve(t, origin, snap, holeConfig(ModeLive))

	for key, want := range map[string]uint64{"p0/v0": 1000 * 90000, "p0/a0": 1000 * 48000, "p0/t0": 1000 * 1000} {
		got.lists(t, key, 7, 8, 9)
		if got.reps[key].pto != want {
			t.Errorf("%s presentationTimeOffset = %d, want %d (where its segment 1 starts)", key, got.reps[key].pto, want)
		}
	}
}

// One Representation with a hole cuts them all at one time, so a client is not
// given tracks that end or start at different places. A Representation that has
// no hole of its own does not move that time.
func TestServedCutIsOneTimeForEveryRepresentation(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))
	// Segments of 3 s in the audio set, which the cut time (a multiple of 2 s
	// in the video) does not divide.
	longAudio := audio("p0", "a0", nos(1, 6))
	longAudio.dur = 144000
	tracks := at(1000,
		video("p0", "v0", nos(1, 3, 7, 9)), // the one rung of the ladder with a hole
		video("p0", "v1", nos(1, 9)),
		longAudio,
		text("p0", "t0", nos(1, 9)))

	t.Run("vod cuts where the oldest run ends", func(t *testing.T) {
		got := serve(t, origin, publish(t, index.PublishImmediately, tracks...), holeConfig(ModeVOD))
		got.lists(t, "p0/v0", 1, 2, 3)
		got.lists(t, "p0/v1", 1, 2, 3)
		got.lists(t, "p0/a0", 1, 2) // segment 3 starts at 6 s
		got.lists(t, "p0/t0", 1, 2, 3)
	})
	t.Run("live cuts where the newest run starts", func(t *testing.T) {
		got := serve(t, origin, publish(t, index.PublishImmediately, tracks...), holeConfig(ModeLive))
		got.lists(t, "p0/v0", 7, 8, 9)
		got.lists(t, "p0/v1", 7, 8, 9)
		got.lists(t, "p0/a0", 5, 6) // segment 4 ends at 12 s, where the run starts
		got.lists(t, "p0/t0", 7, 8, 9)
		// The Representation without a hole keeps its own offset.
		if pto, want := got.reps["p0/v1"].pto, uint64(1000*90000); pto != want {
			t.Errorf("v1 presentationTimeOffset = %d, want %d", pto, want)
		}
	})
}

// When two Representations have holes in different places, the cut is where
// the first of their oldest runs ends, or where the last of their newest runs
// starts: the one time at which every Representation has a segment to list.
func TestServedCutOfHolesInDifferentPlaces(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))
	tracks := at(1000,
		video("p0", "v0", nos(1, 3, 7, 9)),
		video("p0", "v1", nos(1, 5, 9, 9)),
		audio("p0", "a0", nos(1, 9)))
	snap := publish(t, index.PublishImmediately, tracks...)

	vod := serve(t, origin, snap, holeConfig(ModeVOD))
	vod.lists(t, "p0/v0", 1, 2, 3)
	vod.lists(t, "p0/v1", 1, 2, 3)
	vod.lists(t, "p0/a0", 1, 2, 3)

	live := serve(t, origin, snap, holeConfig(ModeLive))
	live.lists(t, "p0/v0", 9)
	live.lists(t, "p0/v1", 9)
	live.lists(t, "p0/a0", 9)
}

// A hole in the audio cuts the video whichever way the index publishes. The
// A/V barrier does not close the hole for the video: once the audio has no
// segment waiting, it publishes the video that has no audio beside it.
func TestServedCutOfAnAudioHole(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))
	tracks := at(1000,
		video("p0", "v0", nos(1, 9)),
		audio("p0", "a0", nos(1, 3, 7, 9)),
		text("p0", "t0", nos(1, 9)))

	for _, policy := range []struct {
		name   string
		policy index.PublishPolicy
	}{{"barrier", index.PublishAVBarrier}, {"publish immediately", index.PublishImmediately}} {
		t.Run(policy.name, func(t *testing.T) {
			snap := commit(policy.policy, tracks...).Snapshot()
			if v, a := len(snap.Published("p0", "0", "v0")), len(snap.Published("p0", "1", "a0")); v != 9 || a != 6 {
				t.Fatalf("published %d video and %d audio segments, want 9 and 6", v, a)
			}
			vod := serve(t, origin, snap, holeConfig(ModeVOD))
			live := serve(t, origin, snap, holeConfig(ModeLive))
			for _, rep := range []string{"p0/v0", "p0/a0", "p0/t0"} {
				vod.lists(t, rep, 1, 2, 3)
				live.lists(t, rep, 7, 8, 9)
			}
		})
	}
}

// A live manifest that has moved past a hole lists from before it again once
// the hole fills: ingest fetches a segment the origin refused again, for up
// to about a minute, and stores it behind newer ones. The first number the
// manifest lists then goes back. A client that keeps what it already knows
// and only takes what ends later (Shaka 5.3.7) has taken the segments after
// the hole by then and never asks for the one that filled it: it plays past
// that segment's time, though a client that loads the manifest afresh gets
// it.
func TestServedLiveListGoesBackWhenAHoleFills(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))
	list := func(audioNos []span) servedMPD {
		snap := publish(t, index.PublishAVBarrier, at(1000,
			video("p0", "v0", nos(1, 6)),
			audio("p0", "a0", audioNos))...)
		return serve(t, origin, snap, holeConfig(ModeLive))
	}

	before := list(nos(1, 3))
	before.lists(t, "p0/v0", 1, 2, 3, 4, 5, 6)
	before.lists(t, "p0/a0", 1, 2, 3)

	past := list(nos(1, 3, 5, 6))
	past.lists(t, "p0/v0", 5, 6)
	past.lists(t, "p0/a0", 5, 6)

	filled := list(nos(1, 6))
	filled.lists(t, "p0/v0", 1, 2, 3, 4, 5, 6)
	filled.lists(t, "p0/a0", 1, 2, 3, 4, 5, 6)
}

// A hole in a text track cuts that track alone: the picture and sound a client
// plays do not end because the subtitles have a gap.
func TestServedTextHoleDoesNotMoveTheCut(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))
	tracks := at(1000,
		video("p0", "v0", nos(1, 9)),
		audio("p0", "a0", nos(1, 9)),
		text("p0", "t0", nos(1, 3, 7, 9)))

	vod := serve(t, origin, publish(t, index.PublishAVBarrier, tracks...), holeConfig(ModeVOD))
	vod.lists(t, "p0/v0", nums(1, 9)...)
	vod.lists(t, "p0/a0", nums(1, 9)...)
	vod.lists(t, "p0/t0", 1, 2, 3)

	live := serve(t, origin, publish(t, index.PublishAVBarrier, tracks...), holeConfig(ModeLive))
	live.lists(t, "p0/v0", nums(1, 9)...)
	live.lists(t, "p0/a0", nums(1, 9)...)
	live.lists(t, "p0/t0", 7, 8, 9)
}

// A text track is clipped to the cut of the audio and video, and a hole of its
// own inside that leaves only its own run.
func TestServedTextIsClippedToTheCut(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))
	for _, tc := range []struct {
		name       string
		text       []span
		vod, live  []uint64
		noTextLeft bool
	}{
		{"no hole of its own", nos(1, 9), nums(1, 3), nums(7, 9), false},
		{"a hole before the cut", nos(1, 1, 3, 9), nums(1, 1), nums(7, 9), false},
		{"a hole after the cut", nos(1, 2, 4, 9), nums(1, 2), nums(7, 9), false},
		{"only after the cut", nos(8, 9), nil, nums(8, 9), true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tracks := at(1000, video("p0", "v0", nos(1, 3, 7, 9)), audio("p0", "a0", nos(1, 3, 7, 9)), text("p0", "t0", tc.text))
			snap := publish(t, index.PublishAVBarrier, tracks...)
			vod := serve(t, origin, snap, holeConfig(ModeVOD))
			vod.lists(t, "p0/t0", tc.vod...)
			vod.lists(t, "p0/v0", 1, 2, 3) // the text does not move the cut
			live := serve(t, origin, snap, holeConfig(ModeLive))
			live.lists(t, "p0/t0", tc.live...)
			live.lists(t, "p0/v0", 7, 8, 9)
		})
	}
}

// A Representation the cut empties, and one that was never published, are left
// out: the origin's template would announce segments the gateway does not hold
// under numbers the gateway does not use.
func TestServedCutLeavesOutWhatItEmpties(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))
	hole := nos(1, 3, 7, 9)

	t.Run("never published", func(t *testing.T) {
		snap := publish(t, index.PublishAVBarrier, at(1000, goldenTracks("p0", hole)...)...) // v1 has none
		for _, mode := range []Mode{ModeVOD, ModeLive} {
			got := serve(t, origin, snap, holeConfig(mode))
			got.lists(t, "p0/v1")
			if strings.Contains(got.raw, `id="v1"`) {
				t.Errorf("mode %d names v1:\n%s", mode, got.raw)
			}
		}
	})
	t.Run("published only after the cut", func(t *testing.T) {
		tracks := append(goldenTracks("p0", hole), video("p0", "v1", nos(7, 9)))
		snap := publish(t, index.PublishAVBarrier, at(1000, tracks...)...)
		serve(t, origin, snap, holeConfig(ModeVOD)).lists(t, "p0/v1")
		serve(t, origin, snap, holeConfig(ModeLive)).lists(t, "p0/v1", 7, 8, 9)
	})
	t.Run("published only before the cut", func(t *testing.T) {
		tracks := append(goldenTracks("p0", hole), video("p0", "v1", nos(1, 2)))
		snap := publish(t, index.PublishAVBarrier, at(1000, tracks...)...)
		serve(t, origin, snap, holeConfig(ModeVOD)).lists(t, "p0/v1", 1, 2)
		serve(t, origin, snap, holeConfig(ModeLive)).lists(t, "p0/v1")
	})
	t.Run("without a hole what was never published is left out too, beside a listed sibling", func(t *testing.T) {
		snap := publish(t, index.PublishAVBarrier, at(1000, goldenTracks("p0", nos(1, 9))...)...)
		for _, mode := range []Mode{ModeVOD, ModeLive} {
			got := serve(t, origin, snap, holeConfig(mode))
			if rep, ok := got.reps["p0/v1"]; ok || strings.Contains(got.raw, `id="v1"`) {
				t.Errorf("mode %d: v1 = %+v, want it left out:\n%s", mode, rep, got.raw)
			}
		}
	})
}

// The tracks of a live channel are not stored in step, and nothing holds the
// one that is ahead: the A/V barrier publishes a track's segments while the
// other track has nothing committed, which is so at a start, before the
// other's AdaptationSet is in the index, and later whenever all the other has
// is published. The live window is measured for each Representation. So a
// track can be listed past a hole in its numbers before the other has a
// segment there. A cut there would leave the other track out, and a player
// that loads such a manifest does not take the track up when it comes back.
// So the cut waits (liveCutWait): the manifest lists what it would without
// the segments after the hole, until every audio and video AdaptationSet has
// a segment after it or more than the wait is listed there. A hole at the
// live edge is no cut while the safe edge still hides it.
func TestServedLiveCutWhileOneTrackIsAhead(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))
	cfg := goldenConfig(ModeLive)
	cfg.Window = index.Window{Depth: 120 * time.Second, SafeEdge: 6 * time.Second} // the gateway's defaults

	one := func(tr track, n uint64) indextest.Seg {
		tr.spans = nos(n, n)
		return at(1000, tr)[0].segs()[0]
	}
	v := func(n uint64) indextest.Seg { return one(video("p0", "v0", nil), n) }
	v1 := func(n uint64) indextest.Seg { return one(video("p0", "v1", nil), n) }
	a := func(n uint64) indextest.Seg { return one(audio("p0", "a0", nil), n) }
	// audioFrom is audio segments first to last, stored after the rest.
	audioFrom := func(first, last uint64) []indextest.Seg {
		var segs []indextest.Seg
		for n := first; n <= last; n++ {
			segs = append(segs, a(n))
		}
		return segs
	}
	// inStep is segments 1 to last of both tracks, stored one after the other.
	inStep := func(last uint64, then ...indextest.Seg) []indextest.Seg {
		var segs []indextest.Seg
		for n := uint64(1); n <= last; n++ {
			segs = append(segs, v(n), a(n))
		}
		return append(segs, then...)
	}

	// listing is what the manifest says of one Representation: the numbers
	// it lists, or that it names it with nothing to list yet, or neither when
	// the Representation is left out.
	type listing struct {
		nos       []uint64
		announced bool
	}
	lists := func(n ...uint64) listing { return listing{nos: n} }
	leftOut, announced := listing{}, listing{announced: true}

	for _, tc := range []struct {
		name         string
		stored       []indextest.Seg // in the order ingest commits them
		video, audio listing
		// v1, the second Representation of the video AdaptationSet, of which
		// nothing is stored unless a case says so: named with nothing
		// listed while v0 lists nothing either, left out beside a listed v0.
		video1 listing
	}{
		// While only the audio or only the video holds a segment, and no more
		// than the wait, the period lists nothing (startTogether).
		{"start: audio 1 and 3 before any video",
			[]indextest.Seg{a(1), a(3)}, announced, announced, announced},
		// Past the wait it lists what the safe edge shows of it.
		{"start: audio alone past the wait, 7 missing",
			append(audioFrom(1, 6), a(8)), announced, lists(nums(1, 5)...), announced},
		{"start: the hole fills",
			append(audioFrom(1, 6), a(8), a(7)), announced, lists(nums(1, 5)...), announced},
		{"start: video short of the cut",
			[]indextest.Seg{a(1), a(3), v(1), v(2)}, lists(1, 2), lists(1), leftOut},
		{"start: video at the cut",
			[]indextest.Seg{a(1), a(3), v(1), v(2), v(3)}, lists(3), lists(3), leftOut},
		{"start: video 1 and 3 before any audio",
			[]indextest.Seg{v(1), v(3)}, announced, announced, announced},
		{"start: video alone past the wait, 7 missing",
			[]indextest.Seg{v(1), v(2), v(3), v(4), v(5), v(6), v(8)}, lists(nums(1, 5)...), announced, leftOut},
		{"start: one Representation short of the cut is not waited for",
			[]indextest.Seg{v(1), a(1), v1(1), v(3), a(3)}, lists(3), lists(3), leftOut},
		{"running: a hole at the live edge is behind the safe edge",
			inStep(98, a(100)), lists(nums(36, 95)...), lists(nums(38, 97)...), leftOut},
		{"running: a lost segment leaves the safe edge with video one segment behind",
			inStep(98, a(100), v(99), v(100), a(101), v(101), a(102), v(102), a(103)),
			lists(nums(40, 99)...), lists(nums(41, 98)...), leftOut},
		{"running: video catches up",
			inStep(98, a(100), v(99), v(100), a(101), v(101), a(102), v(102), a(103), v(103)), lists(100), lists(100), leftOut},
		{"running: video stays behind, 8 s listed after the hole",
			inStep(98, audioFrom(100, 106)...), lists(nums(36, 95)...), lists(nums(44, 98)...), leftOut},
		{"running: video stays behind, 14 s listed after the hole",
			inStep(98, audioFrom(100, 109)...), leftOut, lists(nums(100, 106)...), leftOut},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// No AdaptationSet is in the index before its first commit, as in
			// ingest, and nothing here needs every segment published.
			ci := index.NewChannelIndex(index.PublishAVBarrier, index.Retention{})
			for _, s := range tc.stored {
				ci.Commit(s.Ref, s.State)
			}
			got := serve(t, origin, ci.Snapshot(), cfg)
			for key, want := range map[string]listing{"p0/v0": tc.video, "p0/v1": tc.video1, "p0/a0": tc.audio} {
				if rep, ok := got.reps[key]; want.announced {
					if !ok || !rep.empty {
						t.Errorf("%s = %+v, listed %v; want an empty SegmentTimeline:\n%s", key, rep, ok, got.raw)
					}
					continue
				} else if ok && len(want.nos) == 0 {
					t.Errorf("%s = %+v, want it left out:\n%s", key, rep, got.raw)
				}
				got.lists(t, key, want.nos...)
			}
		})
	}
}

// The wait is for the newest period only: once a later period lists a
// segment, the cut is made at once, as before.
func TestServedLiveCutDoesNotWaitOnceALaterPeriodLists(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`), goldenPeriod("p1", ` start="PT6S"`))
	ahead := []track{video("p0", "v0", nos(1, 2)), audio("p0", "a0", nos(1, 1, 3, 3))}

	got := serve(t, origin, publish(t, index.PublishAVBarrier, at(1000, ahead...)...), holeConfig(ModeLive))
	got.lists(t, "p0/v0", 1, 2)
	got.lists(t, "p0/a0", 1)

	later := append(ahead, video("p1", "v0", nos(1, 1)), audio("p1", "a0", nos(1, 1)))
	got = serve(t, origin, publish(t, index.PublishAVBarrier, at(1000, later...)...), holeConfig(ModeLive))
	got.lists(t, "p0/v0")
	if _, ok := got.reps["p0/v0"]; ok {
		t.Errorf("p0/v0 is listed, want it left out:\n%s", got.raw)
	}
	got.lists(t, "p0/a0", 3)
	got.lists(t, "p1/v0", 1)
	got.lists(t, "p1/a0", 1)
}

// A live source that has ended is still downloading its last segments, and
// its channel is static ingesting until the VOD is published. Its manifest
// goes on as the live one did: it lists the newest run, and its cut waits for
// the tracks. Listing the oldest run there, as for an asset that was finished
// from its first read, took a live manifest back from the segments after a
// hole to those before it: a player at the live edge stalled, and one that
// reloaded was put at the end of the older run.
func TestServedEndedLiveSourceListsAsLive(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))
	ended := holeConfig(ModeStaticIngesting)
	ended.EndedLive = true

	t.Run("the newest run", func(t *testing.T) {
		tracks := []track{video("p0", "v0", nos(8, 28, 30, 45)), audio("p0", "a0", nos(1, 28, 30, 44))}
		snap := publish(t, index.PublishImmediately, at(0, tracks...)...)
		got := serve(t, origin, snap, ended)
		got.lists(t, "p0/v0", nums(30, 45)...)
		got.lists(t, "p0/a0", nums(30, 44)...)

		finished := serve(t, origin, snap, holeConfig(ModeStaticIngesting))
		finished.lists(t, "p0/v0", nums(8, 28)...)
	})
	t.Run("the cut waits for the track that is behind", func(t *testing.T) {
		one := func(tr track, n uint64) indextest.Seg {
			tr.spans = nos(n, n)
			return at(1000, tr)[0].segs()[0]
		}
		ci := index.NewChannelIndex(index.PublishAVBarrier, index.Retention{})
		for _, s := range []indextest.Seg{
			one(audio("p0", "a0", nil), 1), one(audio("p0", "a0", nil), 3), one(video("p0", "v0", nil), 1), one(video("p0", "v0", nil), 2),
		} {
			ci.Commit(s.Ref, s.State)
		}
		got := serve(t, origin, ci.Snapshot(), ended)
		got.lists(t, "p0/v0", 1, 2)
		got.lists(t, "p0/a0", 1)
	})
}

// A static source still being downloaded lists the run that has grown from its
// start, so a segment that arrives out of order is listed once it joins it.
func TestServedStaticIngestingGrowsAsTheHoleFills(t *testing.T) {
	origin := goldenOrigin("static", goldenPeriod("p0", ` start="PT0S"`))
	ci := index.NewChannelIndex(index.PublishAVBarrier, index.Retention{})
	tracksOf := func(spans []span) []indextest.Seg {
		var segs []indextest.Seg
		for _, tr := range at(1000, goldenTracks("p0", spans)...) {
			segs = append(segs, tr.segs()...)
		}
		return segs
	}

	indextest.Publish(t, ci, tracksOf(nos(1, 2, 5, 5))...)
	got := serve(t, origin, ci.Snapshot(), holeConfig(ModeStaticIngesting))
	got.lists(t, "p0/v0", 1, 2)
	got.lists(t, "p0/a0", 1, 2)

	indextest.Publish(t, ci, tracksOf(nos(3, 4))...)
	got = serve(t, origin, ci.Snapshot(), holeConfig(ModeStaticIngesting))
	got.lists(t, "p0/v0", nums(1, 5)...)
	got.lists(t, "p0/a0", nums(1, 5)...)
}

// What the manifest announces about its length follows the cut.
func TestServedDurationsFollowTheCut(t *testing.T) {
	origin := goldenOrigin("static", goldenPeriod("p0", ` start="PT0S" duration="PT20S"`))
	holed := publish(t, index.PublishAVBarrier, at(1000, goldenTracks("p0", nos(1, 3, 7, 9))...)...)
	whole := publish(t, index.PublishAVBarrier, at(1000, goldenTracks("p0", nos(1, 9))...)...)

	t.Run("vod measures the run", func(t *testing.T) {
		if got := serve(t, origin, holed, holeConfig(ModeVOD)); got.duration != "PT6S" {
			t.Errorf("mediaPresentationDuration = %q, want PT6S:\n%s", got.duration, got.raw)
		}
		if got := serve(t, origin, whole, holeConfig(ModeVOD)); got.duration != "PT18S" {
			t.Errorf("mediaPresentationDuration = %q, want PT18S", got.duration)
		}
	})
	t.Run("a static manifest measures the run where it was cut", func(t *testing.T) {
		// Segments 1 to 3 of 2 s each.
		got := serve(t, origin, holed, holeConfig(ModeStatic))
		if got.duration != "PT6S" || got.periods[0].duration != "PT6S" {
			t.Errorf("mediaPresentationDuration = %q, Period duration = %q, want PT6S for both:\n%s", got.duration, got.periods[0].duration, got.raw)
		}
		got = serve(t, origin, whole, holeConfig(ModeStatic))
		if got.duration != "PT20S" || got.periods[0].duration != "PT20S" {
			t.Errorf("without a hole: mediaPresentationDuration = %q, Period duration = %q, want PT20S for both", got.duration, got.periods[0].duration)
		}
	})
	t.Run("a static source still downloading drops the Period duration", func(t *testing.T) {
		got := serve(t, origin, holed, holeConfig(ModeStaticIngesting))
		if got.periods[0].duration != "" {
			t.Errorf("Period duration = %q, want none:\n%s", got.periods[0].duration, got.raw)
		}
	})
}

// A Representation the origin description does not name is not listed, so
// the length of what is listed does not follow it past the cut.
func TestServedDurationIgnoresARepresentationTheOriginDoesNotName(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`), goldenPeriod("p0.r1", ` start="PT18S"`))
	tracks := append(goldenTracks("p0", nos(1, 9)), goldenTracks("p0.r1", nos(1, 3, 7, 9))...)
	tracks = append(tracks, video("p0.r1", "v9", nos(1, 9))) // 18 s long
	snap := publish(t, index.PublishImmediately, at(1000, tracks...)...)
	got := serve(t, origin, snap, holeConfig(ModeVOD))
	// p0 is 18 s; p0.r1 is cut after segment 3, 6 s.
	if got.duration != "PT24S" {
		t.Errorf("mediaPresentationDuration = %q, want PT24S:\n%s", got.duration, got.raw)
	}
}

// A hole in a Representation whose segments carry no timing cannot say where
// to cut: it is cut to its own run, and the audio and video that are timed are
// left whole, not emptied by a cut at time zero.
func TestServedUntimedHoleDoesNotSetTheCut(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))
	untimed := video("p0", "v0", nos(1, 3, 7, 9))
	untimed.untimed = true
	snap := publish(t, index.PublishImmediately, at(1000, untimed, audio("p0", "a0", nos(1, 9)))...)
	for _, mode := range []Mode{ModeVOD, ModeLive} {
		got := serve(t, origin, snap, holeConfig(mode))
		got.wantPeriods(t, "p0")
		got.lists(t, "p0/a0", nums(1, 9)...)
	}

	// Beside timed audio that has a hole, it is cut to its own run and does
	// not set the cut either.
	snap = publish(t, index.PublishImmediately, at(1000, untimed, audio("p0", "a0", nos(1, 3, 7, 9)))...)
	vod := serve(t, origin, snap, holeConfig(ModeVOD))
	vod.lists(t, "p0/a0", 1, 2, 3)
	live := serve(t, origin, snap, holeConfig(ModeLive))
	live.lists(t, "p0/a0", 7, 8, 9)
}

// Timestamps that rewind inside one period (an HLS discontinuity keeps the
// period) end a run as a hole does, in the period the presentation is cut in,
// so that time rises with the number all through what is listed. What is
// trimmed is the end of the list for the oldest run, the start for the newest.
func TestServedCutTrimsAListToARun(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))
	v := video("p0", "v0", []span{{1, 2, 0}, {4, 6, -100 * 90000}}) // 3 is missing, 4 to 6 rewound by 100 s
	a := audio("p0", "a0", []span{{1, 3, 0}, {4, 6, -100 * 48000}})
	snap := publish(t, index.PublishImmediately, at(1000, v, a)...)

	vod := serve(t, origin, snap, holeConfig(ModeVOD))
	vod.lists(t, "p0/v0", 1, 2)
	vod.lists(t, "p0/a0", 1, 2)

	live := serve(t, origin, snap, holeConfig(ModeLive))
	live.lists(t, "p0/v0", 4, 5, 6)
	live.lists(t, "p0/a0", 4, 5, 6) // a rewind ends a run as a hole does

	// An earlier segment may end after the cut and a later one before it:
	// the newest run keeps only the suffix that all end after.
	v = video("p0", "v0", nos(1, 2, 4, 6))
	a = audio("p0", "a0", []span{{1, 2, 100 * 48000}, {3, 3, -100 * 48000}, {4, 6, 0}})
	live = serve(t, origin, publish(t, index.PublishImmediately, at(1000, v, a)...), holeConfig(ModeLive))
	live.lists(t, "p0/v0", 4, 5, 6)
	live.lists(t, "p0/a0", 4, 5, 6)
}

// A presentation is one run: the VOD keeps the periods before the first hole
// whole, cuts the one with the hole at its end and drops the rest; live drops
// the periods before the newest hole, cuts that one at its start and keeps
// those after it. Live keeps each period's start; the VOD lays the periods it
// keeps one after another, so what it drops does not stretch its length.
func TestServedPeriodsFormOneRun(t *testing.T) {
	origin := goldenOrigin("dynamic",
		goldenPeriod("p0", ` start="PT0S"`),
		goldenPeriod("p0.r1", ` start="PT8S"`),
		goldenPeriod("p0.r2", ` start="PT16S"`))
	whole := nos(1, 4)
	holed := nos(1, 2, 4, 4)
	tracksOf := func(spansOf map[string][]span) []track {
		var out []track
		for _, id := range []string{"p0", "p0.r1", "p0.r2"} {
			out = append(out, goldenTracks(id, spansOf[id])...)
		}
		return at(1000, out...)
	}
	everyRep := func(period string) []string {
		return []string{period + "/v0", period + "/a0", period + "/t0"}
	}
	lists := func(t *testing.T, got servedMPD, period string, want ...uint64) {
		t.Helper()
		for _, rep := range everyRep(period) {
			got.lists(t, rep, want...)
		}
	}

	t.Run("vod", func(t *testing.T) {
		for _, tc := range []struct {
			name     string
			spans    map[string][]span
			periods  []string
			cut      string // the period cut at its end
			duration string
		}{
			{"hole in the first", map[string][]span{"p0": holed, "p0.r1": whole, "p0.r2": whole}, []string{"p0"}, "p0", "PT4S"},
			{"hole in the middle", map[string][]span{"p0": whole, "p0.r1": holed, "p0.r2": whole}, []string{"p0", "p0.r1"}, "p0.r1", "PT12S"},
			{"hole in the last", map[string][]span{"p0": whole, "p0.r1": whole, "p0.r2": holed}, []string{"p0", "p0.r1", "p0.r2"}, "p0.r2", "PT20S"},
			{"holes in two", map[string][]span{"p0": whole, "p0.r1": holed, "p0.r2": holed}, []string{"p0", "p0.r1"}, "p0.r1", "PT12S"},
			{"no hole", map[string][]span{"p0": whole, "p0.r1": whole, "p0.r2": whole}, []string{"p0", "p0.r1", "p0.r2"}, "", "PT24S"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				snap := publish(t, index.PublishAVBarrier, tracksOf(tc.spans)...)
				got := serve(t, origin, snap, holeConfig(ModeVOD))
				got.wantPeriods(t, tc.periods...)
				for _, id := range tc.periods {
					if id == tc.cut {
						lists(t, got, id, 1, 2)
					} else {
						lists(t, got, id, 1, 2, 3, 4)
					}
				}
				if got.duration != tc.duration {
					t.Errorf("mediaPresentationDuration = %q, want %s:\n%s", got.duration, tc.duration, got.raw)
				}
			})
		}
	})

	t.Run("live", func(t *testing.T) {
		for _, tc := range []struct {
			name    string
			spans   map[string][]span
			periods []string
			cut     string // the period cut at its start
		}{
			{"hole in the first", map[string][]span{"p0": holed, "p0.r1": whole, "p0.r2": whole}, []string{"p0", "p0.r1", "p0.r2"}, "p0"},
			{"hole in the middle", map[string][]span{"p0": whole, "p0.r1": holed, "p0.r2": whole}, []string{"p0.r1", "p0.r2"}, "p0.r1"},
			{"hole in the last", map[string][]span{"p0": whole, "p0.r1": whole, "p0.r2": holed}, []string{"p0.r2"}, "p0.r2"},
			{"holes in two", map[string][]span{"p0": holed, "p0.r1": holed, "p0.r2": whole}, []string{"p0.r1", "p0.r2"}, "p0.r1"},
			{"no hole", map[string][]span{"p0": whole, "p0.r1": whole, "p0.r2": whole}, []string{"p0", "p0.r1", "p0.r2"}, ""},
		} {
			t.Run(tc.name, func(t *testing.T) {
				snap := publish(t, index.PublishAVBarrier, tracksOf(tc.spans)...)
				got := serve(t, origin, snap, holeConfig(ModeLive))
				got.wantPeriods(t, tc.periods...)
				starts := map[string]string{"p0": "PT0S", "p0.r1": "PT8S", "p0.r2": "PT16S"}
				for i, id := range tc.periods {
					if got.periods[i].start != starts[id] {
						t.Errorf("Period %s starts at %q, want %s", id, got.periods[i].start, starts[id])
					}
					if id == tc.cut {
						lists(t, got, id, 4)
					} else {
						lists(t, got, id, 1, 2, 3, 4)
					}
				}
			})
		}
	})
}

// A period that starts or ends short of its neighbour's numbers has no hole
// in it, and is not cut.
func TestServedPeriodShortAtItsEdgesIsNotCut(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`), goldenPeriod("p0.r1", ` start="PT8S"`))
	tracks := at(1000, append(goldenTracks("p0", nos(1, 4)), goldenTracks("p0.r1", nos(3, 6))...)...)
	snap := publish(t, index.PublishAVBarrier, tracks...)
	for _, mode := range []Mode{ModeVOD, ModeLive} {
		got := serve(t, origin, snap, holeConfig(mode))
		got.wantPeriods(t, "p0", "p0.r1")
		got.lists(t, "p0/v0", 1, 2, 3, 4)
		got.lists(t, "p0.r1/v0", 3, 4, 5, 6)
	}
}

// An HLS source rendered as DASH is cut like any other.
func TestServedManifestOfAnHLSSourceListsOneRun(t *testing.T) {
	ci := cmafIndex(t, "0", []string{"v0"}, 0)
	for _, no := range []int{0, 1, 2, 5, 6, 7} {
		indextest.Publish(t, ci, indextest.Segs(index.RepRef{PeriodID: "0", ASID: "0", RepID: "v0"}, index.SegmentState{
			SegNo: uint64(no), StartPTS: int64(no) * 4 * cmafTimescale, EndPTS: int64(no+1) * 4 * cmafTimescale,
			Timescale: cmafTimescale, Path: "/data/ch1/v.m4s", InitPath: "/data/ch1/init.mp4",
		})...)
	}
	snap := ci.Snapshot()
	p := DescribeHLSTracks(testVariants()[:1], snap, synthOpts())
	serveParsed(t, p, snap, holeConfig(ModeVOD)).lists(t, "0/v0", 0, 1, 2)
	serveParsed(t, p, snap, holeConfig(ModeLive)).lists(t, "0/v0", 5, 6, 7)
}

// A rewind ends the run of a Representation in the period that is cut, so the
// cut time cannot fall before everything the others list: the Representation
// that sets it keeps its whole run, and the period is never left empty.
func TestServedCutWhenTimestampsRewind(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))
	const v90, a48 = 90000, 48000
	v := video("p0", "v0", []span{{1, 2, 0}, {3, 3, -98 * v90}, {5, 5, -100 * v90}}) // 1000, 1002, 906, -, 908
	a := audio("p0", "a0", []span{{1, 1, 0}, {3, 3, -98 * a48}})                     // 1000, -, 906
	snap := publish(t, index.PublishImmediately, at(1000, v, a)...)
	// The same with video 5 to 10, 12 s of it: more than a live cut waits
	// for the audio (liveCutWait).
	v.spans = []span{{1, 2, 0}, {3, 3, -98 * v90}, {5, 10, -100 * v90}}
	ahead := publish(t, index.PublishImmediately, at(1000, v, a)...)

	for _, m := range []struct {
		name string
		mode Mode
		snap index.Snapshot
		v, a []uint64
	}{
		{"vod", ModeVOD, snap, []uint64{1}, []uint64{1}},
		{"static", ModeStatic, snap, []uint64{1}, []uint64{1}},
		{"static ingesting", ModeStaticIngesting, snap, []uint64{1}, []uint64{1}},
		// The audio's newest run ends where video 5 starts, so the cut there
		// waits for the audio, and the one behind it is made.
		{"live", ModeLive, snap, []uint64{3}, []uint64{3}},
		{"live, the audio stays behind", ModeLive, ahead, nums(5, 10), nil},
	} {
		t.Run(m.name, func(t *testing.T) {
			got := serve(t, origin, m.snap, holeConfig(m.mode))
			got.wantPeriods(t, "p0")
			got.lists(t, "p0/v0", m.v...)
			got.lists(t, "p0/a0", m.a...)
		})
	}
}

// Audio with no hole of its own is cut where its time stops rising, and the
// video is cut there too: both end at the same media time.
func TestServedRewindAloneShortensTheAudio(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))
	v := video("p0", "v0", nos(1, 5, 7, 7))
	a := audio("p0", "a0", []span{{1, 3, 0}, {4, 6, -100 * 48000}}) // 4 to 6 start at 906
	snap := publish(t, index.PublishImmediately, at(1000, v, a)...)

	got := serve(t, origin, snap, holeConfig(ModeVOD))
	got.lists(t, "p0/v0", 1, 2, 3)
	got.lists(t, "p0/a0", 1, 2, 3)
	if end := got.reps["p0/v0"].end; end != 1006*90000 {
		t.Errorf("video ends at %d ticks, want 1006 s", end)
	}
	if end := got.reps["p0/a0"].end; end != 1006*48000 {
		t.Errorf("audio ends at %d ticks, want 1006 s", end)
	}
}

// A period the cut does not end in keeps what it lists, rewinds and all: the
// time cut is made only in the period the presentation is cut in.
func TestServedRewindOutsideTheCutPeriodIsLeftAlone(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`), goldenPeriod("p0.r1", ` start="PT8S"`))
	rewound := func(period string) []track {
		return []track{
			video(period, "v0", []span{{1, 2, 0}, {3, 4, -100 * 90000}}),
			audio(period, "a0", []span{{1, 2, 0}, {3, 4, -100 * 48000}}),
		}
	}
	holed := goldenTracks("p0.r1", nos(1, 2, 4, 4))

	vod := serve(t, origin, publish(t, index.PublishImmediately, at(1000, append(rewound("p0"), holed...)...)...), holeConfig(ModeVOD))
	vod.wantPeriods(t, "p0", "p0.r1")
	vod.lists(t, "p0/v0", 1, 2, 3, 4)
	vod.lists(t, "p0/a0", 1, 2, 3, 4)
	vod.lists(t, "p0.r1/v0", 1, 2)

	holed = goldenTracks("p0", nos(1, 2, 4, 4))
	live := serve(t, origin, publish(t, index.PublishImmediately, at(1000, append(holed, rewound("p0.r1")...)...)...), holeConfig(ModeLive))
	live.wantPeriods(t, "p0", "p0.r1")
	live.lists(t, "p0/v0", 4)
	live.lists(t, "p0.r1/v0", 1, 2, 3, 4)
	live.lists(t, "p0.r1/a0", 1, 2, 3, 4)
}
