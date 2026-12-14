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
// A static manifest is not fetched again and still names it from the
// origin's template.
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
		// What the template of a Representation with nothing stored says:
		// an empty SegmentTimeline, or the origin's duration (0 for none).
		empty    bool
		duration uint64
	}{
		{"live, the origin gives a duration", byDuration, ModeLive, true, 0},
		{"live, the origin gives a SegmentTimeline", byTimeline, ModeLive, true, 0},
		{"a static source still downloading, by duration", byDuration, ModeStaticIngesting, true, 0},
		{"a static source still downloading, by SegmentTimeline", byTimeline, ModeStaticIngesting, true, 0},
		{"VOD, the origin gives a duration", byDuration, ModeVOD, false, 1},
		{"VOD, the origin gives a SegmentTimeline", byTimeline, ModeVOD, false, 0},
		{"static, the origin gives a duration", byDuration, ModeStatic, false, 1},
		{"static, the origin gives a SegmentTimeline", byTimeline, ModeStatic, false, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// The audio is stored; the video and the subtitles are not.
			snap := publish(t, index.PublishAVBarrier, at(8, audio("p0", "a0", nos(5, 7)))...)
			got := serve(t, tc.origin, snap, holeConfig(tc.mode))
			got.lists(t, "p0/a0", 5, 6, 7)

			named := templates(t, got.raw)
			for id, timescale := range map[string]uint64{"v0": 90000, "t0": 1000} {
				tmpl := named[id]
				if tmpl == nil {
					t.Fatalf("the manifest does not name %s with a SegmentTemplate:\n%s", id, got.raw)
				}
				if !strings.Contains(tmpl.Media, "/segments/p0/"+id+"/") || !strings.Contains(tmpl.Init, "/init/p0/"+id) ||
					tmpl.Timescale == nil || *tmpl.Timescale != timescale {
					t.Errorf("%s: template %+v, want the gateway's paths and timescale %d:\n%s", id, tmpl, timescale, got.raw)
				}
				if !tc.empty {
					// The origin's template: its duration and start number
					// when it has a duration, its offset either way.
					wantDuration := tc.duration * timescale * 2
					if tmpl.Timeline != nil || deref(tmpl.Duration) != wantDuration ||
						(wantDuration > 0) != (tmpl.StartNumber != nil) || deref(tmpl.PTO) != 8*timescale {
						t.Errorf("%s: template has timeline %v, duration %d, startNumber %v, offset %d; want none, %d, the origin's, %d:\n%s",
							id, tmpl.Timeline != nil, deref(tmpl.Duration), tmpl.StartNumber != nil, deref(tmpl.PTO), wantDuration, 8*timescale, got.raw)
					}
					continue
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

	// Segments stored without their timing cannot be put in a
	// SegmentTimeline. Their Representation keeps the origin's template in
	// every mode: a player can number them by its duration.
	t.Run("live, stored without timing", func(t *testing.T) {
		untimed := video("p0", "v0", nos(5, 7))
		untimed.untimed = true
		snap := publish(t, index.PublishImmediately, at(8, untimed, audio("p0", "a0", nos(5, 7)))...)
		got := serve(t, byDuration, snap, holeConfig(ModeLive))
		if tmpl := templates(t, got.raw)["v0"]; tmpl == nil || tmpl.Timeline != nil || deref(tmpl.Duration) != 180000 {
			t.Errorf("v0: template %+v, want the origin's duration and no SegmentTimeline:\n%s", tmpl, got.raw)
		}
	})
}

func deref(p *uint64) uint64 {
	if p == nil {
		return 0
	}
	return *p
}
