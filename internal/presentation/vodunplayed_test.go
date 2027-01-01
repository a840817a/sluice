package presentation

import (
	"slices"
	"strconv"
	"testing"

	"github.com/a840817a/sluice/internal/index"
	"github.com/a840817a/sluice/internal/index/indextest"
	imdp "github.com/a840817a/sluice/internal/mpd"
)

// A VOD says of which periods its DASH manifest plays nothing, after where a
// hole ends playback and before where its tracks differ. A channel that is not
// VOD says none of it.
func TestVODPlaybackWarningsNameAPeriodThatPlaysNothing(t *testing.T) {
	set := func(mime, kind, rep string, timescale, pto int) string {
		return `<AdaptationSet mimeType="` + mime + `" contentType="` + kind + `"><Representation id="` + rep + `" bandwidth="1000">` +
			`<SegmentTemplate timescale="` + strconv.Itoa(timescale) + `" duration="` + strconv.Itoa(2*timescale) +
			`" startNumber="1" presentationTimeOffset="` + strconv.Itoa(pto) +
			`" initialization="` + rep + `/init.mp4" media="` + rep + `/$Number$.m4s"/></Representation></AdaptationSet>`
	}
	period := func(id string, offset int) string {
		return `<Period id="` + id + `">` + set("video/mp4", "video", "v0", 90000, offset*90000) +
			set("audio/mp4", "audio", "a0", 48000, offset*48000) + set("application/mp4", "text", "t0", 1000, 0) + `</Period>`
	}
	// In p0 the audio and video declare 100 s and their media is at 0-6 s.
	// p1 has a hole in its video.
	p, err := imdp.Parse([]byte(`<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static">` +
		period("p0", 100) + period("p1", 0) + `</MPD>`))
	if err != nil {
		t.Fatal(err)
	}
	ci := index.NewChannelIndex(index.PublishImmediately, index.Retention{})
	store := func(periodID, asID, repID, mediaType string, timescale int64, numbers []int) {
		var states []index.SegmentState
		for _, n := range numbers {
			start := int64(n-1) * 2 * timescale
			states = append(states, index.SegmentState{
				SegNo: uint64(n), StartPTS: start, EndPTS: start + 2*timescale, Timescale: uint32(timescale),
				Path: "/d/" + periodID + "/" + repID + "/" + strconv.Itoa(n) + ".m4s", InitPath: "/d/init.mp4",
			})
		}
		ref := index.RepRef{PeriodID: periodID, ASID: asID, RepID: repID, MediaType: mediaType}
		indextest.Publish(t, ci, indextest.Segs(ref, states...)...)
	}
	for periodID, video := range map[string][]int{"p0": numbers(1, 3), "p1": numbers(1, 3, 5, 6)} {
		audio := numbers(1, 3)
		if periodID == "p1" {
			audio = numbers(1, 10)
		}
		store(periodID, "0", "v0", index.MediaVideo, 90000, video)
		store(periodID, "1", "a0", index.MediaAudio, 48000, audio)
		store(periodID, "2", "t0", index.MediaText, 1000, numbers(1, 3))
	}
	ch := Channel{ID: "c1", Index: ci, ParsedMPD: p, Tracks: TracksFromMPD(p), VOD: true, KeepAll: true}
	g := testGenerator()
	snap := ci.Snapshot()

	const line = `DASH manifest plays nothing of period "p0": the offsets the source declared put all the audio and video it lists before the period's start`
	cuts, uneven := g.VODCuts(ch, snap), vodUneven(ch, snap)
	if len(cuts) == 0 || len(uneven) == 0 {
		t.Fatalf("the fixture has no cut or no uneven track: %q, %q", cuts, uneven)
	}
	want := append(append(slices.Clone(cuts), line), uneven...)
	if got := g.VODPlaybackWarnings(ch, snap); !slices.Equal(got, want) {
		t.Errorf("VODPlaybackWarnings =\n%q\nwant\n%q", got, want)
	}

	ch.VOD = false
	if got := g.VODPlaybackWarnings(ch, snap); slices.Contains(got, line) {
		t.Errorf("a channel that is not VOD: VODPlaybackWarnings = %q", got)
	}
}
