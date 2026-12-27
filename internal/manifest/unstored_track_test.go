package manifest

import (
	"encoding/xml"
	"strconv"
	"strings"
	"testing"

	"github.com/a840817a/sluice/internal/index"
)

// unstoredOrigin is an origin with a video, an audio and a text AdaptationSet,
// whose SegmentTemplates are template, written once for each.
func unstoredOrigin(template func(timescale, dur int) string) string {
	return goldenOrigin("dynamic", `  <Period id="p0" start="PT0S">
    <AdaptationSet id="1" mimeType="video/mp4" contentType="video">
      `+template(90000, 180000)+`
      <Representation id="v0" bandwidth="800000" codecs="avc1.64001f" width="640" height="360"/>
    </AdaptationSet>
    <AdaptationSet id="2" mimeType="audio/mp4" contentType="audio">
      `+template(48000, 96000)+`
      <Representation id="a0" bandwidth="128000" codecs="mp4a.40.2"/>
    </AdaptationSet>
    <AdaptationSet id="3" mimeType="application/mp4" contentType="text" lang="en">
      `+template(1000, 2000)+`
      <Representation id="t0" bandwidth="1000" codecs="wvtt"/>
    </AdaptationSet>
  </Period>`)
}

// A manifest names a Representation that has no stored segment yet, in a
// period that is not cut. A dynamic manifest, which a player fetches again,
// gives it a SegmentTimeline with no entry: nothing to play yet, in the form
// the Representation keeps once it is stored. A player then waits for it
// beside the tracks that are stored, and lists its segments when they come.
//
// The origin's own template does not serve there. From an origin that uses a
// SegmentTimeline it keeps neither a duration nor a timeline, and Shaka 5.3.7
// refuses the whole manifest (error 4002). From an origin that gives a
// duration it loads, but the Representation turns into a SegmentTimeline once
// it is stored, and the same Shaka then fails every refresh, for all tracks.
//
// A static manifest is not fetched again, so a Representation with nothing
// stored never gets a segment there. It is left out, and its AdaptationSet
// with it when that leaves none: named from the origin's template it made
// the same Shaka refuse a whole VOD, or ask for an init segment the gateway
// does not have.
func TestServedTrackWithNothingStored(t *testing.T) {
	type template struct {
		Duration    *uint64 `xml:"duration,attr"`
		StartNumber *uint64 `xml:"startNumber,attr"`
		Timescale   *uint64 `xml:"timescale,attr"`
		PTO         *uint64 `xml:"presentationTimeOffset,attr"`
		Media       string  `xml:"media,attr"`
		Init        string  `xml:"initialization,attr"`
		Timeline    *struct {
			S []struct{} `xml:"S"`
		} `xml:"SegmentTimeline"`
	}
	byDuration := unstoredOrigin(func(timescale, dur int) string {
		return `<SegmentTemplate timescale="` + strconv.Itoa(timescale) + `" duration="` + strconv.Itoa(dur) + `" startNumber="5" presentationTimeOffset="` + strconv.Itoa(4*dur) + `" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/$Number$.m4s"/>`
	})
	byTimeline := unstoredOrigin(func(timescale, dur int) string {
		return `<SegmentTemplate timescale="` + strconv.Itoa(timescale) + `" startNumber="5" presentationTimeOffset="` + strconv.Itoa(4*dur) + `" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/$Number$.m4s">
        <SegmentTimeline><S t="` + strconv.Itoa(4*dur) + `" d="` + strconv.Itoa(dur) + `" r="2"/></SegmentTimeline>
      </SegmentTemplate>`
	})

	// templates is the SegmentTemplate of every Representation in raw.
	templates := func(t *testing.T, raw string) map[string]*template {
		t.Helper()
		var doc struct {
			Sets []struct {
				Reps []struct {
					ID       string    `xml:"id,attr"`
					Template *template `xml:"SegmentTemplate"`
				} `xml:"Representation"`
			} `xml:"Period>AdaptationSet"`
		}
		if err := xml.Unmarshal([]byte(raw), &doc); err != nil {
			t.Fatalf("decode: %v", err)
		}
		named := map[string]*template{}
		for _, set := range doc.Sets {
			for _, rep := range set.Reps {
				named[rep.ID] = rep.Template
			}
		}
		return named
	}

	for _, tc := range []struct {
		name   string
		origin string
		mode   Mode
		// Whether the manifest names a Representation with nothing stored
		// (with an empty SegmentTimeline) or leaves it out.
		named bool
	}{
		{"live, the origin gives a duration", byDuration, ModeLive, true},
		{"live, the origin gives a SegmentTimeline", byTimeline, ModeLive, true},
		{"a static source still downloading, by duration", byDuration, ModeStaticIngesting, true},
		{"a static source still downloading, by SegmentTimeline", byTimeline, ModeStaticIngesting, true},
		{"VOD, the origin gives a duration", byDuration, ModeVOD, false},
		{"VOD, the origin gives a SegmentTimeline", byTimeline, ModeVOD, false},
		{"static, the origin gives a duration", byDuration, ModeStatic, false},
		{"static, the origin gives a SegmentTimeline", byTimeline, ModeStatic, false},
	} {
		// One of the audio and the video is stored, for longer than a
		// manifest that lists as live waits for the other (startTogether);
		// the other and the subtitles are not.
		for _, stored := range []track{audio("p0", "a0", nos(5, 10)), video("p0", "v0", nos(5, 10))} {
			unstored := map[string]uint64{"v0": 90000, "a0": 48000, "t0": 1000}
			delete(unstored, stored.repID)
			t.Run(tc.name+", "+stored.repID+" stored", func(t *testing.T) {
				snap := publish(t, index.PublishImmediately, at(8, stored)...)
				got := serve(t, tc.origin, snap, holeConfig(tc.mode))
				got.lists(t, "p0/"+stored.repID, nums(5, 10)...)

				named := templates(t, got.raw)
				if !tc.named {
					for id := range unstored {
						if _, ok := named[id]; ok {
							t.Errorf("the manifest names %s, which has nothing stored:\n%s", id, got.raw)
						}
					}
					if n := strings.Count(got.raw, "<AdaptationSet"); n != 1 {
						t.Errorf("%d AdaptationSets, want only the one with a stored Representation:\n%s", n, got.raw)
					}
					return
				}
				for id, timescale := range unstored {
					tmpl := named[id]
					if tmpl == nil {
						t.Fatalf("the manifest does not name %s with a SegmentTemplate:\n%s", id, got.raw)
					}
					if !strings.Contains(tmpl.Media, "/segments/p0/"+id+"/") || !strings.Contains(tmpl.Init, "/init/p0/"+id) ||
						tmpl.Timescale == nil || *tmpl.Timescale != timescale {
						t.Errorf("%s: template %+v, want the gateway's paths and timescale %d:\n%s", id, tmpl, timescale, got.raw)
					}
					if tmpl.Timeline == nil || len(tmpl.Timeline.S) != 0 {
						t.Errorf("%s: want a SegmentTimeline with no entry:\n%s", id, got.raw)
					}
					if tmpl.Duration != nil || tmpl.PTO != nil {
						t.Errorf("%s: template has duration %d and offset %d, want neither:\n%s", id, deref(tmpl.Duration), deref(tmpl.PTO), got.raw)
					}
					if tmpl.StartNumber == nil || *tmpl.StartNumber != 5 {
						t.Errorf("%s: startNumber %v, want the origin's 5:\n%s", id, tmpl.StartNumber, got.raw)
					}
				}
			})
		}
	}

	// Segments stored without their timing cannot be put in a
	// SegmentTimeline. Their Representation is stored, so every mode names
	// it, from the origin's template: a player can number them by its
	// duration.
	for _, mode := range []Mode{ModeLive, ModeVOD} {
		t.Run("stored without timing, "+map[Mode]string{ModeLive: "live", ModeVOD: "VOD"}[mode], func(t *testing.T) {
			untimed := video("p0", "v0", nos(5, 7))
			untimed.untimed = true
			snap := publish(t, index.PublishImmediately, at(8, untimed, audio("p0", "a0", nos(5, 7)))...)
			got := serve(t, byDuration, snap, holeConfig(mode))
			if tmpl := templates(t, got.raw)["v0"]; tmpl == nil || tmpl.Timeline != nil || deref(tmpl.Duration) != 180000 {
				t.Errorf("v0: template %+v, want the origin's duration and no SegmentTimeline:\n%s", tmpl, got.raw)
			}
		})
	}
}

func deref(p *uint64) uint64 {
	if p == nil {
		return 0
	}
	return *p
}

// A Period in which nothing is stored is not in a static manifest: every
// Representation of it is left out, and a Period without an AdaptationSet is
// not written. A dynamic manifest names it, with its Representations waiting.
func TestStaticManifestLeavesOutAPeriodWithNothingStored(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`), goldenPeriod("p1", ` start="PT40S"`))
	snap := publish(t, index.PublishImmediately, at(1000, goldenTracks("p0", nos(1, 9))...)...)
	for _, tc := range []struct {
		name  string
		mode  Mode
		named bool
	}{
		{"VOD", ModeVOD, false},
		{"static", ModeStatic, false},
		{"a static source still downloading", ModeStaticIngesting, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := serve(t, origin, snap, holeConfig(tc.mode))
			got.lists(t, "p0/v0", 1, 2, 3, 4, 5, 6, 7, 8, 9)
			if named := strings.Contains(got.raw, `id="p1"`); named != tc.named {
				t.Errorf("the manifest names Period p1: %v, want %v:\n%s", named, tc.named, got.raw)
			}
			if n := strings.Count(got.raw, "<Period"); (n == 2) != tc.named {
				t.Errorf("%d Periods:\n%s", n, got.raw)
			}
		})
	}
}

// A dynamic manifest leaves out a Representation with nothing stored when
// another Representation of its AdaptationSet lists a segment. Named with an
// empty SegmentTimeline it is a variant a player can pick: Shaka 5.3.7 chose
// a second video Representation its origin never served, showed no picture
// and raised no error, on the gateway's player page too. The player has the
// AdaptationSet without it, and a Representation that is stored later is
// listed from then on.
//
// While nothing of the AdaptationSet is stored, every Representation of it
// is named with nothing listed: left out whole, the set is not taken up by a
// player that has already loaded the manifest.
func TestDynamicManifestLeavesOutAnUnstoredSibling(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))
	names := func(raw, repID string) bool {
		return strings.Contains(raw, `<Representation id="`+repID+`"`)
	}
	for _, mode := range []Mode{ModeLive, ModeStaticIngesting} {
		name := map[Mode]string{ModeLive: "live", ModeStaticIngesting: "a static source still downloading"}[mode]
		t.Run(name+", the sibling is stored", func(t *testing.T) {
			snap := publish(t, index.PublishImmediately, at(8, video("p0", "v0", nos(1, 3)), audio("p0", "a0", nos(1, 3)))...)
			got := serve(t, origin, snap, holeConfig(mode))
			got.lists(t, "p0/v0", 1, 2, 3)
			got.lists(t, "p0/a0", 1, 2, 3)
			if names(got.raw, "v1") {
				t.Errorf("the manifest names v1, which has nothing stored beside v0:\n%s", got.raw)
			}
			// The text set has nothing stored at all, so it is still named.
			if !names(got.raw, "t0") {
				t.Errorf("the manifest does not name t0, the only Representation of its set:\n%s", got.raw)
			}
		})
		t.Run(name+", nothing of the set is stored", func(t *testing.T) {
			// More than a manifest that lists as live waits for the video.
			snap := publish(t, index.PublishImmediately, at(8, audio("p0", "a0", nos(1, 6)))...)
			got := serve(t, origin, snap, holeConfig(mode))
			got.lists(t, "p0/a0", nums(1, 6)...)
			for _, id := range []string{"v0", "v1"} {
				if !names(got.raw, id) {
					t.Errorf("the manifest does not name %s, though nothing of its set is stored:\n%s", id, got.raw)
				}
			}
			if n := strings.Count(got.raw, "<SegmentTimeline/>"); n != 3 {
				t.Errorf("%d empty SegmentTimelines, want one each for v0, v1 and t0:\n%s", n, got.raw)
			}
		})
		t.Run(name+", both are stored", func(t *testing.T) {
			snap := publish(t, index.PublishImmediately,
				at(8, video("p0", "v0", nos(1, 3)), video("p0", "v1", nos(1, 3)), audio("p0", "a0", nos(1, 3)))...)
			got := serve(t, origin, snap, holeConfig(mode))
			got.lists(t, "p0/v0", 1, 2, 3)
			got.lists(t, "p0/v1", 1, 2, 3)
		})
	}
}
