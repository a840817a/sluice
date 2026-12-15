package manifest

import (
	"strings"
	"testing"

	"github.com/a840817a/sluice/internal/index"
)

// The audio and video of a source do not start in step. A manifest that
// lists as live lists them from where the later of the two starts, and lists
// nothing of the period while only one of them holds a segment, until that
// one holds more than liveCutWait (startTogether). The one that starts later
// is not listed until the earlier holds a segment there too.
//
// Listed as stored, a channel whose video started 14 s after its audio
// started with 14 s of audio alone, and Shaka 5.3.7 with its default
// buffering goal of 10 s never played it: the audio filled to the goal and
// the first video segment lay beyond it.
func TestServedAudioAndVideoStartTogether(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))
	// Two audio AdaptationSets, as a source with two languages has.
	twoAudio := goldenOrigin("dynamic", `  <Period id="p0" start="PT0S">
    <AdaptationSet id="1" mimeType="video/mp4" contentType="video">
      <SegmentTemplate timescale="90000" duration="180000" startNumber="1" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/$Number$.m4s"/>
      <Representation id="v0" bandwidth="800000" codecs="avc1.64001f" width="640" height="360"/>
    </AdaptationSet>
    <AdaptationSet id="2" mimeType="audio/mp4" contentType="audio" lang="ja">
      <SegmentTemplate timescale="48000" duration="96000" startNumber="1" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/$Number$.m4s"/>
      <Representation id="a0" bandwidth="128000" codecs="mp4a.40.2"/>
    </AdaptationSet>
    <AdaptationSet id="3" mimeType="audio/mp4" contentType="audio" lang="en">
      <SegmentTemplate timescale="48000" duration="96000" startNumber="1" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/$Number$.m4s"/>
      <Representation id="a1" bandwidth="128000" codecs="mp4a.40.2"/>
    </AdaptationSet>
  </Period>`)
	audioOnly := goldenOrigin("dynamic", `  <Period id="p0" start="PT0S">
    <AdaptationSet id="1" mimeType="audio/mp4" contentType="audio">
      <SegmentTemplate timescale="48000" duration="96000" startNumber="1" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/$Number$.m4s"/>
      <Representation id="a0" bandwidth="128000" codecs="mp4a.40.2"/>
    </AdaptationSet>
  </Period>`)
	twoPeriods := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`), goldenPeriod("p1", ` start="PT40S"`))

	secondAudio := func(spans []span) track {
		return track{periodID: "p0", asID: "2", repID: "a1", mediaType: index.MediaAudio, timescale: 48000, dur: 96000, spans: spans}
	}
	// The same audio, its segments 1000 ticks (21 ms) late or early: AAC
	// frames do not end where the video's segments do.
	skewed := func(skew int64) track {
		tr := audio("p0", "a0", nos(1, 7))
		tr.spans[0].skew = skew
		return tr
	}
	untimedVideo := video("p0", "v0", nos(4, 7))
	untimedVideo.untimed = true
	// Time goes back 10 s after segment 3, in the video and in the audio.
	rewound := func(tr track, first uint64) track {
		tr.spans = []span{{first, 3, 0}, {4, 6, -10 * int64(tr.timescale)}}
		return tr
	}
	// The audio's first two segments carry timestamps 100 s ahead.
	ahead := audio("p0", "a0", []span{{1, 2, 100 * 48000}, {3, 6, 0}})
	// The video's timestamps start again from 12 s back after segment 3.
	restarted := video("p0", "v0", []span{{1, 3, 0}, {4, 6, -12 * 90000}})
	// Two video segments, 4 s, whose timestamps lie 100 s apart.
	apart := video("p0", "v0", []span{{1, 1, 0}, {2, 2, 100 * 90000}})
	// Subtitles in segments of 6 s, three times the length of the others'.
	longText := track{periodID: "p0", asID: "2", repID: "t0", mediaType: index.MediaText, timescale: 1000, dur: 6000, spans: nos(1, 2)}
	onlyAudio := track{periodID: "p0", asID: "0", repID: "a0", mediaType: index.MediaAudio, timescale: 48000, dur: 96000, spans: nos(1, 2)}

	live, ended := holeConfig(ModeLive), holeConfig(ModeStaticIngesting)
	ended.EndedLive = true

	// listing is what the manifest says of one Representation: the numbers
	// it lists, or with none that it names it with nothing listed.
	type listing map[string][]uint64

	for _, tc := range []struct {
		name   string
		origin string
		cfg    GeneratorConfig
		tracks []track
		want   listing
	}{
		{"audio alone for 6 s: nothing is listed", origin, live,
			[]track{audio("p0", "a0", nos(1, 3)), text("p0", "t0", nos(1, 3))},
			listing{"p0/v0": nil, "p0/v1": nil, "p0/a0": nil, "p0/t0": nil}},
		{"audio alone for 10 s: still nothing", origin, live,
			[]track{audio("p0", "a0", nos(1, 5))},
			listing{"p0/v0": nil, "p0/a0": nil}},
		{"audio alone for more than the wait: it is listed", origin, live,
			[]track{audio("p0", "a0", nos(1, 6)), text("p0", "t0", nos(1, 6))},
			listing{"p0/v0": nil, "p0/v1": nil, "p0/a0": nums(1, 6), "p0/t0": nums(1, 6)}},
		{"video alone for 6 s: nothing is listed", origin, live,
			[]track{video("p0", "v0", nos(1, 3))},
			listing{"p0/v0": nil, "p0/v1": nil, "p0/a0": nil}},
		{"video joins 6 s late: both from there", origin, live,
			[]track{audio("p0", "a0", nos(1, 7)), video("p0", "v0", nos(4, 7)), text("p0", "t0", nos(1, 7))},
			listing{"p0/v0": nums(4, 7), "p0/a0": nums(4, 7), "p0/t0": nums(4, 7)}},
		{"video joins after the wait: both from there", origin, live,
			[]track{audio("p0", "a0", nos(1, 10)), video("p0", "v0", nos(8, 10))},
			listing{"p0/v0": nums(8, 10), "p0/a0": nums(8, 10)}},
		{"audio joins late: both from there", origin, live,
			[]track{video("p0", "v0", nos(1, 5)), audio("p0", "a0", nos(3, 5))},
			listing{"p0/v0": nums(3, 5), "p0/a0": nums(3, 5)}},
		{"the second video Representation starts later: it moves nothing", origin, live,
			[]track{video("p0", "v0", nos(1, 5)), video("p0", "v1", nos(3, 5)), audio("p0", "a0", nos(1, 5))},
			listing{"p0/v0": nums(1, 5), "p0/v1": nums(3, 5), "p0/a0": nums(1, 5)}},
		{"audio 21 ms late: the segment that ends 21 ms into the video is left out", origin, live,
			[]track{skewed(1000), video("p0", "v0", nos(4, 7))},
			listing{"p0/v0": nums(4, 7), "p0/a0": nums(4, 7)}},
		{"audio 21 ms early: the segment that starts 21 ms before the video is kept", origin, live,
			[]track{skewed(-1000), video("p0", "v0", nos(4, 7))},
			listing{"p0/v0": nums(4, 7), "p0/a0": nums(4, 7)}},
		{"text keeps a segment that ends after the start, however little of it", origin, live,
			[]track{audio("p0", "a0", nos(1, 6)), video("p0", "v0", nos(3, 6)), longText},
			listing{"p0/v0": nums(3, 6), "p0/a0": nums(3, 6), "p0/t0": nums(1, 2)}},
		{"a second audio AdaptationSet that starts later moves nothing", twoAudio, live,
			[]track{video("p0", "v0", nos(1, 9)), audio("p0", "a0", nos(1, 9)), secondAudio(nos(5, 9))},
			listing{"p0/v0": nums(1, 9), "p0/a0": nums(1, 9), "p0/a1": nums(5, 9)}},
		{"audio alone, 6 s in each of two AdaptationSets: nothing is listed", twoAudio, live,
			[]track{audio("p0", "a0", nos(1, 3)), secondAudio(nos(1, 3))},
			listing{"p0/v0": nil, "p0/a0": nil, "p0/a1": nil}},
		{"audio 1 s late, half of the video's first segment: the segment is kept", origin, live,
			[]track{video("p0", "v0", nos(1, 5)), audio("p0", "a0", []span{{1, 5, 48000}})},
			listing{"p0/v0": nums(1, 5), "p0/a0": nums(1, 5)}},
		{"a second audio AdaptationSet with nothing is not waited for", twoAudio, live,
			[]track{video("p0", "v0", nos(1, 3)), audio("p0", "a0", nos(1, 3))},
			listing{"p0/v0": nums(1, 3), "p0/a0": nums(1, 3), "p0/a1": nil}},
		{"a period that names only audio waits for nothing", audioOnly, live,
			[]track{onlyAudio},
			listing{"p0/a0": nums(1, 2)}},
		{"a later period holds a segment: the earlier one is listed as stored", twoPeriods, live,
			append([]track{audio("p0", "a0", nos(1, 3))}, goldenTracks("p1", nos(1, 3))...),
			listing{"p0/v0": nil, "p0/a0": nums(1, 3), "p1/v0": nums(1, 3), "p1/a0": nums(1, 3)}},
		{"a video that carries no timing: the period is listed as stored", origin, live,
			[]track{audio("p0", "a0", nos(1, 7)), untimedVideo},
			listing{"p0/a0": nums(1, 7)}},
		{"time goes back: only what leads is left out", origin, live,
			[]track{rewound(audio("p0", "a0", nil), 1), rewound(video("p0", "v0", nil), 2)},
			listing{"p0/v0": nums(2, 6), "p0/a0": nums(2, 6)}},
		{"timestamps that put the video wholly before 12 s of audio leave nothing out", origin, live,
			[]track{ahead, video("p0", "v0", nos(1, 6))},
			listing{"p0/v0": nums(1, 6), "p0/a0": nums(1, 6)}},
		{"video alone, 12 s of it, with timestamps that start again: it is listed", origin, live,
			[]track{restarted},
			listing{"p0/v0": nums(1, 6), "p0/a0": nil}},
		{"video alone, 12 s of it in one Representation and 2 s in the other: it is listed", origin, live,
			[]track{video("p0", "v0", nos(1, 6)), video("p0", "v1", nos(1, 1))},
			listing{"p0/v0": nums(1, 6), "p0/v1": nums(1, 1), "p0/a0": nil}},
		{"video alone, 4 s of it over 100 s of timestamps: nothing is listed", origin, live,
			[]track{apart},
			listing{"p0/v0": nil, "p0/a0": nil}},
		// The moment the later one starts, the earlier has no segment there
		// yet. Listing both as stored would be the period with the gap.
		{"the video's first segment, before the audio has one there: the video is not listed", origin, live,
			[]track{audio("p0", "a0", nos(1, 7)), video("p0", "v0", nos(8, 8)), text("p0", "t0", nos(1, 7))},
			listing{"p0/v0": nil, "p0/v1": nil, "p0/a0": nums(1, 7), "p0/t0": nums(1, 7)}},
		{"the audio's first segment, before the video has one there: the audio is not listed", origin, live,
			[]track{video("p0", "v0", nos(1, 7)), audio("p0", "a0", nos(8, 8))},
			listing{"p0/v0": nums(1, 7), "p0/a0": nil}},
		{"the video for 10 s and still no audio there: the video is not listed", origin, live,
			[]track{audio("p0", "a0", nos(1, 7)), video("p0", "v0", nos(8, 12))},
			listing{"p0/v0": nil, "p0/a0": nums(1, 7)}},
		{"the video for more than the wait and no audio there: both as stored", origin, live,
			[]track{audio("p0", "a0", nos(1, 7)), video("p0", "v0", nos(8, 13))},
			listing{"p0/v0": nums(8, 13), "p0/a0": nums(1, 7)}},
		{"the same when a later period holds a segment: both as stored", twoPeriods, live,
			append([]track{audio("p0", "a0", nos(1, 7)), video("p0", "v0", nos(8, 8))}, goldenTracks("p1", nos(1, 3))...),
			listing{"p0/v0": nums(8, 8), "p0/a0": nums(1, 7)}},
		{"a live source that ended: both from where the later starts", origin, ended,
			[]track{audio("p0", "a0", nos(1, 7)), video("p0", "v0", nos(4, 7))},
			listing{"p0/v0": nums(4, 7), "p0/a0": nums(4, 7)}},
		{"a live source that ended, audio alone for 6 s: nothing is listed", origin, ended,
			[]track{audio("p0", "a0", nos(1, 3))},
			listing{"p0/v0": nil, "p0/a0": nil}},
		{"a finished asset still downloading is listed as stored", origin, holeConfig(ModeStaticIngesting),
			[]track{audio("p0", "a0", nos(1, 7)), video("p0", "v0", nos(4, 7))},
			listing{"p0/v0": nums(4, 7), "p0/a0": nums(1, 7)}},
		{"a finished asset still downloading, audio alone, is listed", origin, holeConfig(ModeStaticIngesting),
			[]track{audio("p0", "a0", nos(1, 3))},
			listing{"p0/v0": nil, "p0/a0": nums(1, 3)}},
		{"a VOD is listed as stored", origin, holeConfig(ModeVOD),
			[]track{audio("p0", "a0", nos(1, 7)), video("p0", "v0", nos(4, 7))},
			listing{"p0/v0": nums(4, 7), "p0/a0": nums(1, 7)}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			snap := publish(t, index.PublishImmediately, at(1000, tc.tracks...)...)
			got := serve(t, tc.origin, snap, tc.cfg)
			for key, want := range tc.want {
				if len(want) > 0 {
					got.lists(t, key, want...)
				} else if rep, ok := got.reps[key]; !ok || !rep.empty {
					t.Errorf("%s = %+v, named %v; want it named with nothing listed:\n%s", key, rep, ok, got.raw)
				}
			}
		})
	}

	// Text that carries no timing cannot be clipped: it is left as stored,
	// named from the origin's template as any untimed Representation is.
	t.Run("untimed text is not clipped", func(t *testing.T) {
		untimed := text("p0", "t0", nos(1, 7))
		untimed.untimed = true
		snap := publish(t, index.PublishImmediately, at(1000, audio("p0", "a0", nos(1, 7)), video("p0", "v0", nos(4, 7)), untimed)...)
		got := serve(t, origin, snap, live)
		got.lists(t, "p0/a0", 4, 5, 6, 7)
		if rep := got.reps["p0/t0"]; rep.empty || !strings.Contains(got.raw, `<SegmentTemplate duration="2000" timescale="1000" media="v1/channels/ch1/segments/p0/t0/`) {
			t.Errorf("t0 = %+v, want it named from the origin's template, by duration:\n%s", rep, got.raw)
		}
	})

	// A video that carries no timing cannot say how much of it is stored
	// either: alone, it is listed at once.
	t.Run("an untimed video alone is not held", func(t *testing.T) {
		snap := publish(t, index.PublishImmediately, at(1000, untimedVideo)...)
		got := serve(t, origin, snap, live)
		if rep := got.reps["p0/v0"]; rep.empty || !strings.Contains(got.raw, `<SegmentTemplate duration="180000" timescale="90000" media="v1/channels/ch1/segments/p0/v0/`) {
			t.Errorf("v0 = %+v, want it named from the origin's template, by duration:\n%s", rep, got.raw)
		}
	})

	// Both then start at the Period's start: the presentationTimeOffset of
	// each is where its first listed segment starts.
	t.Run("the Period starts where both do", func(t *testing.T) {
		snap := publish(t, index.PublishImmediately, at(1000, audio("p0", "a0", nos(1, 7)), video("p0", "v0", nos(4, 7)))...)
		got := serve(t, origin, snap, live)
		if v, a := got.reps["p0/v0"].pto, got.reps["p0/a0"].pto; v != (1000+3*2)*90000 || a != (1000+3*2)*48000 {
			t.Errorf("presentationTimeOffset: video %d, audio %d; want %d and %d, where segment 4 starts:\n%s",
				v, a, (1000+3*2)*90000, (1000+3*2)*48000, got.raw)
		}
	})
}
