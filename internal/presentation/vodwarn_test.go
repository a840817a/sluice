package presentation

import (
	"slices"
	"testing"

	"github.com/a840817a/sluice/internal/hlsdesc"
	"github.com/a840817a/sluice/internal/index"
	"github.com/a840817a/sluice/internal/index/indextest"
)

const notOffered = " has no stored segment: the VOD does not offer it"

// A VOD says which Representations its source declared and it holds nothing
// of, one line each in the order the source lists them: with the size of a
// video and the language of audio or text when the source states one. One
// that is stored in any period is not named, and a channel that is not VOD
// names none, as its tracks may still arrive.
func TestVODPlaybackWarningsNameUnstoredRepresentations(t *testing.T) {
	all := numbers(1, 9)
	merge := func(maps ...map[string][]int) map[string][]int {
		out := map[string][]int{}
		for _, m := range maps {
			for k, v := range m {
				out[k] = v
			}
		}
		return out
	}
	const (
		video = `video Representation "v0" (640x360)` + notOffered
		audio = `audio Representation "a0"` + notOffered
		text  = `text Representation "t0" (en)` + notOffered
	)

	for _, tc := range []struct {
		name    string
		held    map[string][]int
		periods []string
		notVOD  bool
		want    []string
	}{
		{"everything stored", allHeld("p0", all, all, all), []string{"p0"}, false, nil},
		{"no video", allHeld("p0", nil, all, all), []string{"p0"}, false, []string{video}},
		{"no audio", allHeld("p0", all, nil, all), []string{"p0"}, false, []string{audio}},
		{"no text", allHeld("p0", all, all, nil), []string{"p0"}, false, []string{text}},
		{"only video", allHeld("p0", all, nil, nil), []string{"p0"}, false, []string{audio, text}},
		{"stored in one period of two", merge(allHeld("p0", all, all, all), allHeld("p1", all, nil, nil)),
			[]string{"p0", "p1"}, false, nil},
		{"stored in the later period only", merge(allHeld("p0", all, nil, all), allHeld("p1", all, all, all)),
			[]string{"p0", "p1"}, false, nil},
		{"stored in neither period", merge(allHeld("p0", all, all, nil), allHeld("p1", all, all, nil)),
			[]string{"p0", "p1"}, false, []string{text}},
		{"no audio but not a VOD", allHeld("p0", all, nil, all), []string{"p0"}, true, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ch, snap := vodCutChannel(t, tc.held, tc.periods...)
			ch.VOD = !tc.notVOD
			got := testGenerator().VODPlaybackWarnings(ch, snap)
			if !slices.Equal(got, tc.want) {
				t.Errorf("VODPlaybackWarnings =\n%q\nwant\n%q", got, tc.want)
			}
		})
	}
}

// Where a hole ends playback comes first, as VODCuts says it, and the
// Representations the VOD does not offer after it.
func TestVODPlaybackWarningsListCutsThenUnstored(t *testing.T) {
	ch, snap := vodCutChannel(t, allHeld("p0", numbers(1, 3, 7, 9), numbers(1, 9), nil), "p0")
	g := testGenerator()
	cuts := g.VODCuts(ch, snap)
	if len(cuts) == 0 {
		t.Fatal("the fixture has no cut")
	}
	want := append(slices.Clone(cuts), `text Representation "t0" (en)`+notOffered)
	if got := g.VODPlaybackWarnings(ch, snap); !slices.Equal(got, want) {
		t.Errorf("VODPlaybackWarnings =\n%q\nwant\n%q", got, want)
	}
}

// An HLS source's Representations are the variants, audio renditions and
// subtitles its master playlist declared: the ones a VOD holds nothing of are
// named in that order, by the id the gateway gave them.
func TestVODPlaybackWarningsNameUnstoredHLSTracks(t *testing.T) {
	channel := func(vod bool, stored ...string) (Channel, index.Snapshot) {
		ci := index.NewChannelIndex(index.PublishImmediately, index.Retention{})
		for _, repID := range stored {
			mediaType := map[byte]string{'v': index.MediaVideo, 'a': index.MediaAudio, 's': index.MediaText}[repID[0]]
			indextest.Publish(t, ci, indextest.Segs(index.RepRef{PeriodID: "p0", ASID: mediaType, RepID: repID, MediaType: mediaType}, index.SegmentState{
				SegNo: 1, StartPTS: 0, EndPTS: 2000, Timescale: 1000, Path: "/d/" + repID + ".m4s", InitPath: "/d/" + repID + "/init.mp4",
			})...)
		}
		return Channel{ID: "c1", Index: ci, VOD: vod, IsHLSSource: true, ConfigIsHLS: true, Tracks: Tracks{
			Variants: []hlsdesc.Variant{
				{RepID: "v0", Bandwidth: 1000, Width: 1280, Height: 720, AudioGroup: "audio", SubtitleGroup: "subs"},
				{RepID: "v1", Bandwidth: 2000, AudioGroup: "audio", SubtitleGroup: "subs"},
			},
			Renditions: []hlsdesc.Rendition{
				{RepID: "a0", GroupID: "audio", Name: "Japanese", Language: "ja", Default: true},
				{RepID: "a1", GroupID: "audio", Name: "Commentary"},
			},
			Subtitles: []hlsdesc.Subtitle{{RepID: "s0", GroupID: "subs", Name: "English", Language: "en"}},
			Ready:     true, ServesHLS: true, ServesDASH: true,
		}}, ci.Snapshot()
	}
	for _, tc := range []struct {
		name   string
		vod    bool
		stored []string
		want   []string
	}{
		{"everything stored", true, []string{"v0", "v1", "a0", "a1", "s0"}, nil},
		{"one of each stored", true, []string{"v1", "a1"}, []string{
			`video Representation "v0" (1280x720)` + notOffered,
			`audio Representation "a0" (ja)` + notOffered,
			`text Representation "s0" (en)` + notOffered,
		}},
		{"the others stored", true, []string{"v0", "a0", "s0"}, []string{
			`video Representation "v1"` + notOffered,
			`audio Representation "a1"` + notOffered,
		}},
		{"not a VOD", false, []string{"v1", "a1"}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ch, snap := channel(tc.vod, tc.stored...)
			got := testGenerator().VODPlaybackWarnings(ch, snap)
			if !slices.Equal(got, tc.want) {
				t.Errorf("VODPlaybackWarnings =\n%q\nwant\n%q", got, tc.want)
			}
		})
	}
}

// A Representation that only a later period declares is named as well.
func TestVODPlaybackWarningsNameARepresentationOfALaterPeriod(t *testing.T) {
	all := numbers(1, 9)
	ch, snap := vodCutChannel(t, map[string][]int{
		"p0/v0": all, "p0/a0": all, "p0/t0": all,
		"p1/v0": all, "p1/a0": all,
	}, "p0", "p1")
	ch.ParsedMPD.Periods[1].AdaptationSets[2].Representations[0].ID = "t1"
	want := []string{`text Representation "t1" (en)` + notOffered}
	if got := testGenerator().VODPlaybackWarnings(ch, snap); !slices.Equal(got, want) {
		t.Errorf("VODPlaybackWarnings = %q, want %q", got, want)
	}
}

// A DASH VOD with no MPD to read its Representations from names none.
func TestVODPlaybackWarningsWithoutAnMPD(t *testing.T) {
	ch, snap := vodCutChannel(t, allHeld("p0", numbers(1, 9), nil, nil), "p0")
	ch.ParsedMPD = nil
	if got := testGenerator().VODPlaybackWarnings(ch, snap); len(got) != 0 {
		t.Errorf("VODPlaybackWarnings = %q, want none", got)
	}
}

// The detail is what the source states and no more: a DASH video without a
// size and text without a language are named bare, and audio with a language
// carries it.
func TestVODPlaybackWarningsDetailIsWhatTheSourceStates(t *testing.T) {
	ch, snap := vodCutChannel(t, nil, "p0")
	sets := ch.ParsedMPD.Periods[0].AdaptationSets
	sets[0].Representations[0].Height = 0
	sets[1].Lang = "ja"
	sets[2].Lang = ""
	want := []string{
		`video Representation "v0"` + notOffered,
		`audio Representation "a0" (ja)` + notOffered,
		`text Representation "t0"` + notOffered,
	}
	if got := testGenerator().VODPlaybackWarnings(ch, snap); !slices.Equal(got, want) {
		t.Errorf("VODPlaybackWarnings =\n%q\nwant\n%q", got, want)
	}
}
