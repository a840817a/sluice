package manifest

import (
	"encoding/xml"
	"strconv"
	"testing"

	"github.com/a840817a/sluice/internal/index"
)

// unstoredOrigin is a live origin with one video and one audio AdaptationSet,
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
  </Period>`)
}

// A live manifest names a Representation that has no stored segment yet, in a
// period that is not cut, from the origin's SegmentTemplate. What a player
// can do with it depends on how the origin addresses segments. With a
// duration the template keeps it and the start number, and a player asks for
// segments by number until they are stored. With a SegmentTimeline there is
// nothing to keep: the template carries no duration and no timeline, so it
// names no segment at all. Shaka 5.3.7 refuses the whole manifest then
// (error 4002), also for the track that is stored. The duration form loads,
// but once the track is stored the manifest lists it with a SegmentTimeline,
// and the same Shaka then fails every refresh of the manifest, for all
// tracks (a TypeError where it merges a timeline into the index it built
// from the duration).
func TestServedLiveTrackWithNothingStored(t *testing.T) {
	type template struct {
		Duration    *uint64   `xml:"duration,attr"`
		StartNumber *uint64   `xml:"startNumber,attr"`
		Timescale   *uint64   `xml:"timescale,attr"`
		Media       string    `xml:"media,attr"`
		Timeline    *struct{} `xml:"SegmentTimeline"`
	}
	videoDuration := uint64(180000)
	for _, tc := range []struct {
		name     string
		origin   string
		duration *uint64 // what the video's template says, nil for none
	}{
		{"the origin gives a duration", unstoredOrigin(func(timescale, dur int) string {
			return `<SegmentTemplate timescale="` + strconv.Itoa(timescale) + `" duration="` + strconv.Itoa(dur) + `" startNumber="1" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/$Number$.m4s"/>`
		}), &videoDuration},
		{"the origin gives a SegmentTimeline", unstoredOrigin(func(timescale, dur int) string {
			return `<SegmentTemplate timescale="` + strconv.Itoa(timescale) + `" startNumber="1" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/$Number$.m4s">
        <SegmentTimeline><S t="0" d="` + strconv.Itoa(dur) + `" r="2"/></SegmentTimeline>
      </SegmentTemplate>`
		}), nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			snap := publish(t, index.PublishAVBarrier, at(1000, audio("p0", "a0", nos(1, 3)))...)
			got := serve(t, tc.origin, snap, holeConfig(ModeLive))
			got.lists(t, "p0/a0", 1, 2, 3)

			var doc struct {
				Sets []struct {
					ContentType string `xml:"contentType,attr"`
					Reps        []struct {
						ID       string    `xml:"id,attr"`
						Template *template `xml:"SegmentTemplate"`
					} `xml:"Representation"`
				} `xml:"Period>AdaptationSet"`
			}
			if err := xml.Unmarshal([]byte(got.raw), &doc); err != nil {
				t.Fatalf("decode: %v", err)
			}
			var video *template
			for _, set := range doc.Sets {
				if set.ContentType == "video" && len(set.Reps) == 1 && set.Reps[0].ID == "v0" {
					video = set.Reps[0].Template
				}
			}
			if video == nil {
				t.Fatalf("the manifest does not name v0 with a SegmentTemplate:\n%s", got.raw)
			}
			if video.Timeline != nil {
				t.Errorf("v0 has a SegmentTimeline, with nothing stored:\n%s", got.raw)
			}
			if video.Media == "" || video.Timescale == nil || *video.Timescale != 90000 {
				t.Errorf("v0's template = %+v, want the gateway's media path and timescale 90000:\n%s", video, got.raw)
			}
			switch {
			case tc.duration == nil:
				// Neither a duration nor a timeline: the template names no segment.
				if video.Duration != nil || video.StartNumber != nil {
					t.Errorf("v0's template has duration %v and startNumber %v, want neither:\n%s",
						deref(video.Duration), deref(video.StartNumber), got.raw)
				}
			case video.Duration == nil || *video.Duration != *tc.duration || video.StartNumber == nil || *video.StartNumber != 1:
				t.Errorf("v0's template has duration %v and startNumber %v, want %d and 1:\n%s",
					deref(video.Duration), deref(video.StartNumber), *tc.duration, got.raw)
			}
		})
	}
}

func deref(p *uint64) any {
	if p == nil {
		return nil
	}
	return *p
}
