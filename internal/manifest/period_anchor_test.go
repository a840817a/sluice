package manifest

import (
	"math"
	"strconv"
	"strings"
	"testing"

	"github.com/a840817a/sluice/internal/index"
	imdp "github.com/a840817a/sluice/internal/mpd"
)

// seconds reads a duration that has seconds only, as PT16S and PT16.000000S.
func seconds(t *testing.T, d string) float64 {
	t.Helper()
	sec, err := strconv.ParseFloat(strings.TrimSuffix(strings.TrimPrefix(d, "PT"), "S"), 64)
	if err != nil {
		t.Fatalf("duration %q: %v", d, err)
	}
	return sec
}

// The Representations of a Period share one Period anchor, and the manifest a
// VOD serves and its local.mpd take it, and how long the Period lasts from it,
// from the same place: they describe one asset. Each once had its own copy of
// the rule: early text moved only local.mpd, and a VOD's length was counted
// from before its anchor where the origin's offsets hold the anchor back.
func TestVODAndLocalMPDShareThePeriodAnchor(t *testing.T) {
	plain := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))
	for _, tc := range []struct {
		name   string
		origin string
		tracks []track
		want   map[string]uint64 // presentationTimeOffset, in ticks
		length float64
	}{
		{"all start together", plain, at(t0, goldenTracks("p0", nos(1, 9))...),
			map[string]uint64{"v0": t0 * 90000, "a0": t0 * 48000, "t0": t0 * 1000}, 18},
		{"text starts one segment earlier", plain,
			at(t0, video("p0", "v0", nos(2, 9)), audio("p0", "a0", nos(2, 9)), text("p0", "t0", nos(1, 9))),
			map[string]uint64{"v0": (t0 + 2) * 90000, "a0": (t0 + 2) * 48000, "t0": (t0 + 2) * 1000}, 16},
		{"text starts earlier and ends later", plain,
			at(t0, video("p0", "v0", nos(3, 9)), audio("p0", "a0", nos(3, 9)), text("p0", "t0", nos(1, 12))),
			map[string]uint64{"v0": (t0 + 4) * 90000, "a0": (t0 + 4) * 48000, "t0": (t0 + 4) * 1000}, 14},
		{"text alone", plain, at(t0, text("p0", "t0", nos(3, 9))),
			map[string]uint64{"t0": (t0 + 4) * 1000}, 14},
		{"audio starts later than the video", plain,
			at(t0, video("p0", "v0", nos(1, 9)), audio("p0", "a0", nos(2, 9))),
			map[string]uint64{"v0": t0 * 90000, "a0": t0 * 48000}, 18},
		// v1's offset of 0.1 s puts its media 0.1 s before v0's.
		{"the origin's offsets differ, far into the stream", plain,
			at(t0, video("p0", "v0", nos(1, 9)), video("p0", "v1", nos(1, 9))),
			map[string]uint64{"v0": t0*90000 - 9000, "v1": t0 * 90000}, 18.1},
		// v0 has no media 0.1 s before its first: the Period starts with it,
		// and what v1 holds before that is not presented.
		{"the origin's offsets differ, at media time 0", plain,
			[]track{video("p0", "v0", nos(1, 9)), video("p0", "v1", nos(1, 9))},
			map[string]uint64{"v0": 0, "v1": 9000}, 18},
		{"both offsets hold the anchor back", offsetsOrigin(` presentationTimeOffset="9000"`, ` presentationTimeOffset="96000"`),
			at(1, video("p0", "v0", nos(1, 9)), audio("p0", "a0", nos(1, 9))),
			map[string]uint64{"v0": 0, "a0": 91200}, 19},
	} {
		t.Run(tc.name, func(t *testing.T) {
			snap := publish(t, index.PublishImmediately, tc.tracks...)
			served := serve(t, tc.origin, snap, holeConfig(ModeVOD))
			p, err := imdp.Parse([]byte(tc.origin))
			if err != nil {
				t.Fatal(err)
			}
			data, err := GenerateLocalMPD(p, snap, "/data/ch1", LocalDRM{})
			if err != nil {
				t.Fatal(err)
			}
			local := readLocalPeriod(t, data)

			for id, want := range tc.want {
				if got := served.reps["p0/"+id].pto; got != want {
					t.Errorf("%s: served presentationTimeOffset = %d, want %d", id, got, want)
				}
				if got := local.offsets[id]; got != want {
					t.Errorf("%s: local.mpd presentationTimeOffset = %d, want %d", id, got, want)
				}
			}
			if got := seconds(t, served.duration); got != tc.length {
				t.Errorf("served mediaPresentationDuration = %v s, want %v", got, tc.length)
			}
			if got := seconds(t, local.duration); got != tc.length {
				t.Errorf("local.mpd Period duration = %v s, want %v", got, tc.length)
			}
		})
	}
}

// GenerateLocalMPD takes a presentationTimeOffset from ptsAt and a Period's
// length from lengthOf. It once worked both out again in seconds: the two
// cases below then gave an offset two ticks before the first segment's start,
// and a Period about ten microseconds longer than the served VOD manifest's
// mediaPresentationDuration.
func TestLocalMPDCountsInTicksAsTheServedManifestDoes(t *testing.T) {
	fine := track{periodID: "p0", asID: "0", repID: "v0", mediaType: index.MediaVideo,
		timescale: 10000000, dur: 20000000, base: 37197203756961458, spans: nos(1, 3)}
	fineOrigin := `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT6S">
  <Period id="p0">
    <AdaptationSet mimeType="video/mp4" contentType="video">
      <Representation id="v0" bandwidth="800000" codecs="avc1.64001f">
        <SegmentTemplate timescale="10000000" duration="20000000" startNumber="1" initialization="v0/init.mp4" media="v0/$Number$.m4s"/>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`
	// The video starts one of its ticks in, which is no whole tick of the
	// audio; the audio starts a second in and ends the Period.
	early, late := video("p0", "v0", nos(1, 3)), audio("p0", "a0", nos(1, 3))
	early.base, late.base = 1, 48000

	for _, tc := range []struct {
		name    string
		origin  string
		tracks  []track
		offsets map[string]uint64
	}{
		{"a first segment far into a stream of ten million ticks a second", fineOrigin, []track{fine},
			map[string]uint64{"v0": 37197203756961458}},
		{"a Period that starts between two ticks of the track that ends it", offsetsOrigin("", ""), []track{early, late},
			map[string]uint64{"v0": 1, "a0": 1}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			snap := publish(t, index.PublishImmediately, tc.tracks...)
			served := serve(t, tc.origin, snap, holeConfig(ModeVOD))
			p, err := imdp.Parse([]byte(tc.origin))
			if err != nil {
				t.Fatal(err)
			}
			data, err := GenerateLocalMPD(p, snap, "/data/ch1", LocalDRM{})
			if err != nil {
				t.Fatal(err)
			}
			local := readLocalPeriod(t, data)
			for id, want := range tc.offsets {
				if got := served.reps["p0/"+id].pto; got != want {
					t.Errorf("%s: served presentationTimeOffset = %d, want %d", id, got, want)
				}
				if got := local.offsets[id]; got != want {
					t.Errorf("%s: local.mpd presentationTimeOffset = %d, want %d", id, got, want)
				}
			}
			// local.mpd writes a Period's duration to a millionth of a second.
			if got, want := seconds(t, local.duration), seconds(t, served.duration); math.Abs(got-want) > 1e-6 {
				t.Errorf("local.mpd Period duration = %v s, the served manifest lasts %v s", got, want)
			}
		})
	}
}

// Media time that goes back inside a Period (an HLS discontinuity keeps the
// Period) is the one case in which the two differ. The served manifest keeps
// its anchor at the first segment it lists, which a live window must not move;
// the VOD's length and local.mpd count from the earliest.
func TestPeriodAnchorWhenTimeGoesBack(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))
	spans := func(ts int64) []span { return []span{{1, 3, 0}, {4, 6, -100 * ts}} }
	snap := publish(t, index.PublishImmediately,
		at(t0, video("p0", "v0", spans(90000)), audio("p0", "a0", spans(48000)))...)

	served := serve(t, origin, snap, holeConfig(ModeVOD))
	if got := served.reps["p0/v0"].pto; got != t0*90000 {
		t.Errorf("served presentationTimeOffset = %d, want the first segment's start, %d", got, t0*90000)
	}
	if served.duration != "PT100S" {
		t.Errorf("served mediaPresentationDuration = %q, want PT100S, from the earliest", served.duration)
	}
	p, err := imdp.Parse([]byte(origin))
	if err != nil {
		t.Fatal(err)
	}
	data, err := GenerateLocalMPD(p, snap, "/data/ch1", LocalDRM{})
	if err != nil {
		t.Fatal(err)
	}
	// Segment 4 starts 6 s after t0 less 100 s.
	local := readLocalPeriod(t, data)
	if got := local.offsets["v0"]; got != (t0-94)*90000 {
		t.Errorf("local.mpd presentationTimeOffset = %d, want the earliest start, %d", got, (t0-94)*90000)
	}
	if got := seconds(t, local.duration); got != 100 {
		t.Errorf("local.mpd Period duration = %v s, want 100", got)
	}
}

// A Representation that says nothing of time beside one that does leaves the
// VOD's length to the other.
func TestVODLengthIgnoresARepresentationWithNoTiming(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))
	untimed := audio("p0", "a0", nos(1, 9))
	untimed.timescale, untimed.dur = 0, 0
	snap := publish(t, index.PublishImmediately, at(t0, video("p0", "v0", nos(1, 9)), untimed)...)
	if got := serve(t, origin, snap, holeConfig(ModeVOD)); got.duration != "PT18S" {
		t.Errorf("mediaPresentationDuration = %q, want PT18S:\n%s", got.duration, got.raw)
	}
}

// Text the origin's description no longer names still counts as text: it can
// end the VOD, and what it has before the audio and video does not lengthen it.
func TestVODLengthWithTextTheOriginNoLongerNames(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))
	snap := publish(t, index.PublishImmediately, at(t0,
		video("p0", "v0", nos(3, 9)), audio("p0", "a0", nos(3, 9)), text("p0", "gone", nos(1, 9)))...)
	if got := serve(t, origin, snap, holeConfig(ModeVOD)); got.duration != "PT14S" {
		t.Errorf("mediaPresentationDuration = %q, want PT14S:\n%s", got.duration, got.raw)
	}
}

// A manifest a hole cuts short counts its length from the anchor as well, and
// so does the end the VOD's warning names (ServedVODCut).
func TestCutLengthCountsFromThePeriodAnchor(t *testing.T) {
	// v1's offset of 0.1 s would put the anchor before v0's media time 0.
	origin := goldenOrigin("static", goldenPeriod("p0", ` start="PT0S" duration="PT40S"`))
	snap := publish(t, index.PublishImmediately,
		video("p0", "v0", nos(1, 3, 7, 9)), video("p0", "v1", nos(1, 3, 7, 9)))
	for _, mode := range []Mode{ModeStatic, ModeVOD} {
		if got := serve(t, origin, snap, holeConfig(mode)); got.duration != "PT6S" {
			t.Errorf("mode %v: mediaPresentationDuration = %q, want PT6S:\n%s", mode, got.duration, got.raw)
		}
	}
	p, err := imdp.Parse([]byte(origin))
	if err != nil {
		t.Fatal(err)
	}
	if cut, ok := ServedVODCut(p, snap, holeConfig(ModeVOD)); !ok || cut.End.Seconds() != 6 {
		t.Errorf("ServedVODCut = %+v, %v, want an end at 6 s", cut, ok)
	}
}
