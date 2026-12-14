package manifest

import (
	"testing"
	"time"

	"github.com/a840817a/sluice/internal/index"
)

// What the served manifest does today with presentationTimeOffset when the
// audio and the video of one Period do not start at the same media time.
//
// A DASH client presents media time t of a Representation at
// Period@start + (t - presentationTimeOffset) / timescale. The generator gives
// every Representation its own offset: the start of the first segment it has
// of that Representation before a cut (servedList.anchorPTS). Each track's
// first segment is therefore presented at the start of the Period, and two
// tracks whose first segments start at different media times are presented
// that far apart. Shaka 5.3.7 plays them so (measured 2026-12-14 against a
// gateway: at one presentation time it requests the video and the audio
// segment that lie that far apart).
//
// These tests record the offsets as they are, not as they should be: a row
// whose lead is not zero is audio and video out of step. A change that gives
// the Representations of a Period one anchor makes those rows fail, and is
// meant to.

// avLead is how many seconds of media the manifest presents the video v0 ahead
// of the audio a0 of period p0: at any presentation time, the video shown lies
// that much later in the stream than the audio heard with it.
func avLead(t *testing.T, m servedMPD) float64 {
	t.Helper()
	v, a := m.reps["p0/v0"], m.reps["p0/a0"]
	if !v.timeline || !a.timeline {
		t.Fatalf("v0 and a0 must both list a timeline:\n%s", m.raw)
	}
	return float64(v.pto)/90000 - float64(a.pto)/48000
}

// defaultWindow is the gateway's default live window; history is how a channel
// of that History is served: all and limited advertise 24 hours, window the
// configured depth.
func defaultWindow(depth time.Duration) index.Window {
	return index.Window{Depth: depth, SafeEdge: 6 * time.Second}
}

func TestServedOffsetsFollowEachTracksFirstSegment(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))
	const (
		keepsAll = 24 * time.Hour    // history all, and limited
		slides   = 120 * time.Second // history window
	)

	for _, tc := range []struct {
		name         string
		mode         Mode
		depth        time.Duration
		video, audio []span
		firstVideo   uint64
		firstAudio   uint64
		lead         float64 // seconds of media the video is presented ahead of the audio
	}{
		{"both tracks start together", ModeLive, keepsAll, nos(1, 60), nos(1, 60), 1, 1, 0},
		// The cut starts both at one time and leaves both offsets at segment 1.
		{"a hole in one track alone", ModeLive, keepsAll, nos(1, 60), nos(1, 1, 3, 60), 3, 3, 0},

		{"video's first seven segments were never stored", ModeLive, keepsAll, nos(8, 60), nos(1, 60), 8, 1, 14},
		// What a gateway served on 2026-12-14: video from 8 with an offset of
		// 14 s, audio from 3 with none.
		{"the same, and a hole in the audio", ModeLive, keepsAll, nos(8, 60), nos(1, 1, 3, 60), 8, 3, 14},
		{"audio's first segment was never stored", ModeLive, keepsAll, nos(1, 60), nos(2, 60), 1, 2, -2},
		// History limited: a trim cuts each track where its own segments end
		// by the cut time, so the track whose segment straddles it keeps one
		// more (ADR-0017).
		{"a trim left the audio one segment more", ModeLive, keepsAll, nos(28, 100), nos(27, 100), 28, 27, 2},
		// A VOD made of such a channel keeps the shift for good.
		{"vod: video's first seven segments were never stored", ModeVOD, 0, nos(8, 60), nos(1, 60), 8, 1, 14},
		{"static ingesting: video's first segment is not stored yet", ModeStaticIngesting, 0, nos(2, 60), nos(1, 60), 2, 1, 2},

		// The window slides: each track's first listed segment is the one its
		// own live edge leaves in the window.
		{"sliding window, both tracks at the same edge", ModeLive, slides, nos(1, 100), nos(1, 100), 38, 38, 0},
		{"sliding window, audio one segment ahead", ModeLive, slides, nos(1, 100), nos(1, 101), 38, 39, -2},
		{"sliding window, video one segment ahead", ModeLive, slides, nos(1, 101), nos(1, 100), 39, 38, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := holeConfig(tc.mode)
			if tc.depth > 0 {
				cfg.Window = defaultWindow(tc.depth)
			}
			snap := publish(t, index.PublishImmediately, at(1000, video("p0", "v0", tc.video), audio("p0", "a0", tc.audio))...)
			got := serve(t, origin, snap, cfg)

			if v, a := got.reps["p0/v0"].startNumber, got.reps["p0/a0"].startNumber; v != tc.firstVideo || a != tc.firstAudio {
				t.Errorf("first listed segments = video %d, audio %d, want %d and %d", v, a, tc.firstVideo, tc.firstAudio)
			}
			if lead := avLead(t, got); lead != tc.lead {
				t.Errorf("video is presented %v s of media ahead of the audio, want %v s (offsets: video %d/90000, audio %d/48000)",
					lead, tc.lead, got.reps["p0/v0"].pto, got.reps["p0/a0"].pto)
			}
		})
	}
}

// Under a window that slides, the segment boundaries of two tracks need not
// line up: here the video has 2 s segments and the audio 3 s. Each refresh of
// the manifest then starts the tracks at different media times, so the shift
// between them changes from one refresh to the next.
func TestServedOffsetsMoveApartAsTheWindowSlides(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))
	cfg := holeConfig(ModeLive)
	cfg.Window = defaultWindow(120 * time.Second)

	// The stream at each second from its 240th: every whole segment stored.
	want := []float64{0, 0, 2, -1, 1, 1, 0, 0, 2, -1, 1, 1}
	for i, lead := range want {
		sec := uint64(240 + i)
		longAudio := audio("p0", "a0", nos(1, sec/3))
		longAudio.dur = 144000
		snap := publish(t, index.PublishImmediately, at(1000, video("p0", "v0", nos(1, sec/2)), longAudio)...)
		got := serve(t, origin, snap, cfg)
		if l := avLead(t, got); l != lead {
			t.Errorf("at %d s: video is presented %v s of media ahead of the audio, want %v s (first listed: video %d, audio %d)",
				sec, l, lead, got.reps["p0/v0"].startNumber, got.reps["p0/a0"].startNumber)
		}
	}
}
