package manifest

import (
	"slices"
	"strconv"
	"testing"

	"github.com/a840817a/sluice/internal/index"
	imdp "github.com/a840817a/sluice/internal/mpd"
)

// unplayedPeriod is a Period of video, audio and, with text, subtitles, whose
// video and audio declare a presentationTimeOffset of videoPTO and audioPTO
// ticks. The text declares 0.
func unplayedPeriod(id string, videoPTO, audioPTO int, withText bool) string {
	set := func(mime, kind, rep string, timescale, pto int) string {
		return `<AdaptationSet mimeType="` + mime + `" contentType="` + kind + `"><Representation id="` + rep + `" bandwidth="1000">` +
			`<SegmentTemplate timescale="` + strconv.Itoa(timescale) + `" duration="` + strconv.Itoa(2*timescale) +
			`" startNumber="1" presentationTimeOffset="` + strconv.Itoa(pto) +
			`" initialization="` + rep + `/init.mp4" media="` + rep + `/$Number$.m4s"/></Representation></AdaptationSet>`
	}
	doc := `<Period id="` + id + `">` + set("video/mp4", "video", "v0", 90000, videoPTO) + set("audio/mp4", "audio", "a0", 48000, audioPTO)
	if withText {
		doc += set("application/mp4", "text", "t0", 1000, 0)
	}
	return doc + `</Period>`
}

// ServedVODUnplayed names the periods of which a VOD manifest lists timed
// audio or video and lasts no time: all of it ends at or before the Period
// anchor.
func TestServedVODUnplayed(t *testing.T) {
	// The offsets of video and audio, in ticks.
	const v100s, a100s = 100 * 90000, 100 * 48000
	odd := func(id string) string { return unplayedPeriod(id, v100s, a100s, true) }
	// stored is 6 s of each Representation of period id, from media time 0.
	stored := func(id string) []track { return goldenTracks(id, nos(1, 3)) }
	untimedVideo, untimedAudio := video("p0", "v0", nos(1, 3)), audio("p0", "a0", nos(1, 3))
	untimedVideo.untimed, untimedAudio.untimed = true, true

	for _, tc := range []struct {
		name    string
		periods []string
		tracks  []track
		mode    Mode
		want    []string
	}{
		{"audio and video before the floor the text sets", []string{odd("p0")}, stored("p0"), ModeVOD, []string{"p0"}},
		{"the same without the text", []string{unplayedPeriod("p0", v100s, a100s, false)},
			[]track{video("p0", "v0", nos(1, 3)), audio("p0", "a0", nos(1, 3))}, ModeVOD, nil},
		{"offsets that agree with the media", []string{unplayedPeriod("p0", 0, 0, true)}, stored("p0"), ModeVOD, nil},
		{"part of the audio and video before the floor", []string{unplayedPeriod("p0", 2*90000, 2*48000, true)},
			stored("p0"), ModeVOD, nil},
		{"half a second of audio and video past the floor", []string{unplayedPeriod("p0", 11*90000/2, 11*48000/2, true)},
			stored("p0"), ModeVOD, nil},
		{"the second of two periods", []string{unplayedPeriod("p0", 0, 0, true), odd("p1")},
			append(stored("p0"), stored("p1")...), ModeVOD, []string{"p1"}},
		{"only text stored", []string{odd("p0")}, []track{text("p0", "t0", nos(1, 3))}, ModeVOD, nil},
		{"untimed audio and video", []string{unplayedPeriod("p0", v100s, a100s, false)},
			[]track{untimedVideo, untimedAudio}, ModeVOD, nil},
		{"a period a hole before it drops", []string{unplayedPeriod("p0", 0, 0, true), odd("p1")},
			append(goldenTracks("p0", nos(1, 2, 4, 5)), stored("p1")...), ModeVOD, nil},
		{"a hole that leaves the listed audio and video before the floor", []string{unplayedPeriod("p0", 4*90000, 4*48000, true)},
			goldenTracks("p0", nos(1, 2, 4, 6)), ModeVOD, []string{"p0"}},
		{"a live manifest", []string{odd("p0")}, stored("p0"), ModeLive, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p, err := imdp.Parse([]byte(goldenOrigin("static", tc.periods...)))
			if err != nil {
				t.Fatal(err)
			}
			snap := publish(t, index.PublishImmediately, tc.tracks...)
			if got := ServedVODUnplayed(p, snap, holeConfig(tc.mode)); !slices.Equal(got, tc.want) {
				t.Errorf("ServedVODUnplayed = %q, want %q", got, tc.want)
			}
		})
	}

	// What Generate serves of the first case: the audio and video it lists
	// end at or before their presentationTimeOffset.
	served := serve(t, goldenOrigin("static", odd("p0")), publish(t, index.PublishImmediately, stored("p0")...), holeConfig(ModeVOD))
	for id, timescale := range map[string]float64{"v0": 90000, "a0": 48000} {
		rep, ok := served.reps["p0/"+id]
		if !ok || !rep.timeline {
			t.Fatalf("%s lists no segment:\n%s", id, served.raw)
		}
		if at := float64(rep.end-int64(rep.pto)) / timescale; at > 0 {
			t.Errorf("%s: the last listed segment ends %v s into the Period:\n%s", id, at, served.raw)
		}
	}
}
