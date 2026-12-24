package manifest

import (
	"slices"
	"strings"
	"testing"

	"github.com/a840817a/sluice/internal/index"
	imdp "github.com/a840817a/sluice/internal/mpd"
)

const trickProperty = `<EssentialProperty schemeIdUri="http://dashif.org/guidelines/trickmode" value="1"/>`

// followingOrigin is one Period, p0, as followingPeriod writes it.
func followingOrigin(typ, v1Property string) string {
	return goldenOrigin(typ, followingPeriod("p0", "PT0S", v1Property))
}

// followingPeriod is a Period with a video AdaptationSet of v0 and v1, an
// audio a0, a text t0 and a trick-mode video AdaptationSet of k0. v1Property
// is put inside v1.
func followingPeriod(id, start, v1Property string) string {
	const tmpl = `<SegmentTemplate timescale="90000" duration="180000" startNumber="1" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/$Number$.m4s"/>`
	return `  <Period id="` + id + `" start="` + start + `">
    <AdaptationSet id="1" mimeType="video/mp4" contentType="video">` + tmpl + `
      <Representation id="v0" bandwidth="800000" codecs="avc1.64001f" width="640" height="360"/>
      <Representation id="v1" bandwidth="400000" codecs="avc1.64001f" width="320" height="180">` + v1Property + `</Representation>
    </AdaptationSet>
    <AdaptationSet id="2" mimeType="audio/mp4" contentType="audio">
      <SegmentTemplate timescale="48000" duration="96000" startNumber="1" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/$Number$.m4s"/>
      <Representation id="a0" bandwidth="128000" codecs="mp4a.40.2"/>
    </AdaptationSet>
    <AdaptationSet id="3" mimeType="application/mp4" contentType="text" lang="en">
      <SegmentTemplate timescale="1000" duration="2000" startNumber="1" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/$Number$.m4s"/>
      <Representation id="t0" bandwidth="1000" codecs="wvtt"/>
    </AdaptationSet>
    <AdaptationSet id="4" mimeType="video/mp4" contentType="video">` + trickProperty + tmpl + `
      <Representation id="k0" bandwidth="100000" codecs="avc1.64001f" width="320" height="180"/>
    </AdaptationSet>
  </Period>`
}

// trickTrack is k0 of followingOrigin.
func trickTrack(spans []span) track {
	tr := video("p0", "k0", spans)
	tr.asID = "3"
	return tr
}

// A track made for trick mode is video that no player plays through, so it
// holds nothing up, as text does (ADR-0020): it does not decide where the
// audio and video of a Period start, where a list is cut or what a cut waits
// for, and what is listed of it follows text's rules.
func TestServedTrickModeTrackHoldsNothingUp(t *testing.T) {
	trickSet := followingOrigin("dynamic", "")
	trickRep := followingOrigin("dynamic", trickProperty)
	// Trick-mode segments of 6 s: the one over 10 s ends 2 s after it.
	longTrick := trickTrack(nos(1, 3))
	longTrick.dur = 540000

	live, vod := holeConfig(ModeLive), holeConfig(ModeVOD)

	// listing is what the manifest says of one Representation: the numbers it
	// lists, none that it names it with nothing listed, or left out.
	type listing map[string][]uint64
	leftOut := []uint64{0}

	for _, tc := range []struct {
		name   string
		origin string
		cfg    GeneratorConfig
		tracks []track
		want   listing
	}{
		{"live start: the picture starts later than audio and the trick-mode track", trickSet, live,
			[]track{video("p0", "v0", nos(6, 9)), audio("p0", "a0", nos(1, 9)), longTrick},
			listing{"p0/v0": nums(6, 9), "p0/a0": nums(6, 9), "p0/k0": nums(2, 3)}},
		{"live start: the same with a trick-mode Representation beside the picture's", trickRep, live,
			[]track{video("p0", "v0", nos(6, 9)), video("p0", "v1", nos(1, 9)), audio("p0", "a0", nos(1, 9))},
			listing{"p0/v0": nums(6, 9), "p0/v1": nums(6, 9), "p0/a0": nums(6, 9)}},
		{"live start: the trick-mode track is not the video, 6 s of audio", trickSet, live,
			[]track{audio("p0", "a0", nos(1, 3)), trickTrack(nos(1, 3))},
			listing{"p0/v0": nil, "p0/a0": nil, "p0/k0": nil}},
		{"live start: the trick-mode track is not the video, 12 s of audio", trickSet, live,
			[]track{audio("p0", "a0", nos(1, 6)), trickTrack(nos(1, 6))},
			listing{"p0/v0": nil, "p0/a0": nums(1, 6), "p0/k0": nums(1, 6)}},
		{"live: a hole in the trick-mode track alone", trickSet, live,
			[]track{video("p0", "v0", nos(1, 9)), video("p0", "v1", nos(1, 9)), audio("p0", "a0", nos(1, 9)), trickTrack(nos(1, 3, 7, 9))},
			listing{"p0/v0": nums(1, 9), "p0/v1": nums(1, 9), "p0/a0": nums(1, 9), "p0/k0": nums(7, 9)}},
		{"live: the trick-mode track's own later hole does not move the cut", trickSet, live,
			[]track{video("p0", "v0", nos(1, 3, 7, 9)), audio("p0", "a0", nos(1, 3, 7, 9)), trickTrack(nos(1, 4, 9, 9))},
			listing{"p0/v0": nums(7, 9), "p0/a0": nums(7, 9), "p0/k0": nums(9, 9)}},
		{"live: the cut does not wait for a trick-mode AdaptationSet", trickSet, live,
			[]track{video("p0", "v0", nos(1, 3, 7, 9)), audio("p0", "a0", nos(1, 3, 7, 9)), trickTrack(nos(1, 3))},
			listing{"p0/v0": nums(7, 9), "p0/a0": nums(7, 9), "p0/k0": leftOut}},
		{"live: a trick-mode Representation past the hole does not end the wait for its set", trickRep, live,
			[]track{video("p0", "v0", nos(1, 3)), video("p0", "v1", nos(1, 9)), audio("p0", "a0", nos(1, 3, 7, 9)), trickTrack(nos(1, 9))},
			listing{"p0/v0": nums(1, 3), "p0/v1": nums(1, 6), "p0/a0": nums(1, 3)}},
		{"vod: a hole in the trick-mode track alone", followingOrigin("static", ""), vod,
			[]track{video("p0", "v0", nos(1, 9)), video("p0", "v1", nos(1, 9)), audio("p0", "a0", nos(1, 9)), trickTrack(nos(1, 3, 7, 9))},
			listing{"p0/v0": nums(1, 9), "p0/v1": nums(1, 9), "p0/a0": nums(1, 9), "p0/k0": nums(1, 3)}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			snap := publish(t, index.PublishImmediately, at(t0, tc.tracks...)...)
			got := serve(t, tc.origin, snap, tc.cfg)
			for key, want := range tc.want {
				switch {
				case len(want) == 1 && want[0] == 0:
					got.lists(t, key)
				case len(want) > 0:
					got.lists(t, key, want...)
				default:
					if rep, ok := got.reps[key]; !ok || !rep.empty {
						t.Errorf("%s = %+v, named %v; want it named with nothing listed:\n%s", key, rep, ok, got.raw)
					}
				}
			}
			if tc.cfg.Mode != ModeVOD {
				return
			}
			if got.duration != "PT18S" {
				t.Errorf("mediaPresentationDuration = %q, want PT18S", got.duration)
			}
			p, err := imdp.Parse([]byte(tc.origin))
			if err != nil {
				t.Fatal(err)
			}
			if cut, ok := ServedVODCut(p, snap, tc.cfg); ok {
				t.Errorf("ServedVODCut = %+v, want no cut", cut)
			}
		})
	}
}

// A trick-mode track that starts before the audio and video does not move the
// Period anchor, in the served manifest or in local.mpd.
func TestTrickModeTrackDoesNotMoveThePeriodAnchor(t *testing.T) {
	origin := followingOrigin("static", "")
	snap := publish(t, index.PublishImmediately,
		at(t0, video("p0", "v0", nos(2, 9)), audio("p0", "a0", nos(2, 9)), trickTrack(nos(1, 9)))...)
	want := map[string]uint64{"v0": (t0 + 2) * 90000, "a0": (t0 + 2) * 48000, "k0": (t0 + 2) * 90000}

	served := serve(t, origin, snap, holeConfig(ModeVOD))
	p, err := imdp.Parse([]byte(origin))
	if err != nil {
		t.Fatal(err)
	}
	data, err := GenerateLocalMPD(p, snap, "/data/ch1", LocalDRM{})
	if err != nil {
		t.Fatal(err)
	}
	local := readLocalPeriod(t, data)
	for id, pto := range want {
		if got := served.reps["p0/"+id].pto; got != pto {
			t.Errorf("%s: served presentationTimeOffset = %d, want %d", id, got, pto)
		}
		if got := local.offsets[id]; got != pto {
			t.Errorf("%s: local.mpd presentationTimeOffset = %d, want %d", id, got, pto)
		}
	}
}

// A later Period ends an earlier one's wait, for a live cut or a live start,
// only with audio or video that does not follow: a subtitle or a trick-mode
// segment there says nothing of the track the earlier Period waits for.
func TestFollowingRepresentationOfALaterPeriodDoesNotEndTheWait(t *testing.T) {
	origin := goldenOrigin("dynamic", followingPeriod("p0", "PT0S", ""), followingPeriod("p1", "PT20S", ""))
	inP1 := func(tr track) track {
		tr.periodID = "p1"
		return tr
	}

	// listing is the numbers a Representation lists; none is named with
	// nothing listed, and gone is left out.
	type listing map[string][]uint64
	gone := []uint64{0}

	for _, wait := range []struct {
		name  string
		start bool // the wait of a live start, not of a live cut
		p0    []track
		waits listing // of p0, while it waits
		ended listing // once p1 has ended the wait
	}{
		{"live cut with the video behind",
			false,
			[]track{video("p0", "v0", nos(1, 2)), audio("p0", "a0", nos(1, 1, 3, 3))},
			listing{"p0/v0": nums(1, 2), "p0/a0": nums(1, 1)},
			listing{"p0/v0": gone, "p0/a0": nums(3, 3)}},
		{"live start with no video yet",
			true,
			[]track{audio("p0", "a0", nos(1, 3))},
			listing{"p0/v0": nil, "p0/a0": nil},
			listing{"p0/v0": nil, "p0/a0": nums(1, 3)}},
		{"live start with the video's first segment past the audio",
			true,
			[]track{audio("p0", "a0", nos(1, 7)), video("p0", "v0", nos(8, 8))},
			listing{"p0/v0": nil, "p0/a0": nums(1, 7)},
			listing{"p0/v0": nums(8, 8), "p0/a0": nums(1, 7)}},
	} {
		type later struct {
			name   string
			tracks []track
			ends   bool
		}
		a1, v1 := inP1(audio("p0", "a0", nos(1, 1))), inP1(video("p0", "v0", nos(1, 1)))
		laters := []later{
			{"text", []track{inP1(text("p0", "t0", nos(1, 1)))}, false},
			{"a trick-mode track", []track{inP1(trickTrack(nos(1, 1)))}, false},
			{"audio and video", []track{a1, v1}, true},
		}
		// A live start ends on what the later Period holds, a live cut on
		// what it lists, which is nothing while one of the two is alone.
		if wait.start {
			laters = append(laters, later{"audio", []track{a1}, true}, later{"video", []track{v1}, true})
		}
		for _, later := range laters {
			t.Run(wait.name+", then "+later.name+" in the next Period", func(t *testing.T) {
				tracks := append(slices.Clone(wait.p0), later.tracks...)
				got := serve(t, origin, publish(t, index.PublishImmediately, at(t0, tracks...)...), holeConfig(ModeLive))
				want := wait.waits
				if later.ends {
					want = wait.ended
				}
				for key, nos := range want {
					switch {
					case len(nos) == 1 && nos[0] == 0:
						got.lists(t, key)
					case len(nos) > 0:
						got.lists(t, key, nos...)
					default:
						if rep, ok := got.reps[key]; !ok || !rep.empty {
							t.Errorf("%s = %+v, named %v; want it named with nothing listed:\n%s", key, rep, ok, got.raw)
						}
					}
				}
			})
		}
	}
}

// A Period's length is measured as its start is: over what does not follow,
// and over the Following Representations only where there is nothing else.
// The index publishes a following track up to the last segment that starts
// before the Period ends, so one out of step with the audio and video lists a
// segment that runs past them. It stays listed and lengthens nothing.
func TestFollowingRepresentationDoesNotLengthenThePeriod(t *testing.T) {
	av := func(period string) []track {
		return []track{video(period, "v0", nos(1, 14)), video(period, "v1", nos(1, 14)), audio(period, "a0", nos(1, 14))}
	}
	// late is tr with its segments 1 s after those of the audio and video.
	late := func(tr track) track {
		tr.spans[0].skew = int64(tr.timescale)
		return tr
	}
	lateTrick := func(last uint64) track { return late(trickTrack(nos(1, last))) }
	lateText := func(last uint64) track { return late(text("p0", "t0", nos(1, last))) }

	one := followingOrigin("static", "")
	// The second Period carries the first one's start, as after an origin
	// restart, so it starts where the first ends.
	two := goldenOrigin("static", followingPeriod("p0", "PT0S", ""), followingPeriod("p1", "PT0S", ""))
	// A static source that names its Period's duration.
	named := strings.Replace(one, `start="PT0S">`, `start="PT0S" duration="PT28S">`, 1)

	for _, tc := range []struct {
		name      string
		origin    string
		mode      Mode
		tracks    []track
		duration  string  // mediaPresentationDuration
		periods   string  // the start and duration of each Period
		local     float64 // the duration of local.mpd's first Period
		key       string  // a Representation that lists its straddling segment
		lastTicks int64   // where that segment ends, after t0
	}{
		{"a trick-mode track out of step", one, ModeVOD, append(av("p0"), lateTrick(14)),
			"PT28S", "PT0S+", 28, "p0/k0", 29 * 90000},
		{"a text track out of step", one, ModeVOD, append(av("p0"), lateText(14)),
			"PT28S", "PT0S+", 28, "p0/t0", 29 * 1000},
		{"one that ends before the audio and video", one, ModeVOD, append(av("p0"), lateText(13)),
			"PT28S", "PT0S+", 28, "p0/t0", 27 * 1000},
		{"text alone", one, ModeVOD, []track{lateText(14)},
			"PT28S", "PT0S+", 28, "p0/t0", 29 * 1000},
		{"the first of two Periods", two, ModeVOD, append(append(av("p0"), av("p1")...), lateTrick(14), lateText(14)),
			"PT56S", "PT0S+ PT28S+", 28, "p0/k0", 29 * 90000},
		// The cut at the audio's hole ends at 18 s, and the text segment that
		// starts 1 s before it is listed.
		{"a static source cut at a hole", named, ModeStatic,
			[]track{video("p0", "v0", nos(1, 14)), audio("p0", "a0", nos(1, 9, 11, 14)), lateText(14)},
			"PT18S", "PT0S+PT18S", 0, "p0/t0", 19 * 1000},
	} {
		t.Run(tc.name, func(t *testing.T) {
			snap := publish(t, index.PublishImmediately, at(t0, tc.tracks...)...)
			got := serve(t, tc.origin, snap, holeConfig(tc.mode))
			if got.duration != tc.duration {
				t.Errorf("mediaPresentationDuration = %q, want %q:\n%s", got.duration, tc.duration, got.raw)
			}
			var periods []string
			for _, p := range got.periods {
				periods = append(periods, p.start+"+"+p.duration)
			}
			if s := strings.Join(periods, " "); s != tc.periods {
				t.Errorf("Periods = %q, want %q:\n%s", s, tc.periods, got.raw)
			}
			ticks := int64(90000)
			if tc.key == "p0/t0" {
				ticks = 1000
			}
			if end := got.reps[tc.key].end; end != t0*ticks+tc.lastTicks {
				t.Errorf("%s lists up to %d, want %d:\n%s", tc.key, end, t0*ticks+tc.lastTicks, got.raw)
			}
			if tc.local == 0 {
				return
			}
			p, err := imdp.Parse([]byte(tc.origin))
			if err != nil {
				t.Fatal(err)
			}
			data, err := GenerateLocalMPD(p, snap, "/data/ch1", LocalDRM{})
			if err != nil {
				t.Fatal(err)
			}
			if d := seconds(t, readLocalPeriod(t, data).duration); d != tc.local {
				t.Errorf("local.mpd Period duration = %v s, want %v:\n%s", d, tc.local, data)
			}
		})
	}
}
