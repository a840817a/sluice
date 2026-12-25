package manifest

import (
	"encoding/xml"
	"slices"
	"testing"

	"github.com/a840817a/sluice/internal/index"
	imdp "github.com/a840817a/sluice/internal/mpd"
)

// localPeriodRead is the first Period of a local.mpd: how long it says it
// lasts and the presentationTimeOffset of each Representation, by id.
type localPeriodRead struct {
	duration string
	offsets  map[string]uint64
}

func readLocalPeriod(t *testing.T, data []byte) localPeriodRead {
	t.Helper()
	var doc struct {
		Periods []struct {
			Duration string `xml:"duration,attr"`
			Sets     []struct {
				Reps []struct {
					ID   string `xml:"id,attr"`
					List struct {
						PTO uint64 `xml:"presentationTimeOffset,attr"`
					} `xml:"SegmentList"`
				} `xml:"Representation"`
			} `xml:"AdaptationSet"`
		} `xml:"Period"`
	}
	if err := xml.Unmarshal(data, &doc); err != nil || len(doc.Periods) == 0 {
		t.Fatalf("local.mpd: %v\n%s", err, data)
	}
	out := localPeriodRead{duration: doc.Periods[0].Duration, offsets: map[string]uint64{}}
	for _, set := range doc.Periods[0].Sets {
		for _, rep := range set.Reps {
			out.offsets[rep.ID] = rep.List.PTO
		}
	}
	return out
}

// offsetsOrigin is one Period with a video and an audio Representation whose
// SegmentTemplates carry the given attributes.
func offsetsOrigin(videoAttrs, audioAttrs string) string {
	return `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT18S">
  <Period id="p0">
    <AdaptationSet mimeType="video/mp4" contentType="video">
      <Representation id="v0" bandwidth="800000" codecs="avc1.64001f">
        <SegmentTemplate timescale="90000" duration="180000" startNumber="1"` + videoAttrs + ` initialization="v0/init.mp4" media="v0/$Number$.m4s"/>
      </Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" contentType="audio">
      <Representation id="a0" bandwidth="96000" codecs="mp4a.40.2">
        <SegmentTemplate timescale="48000" duration="96000" startNumber="1"` + audioAttrs + ` initialization="a0/init.mp4" media="a0/$Number$.m4s"/>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`
}

// GenerateLocalMPD rebases the Representations of a Period together and keeps
// the difference between the offsets the origin declares: the origin's
// offsets say which media times of two tracks belong together. The Period
// starts where the earliest media lies, but no earlier than every offset
// staying at or above zero allows, as the served manifest's anchor does
// (period_anchor.go): a stream that starts at media time 0 with media before one
// track's own offset would otherwise need a negative offset for another, and
// the channel got no local.mpd at all ("negative presentation offset").
func TestLocalMPDWithOriginOffsetsThatDiffer(t *testing.T) {
	both := func(sec int64) []track {
		return at(sec, video("p0", "v0", nos(1, 9)), audio("p0", "a0", nos(1, 9)))
	}
	for _, tc := range []struct {
		name         string
		video, audio string // SegmentTemplate attributes
		tracks       []track
		want         map[string]uint64 // offsets, in ticks
		wantDuration string
	}{
		// Audio's media time 0.1 s belongs with video's 0: the Period starts
		// at audio's first segment, 0.1 s before video's.
		{"far into the stream",
			"", ` presentationTimeOffset="4800"`, both(1000),
			map[string]uint64{"v0": 1000*90000 - 9000, "a0": 1000 * 48000}, "PT18.100000S"},
		{"at the start of the stream, the offset alone",
			"", ` presentationTimeOffset="4800"`, []track{audio("p0", "a0", nos(1, 9))},
			map[string]uint64{"a0": 0}, "PT18.000000S"},
		// Audio's first 0.1 s is before the origin's Period: it stays before
		// this one's start, and the video starts the Period.
		{"at the start of the stream, with a Representation that has none",
			"", ` presentationTimeOffset="4800"`, both(0),
			map[string]uint64{"v0": 0, "a0": 4800}, "PT18.000000S"},
		// AAC priming: 1024 samples at 48000.
		{"at the start of the stream, a few milliseconds",
			"", ` presentationTimeOffset="1024"`, both(0),
			map[string]uint64{"v0": 0, "a0": 1024}, "PT18.000000S"},
		// Both declare one, the video's the larger: the Period starts 0.05 s
		// before the origin's, where the audio's media starts.
		{"at the start of the stream, both with an offset",
			` presentationTimeOffset="9000"`, ` presentationTimeOffset="2400"`, both(0),
			map[string]uint64{"v0": 4500, "a0": 0}, "PT18.000000S"},
		{"at the start of the stream, the same offset",
			` presentationTimeOffset="9000"`, ` presentationTimeOffset="4800"`, both(0),
			map[string]uint64{"v0": 0, "a0": 0}, "PT18.000000S"},
		// One second in, an offset of 0.1 s and one of 2 s: the audio's media
		// starts 1 s before its offset, the video's 0.9 s after its own. The
		// Period starts at the video's media time 0 and runs to its end, 19 s.
		{"a little into the stream, one offset past the media",
			` presentationTimeOffset="9000"`, ` presentationTimeOffset="96000"`, both(1),
			map[string]uint64{"v0": 0, "a0": 91200}, "PT19.000000S"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p, err := imdp.Parse([]byte(offsetsOrigin(tc.video, tc.audio)))
			if err != nil {
				t.Fatal(err)
			}
			snap := publish(t, index.PublishImmediately, tc.tracks...)
			data, err := GenerateLocalMPD(p, snap, "/data/ch1", LocalDRM{})
			if err != nil {
				t.Fatal(err)
			}
			got := readLocalPeriod(t, data)
			for id, want := range tc.want {
				if got.offsets[id] != want {
					t.Errorf("%s: presentationTimeOffset = %d, want %d\n%s", id, got.offsets[id], want, data)
				}
			}
			if got.duration != tc.wantDuration {
				t.Errorf("Period duration = %q, want %s\n%s", got.duration, tc.wantDuration, data)
			}
		})
	}
}

// GenerateLocalMPD and buildTimeline each write one S for every run that
// timelineRuns gives of the segments they are handed. Here both are handed
// the same four: three that follow each other are one S with r, and the gap
// in time before the fourth starts another.
func TestLocalMPDAndBuildTimelineWriteTheSameRuns(t *testing.T) {
	origin := offsetsOrigin("", "")
	v := video("p0", "v0", []span{{1, 3, 0}, {4, 4, 2 * 90000}})
	snap := publish(t, index.PublishImmediately, v)
	p, err := imdp.Parse([]byte(origin))
	if err != nil {
		t.Fatal(err)
	}
	data, err := GenerateLocalMPD(p, snap, "/data/ch1", LocalDRM{})
	if err != nil {
		t.Fatal(err)
	}
	type s struct {
		T uint64 `xml:"t,attr"`
		D uint64 `xml:"d,attr"`
		R int64  `xml:"r,attr"`
	}
	var doc struct {
		S []s `xml:"Period>AdaptationSet>Representation>SegmentList>SegmentTimeline>S"`
	}
	if err := xml.Unmarshal(data, &doc); err != nil {
		t.Fatal(err)
	}
	want := []s{{T: 0, D: 180000, R: 2}, {T: 4 * 180000, D: 180000}}
	if !slices.Equal(doc.S, want) {
		t.Errorf("local.mpd SegmentTimeline = %+v, want %+v\n%s", doc.S, want, data)
	}
	var served []s
	for _, e := range buildTimeline(snap.Published("p0", "0", "v0")).S {
		one := s{T: *e.T, D: e.D}
		if e.R != nil {
			one.R = *e.R
		}
		served = append(served, one)
	}
	if !slices.Equal(served, want) {
		t.Errorf("served SegmentTimeline = %+v, want %+v", served, want)
	}
}
