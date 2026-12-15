package manifest

import (
	"testing"
	"time"

	"github.com/a840817a/sluice/internal/index"
)

// A DASH client presents media time t of a Representation at
// Period@start + (t - presentationTimeOffset) / timescale. The Representations
// of a Period are one stream, so the manifest gives them one anchor: every
// offset names the same moment, the earliest first segment of the Period's
// audio and video. Offsets that each followed their own Representation's
// first segment presented two tracks apart by whatever their first segments
// differed by: Shaka 5.3.7 played a channel whose video lacked its first
// seven segments 14 s out of step (measured 2026-12-14).
//
// A manifest that lists as live starts the audio and the video together
// (startTogether), so there the anchor is where the later of the two starts.

// t0 is where the fixture streams start, in seconds.
const t0 = 1000

// anchors is the media time, in seconds after t0, that the manifest presents
// at the start of period p0 for the video v0 and for the audio a0.
func anchors(t *testing.T, m servedMPD) (video, audio float64) {
	t.Helper()
	v, a := m.reps["p0/v0"], m.reps["p0/a0"]
	if !v.timeline || !a.timeline {
		t.Fatalf("v0 and a0 must both list a timeline:\n%s", m.raw)
	}
	return float64(v.pto)/90000 - t0, float64(a.pto)/48000 - t0
}

// defaultWindow is the gateway's default live window at depth: a channel whose
// History is all or limited is served with 24 hours, one of window with the
// configured depth.
func defaultWindow(depth time.Duration) index.Window {
	return index.Window{Depth: depth, SafeEdge: 6 * time.Second}
}

func TestServedOffsetsShareOneAnchorInAPeriod(t *testing.T) {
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
		anchor       float64 // seconds after t0 that both tracks present at the Period start
	}{
		{"both tracks start together", ModeLive, keepsAll, nos(1, 60), nos(1, 60), 1, 1, 0},
		// The cut starts both at one time and leaves the anchor at segment 1.
		{"a hole in one track alone", ModeLive, keepsAll, nos(1, 60), nos(1, 1, 3, 60), 3, 3, 0},

		// Live starts the audio where the video does, and the Period there.
		{"video's first seven segments were never stored", ModeLive, keepsAll, nos(8, 60), nos(1, 60), 8, 8, 14},
		// A gateway served this on 2026-12-14 with the video's offset at 14 s
		// and the audio's at 0.
		{"the same, and a hole in the audio", ModeLive, keepsAll, nos(8, 60), nos(1, 1, 3, 60), 8, 8, 14},
		{"audio's first segment was never stored", ModeLive, keepsAll, nos(1, 60), nos(2, 60), 2, 2, 2},
		// History limited: a trim cuts each track where its own segments end
		// by the cut time, so one track can keep a segment more (ADR-0017).
		// A whole segment before the other track's first is not listed.
		{"a trim left the audio one segment more", ModeLive, keepsAll, nos(28, 100), nos(27, 100), 28, 28, 54},
		// A VOD lists what is stored: the video then starts 14 s into the
		// Period, beside the audio of that time.
		{"vod: video's first seven segments were never stored", ModeVOD, 0, nos(8, 60), nos(1, 60), 8, 1, 0},
		{"static ingesting: video's first segment is not stored yet", ModeStaticIngesting, 0, nos(2, 60), nos(1, 60), 2, 1, 0},

		// The window slides: each track's first listed segment is the one its
		// own live edge leaves in the window.
		{"sliding window, both tracks at the same edge", ModeLive, slides, nos(1, 100), nos(1, 100), 38, 38, 74},
		{"sliding window, audio one segment ahead", ModeLive, slides, nos(1, 100), nos(1, 101), 38, 39, 74},
		{"sliding window, video one segment ahead", ModeLive, slides, nos(1, 101), nos(1, 100), 39, 38, 74},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := holeConfig(tc.mode)
			if tc.depth > 0 {
				cfg.Window = defaultWindow(tc.depth)
			}
			snap := publish(t, index.PublishImmediately, at(t0, video("p0", "v0", tc.video), audio("p0", "a0", tc.audio))...)
			got := serve(t, origin, snap, cfg)

			if v, a := got.reps["p0/v0"].startNumber, got.reps["p0/a0"].startNumber; v != tc.firstVideo || a != tc.firstAudio {
				t.Errorf("first listed segments = video %d, audio %d, want %d and %d", v, a, tc.firstVideo, tc.firstAudio)
			}
			if v, a := anchors(t, got); v != tc.anchor || a != tc.anchor {
				t.Errorf("the Period starts at %v s of the video and %v s of the audio, want %v s of both (offsets: video %d/90000, audio %d/48000)",
					v, a, tc.anchor, got.reps["p0/v0"].pto, got.reps["p0/a0"].pto)
			}
		})
	}
}

// Under a window that slides, the segment boundaries of two tracks need not
// line up: here the video has 2 s segments and the audio 3 s, so most
// refreshes start the two lists at different media times. The offsets still
// name one time.
func TestServedOffsetsStayTogetherAsTheWindowSlides(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))
	cfg := holeConfig(ModeLive)
	cfg.Window = defaultWindow(120 * time.Second)

	// The stream at each second from its 240th: every whole segment stored.
	// The anchor is the earlier of the two first listed segments.
	want := []float64{114, 114, 114, 116, 117, 117, 120, 120, 120, 122, 123, 123}
	apart := 0
	for i, anchor := range want {
		sec := uint64(240 + i)
		longAudio := audio("p0", "a0", nos(1, sec/3))
		longAudio.dur = 144000
		snap := publish(t, index.PublishImmediately, at(t0, video("p0", "v0", nos(1, sec/2)), longAudio)...)
		got := serve(t, origin, snap, cfg)
		if v, a := anchors(t, got); v != anchor || a != anchor {
			t.Errorf("at %d s: the Period starts at %v s of the video and %v s of the audio, want %v s of both (first listed: video %d, audio %d)",
				sec, v, a, anchor, got.reps["p0/v0"].startNumber, got.reps["p0/a0"].startNumber)
		}
		// Where the first listed segments start, by number: 2 s and 3 s each.
		if (got.reps["p0/v0"].startNumber-1)*2 != (got.reps["p0/a0"].startNumber-1)*3 {
			apart++
		}
	}
	if apart == 0 {
		t.Error("the two lists started at the same media time in every refresh: the case tests nothing")
	}
}

// The anchor is a time on the Period's own timeline, so the offsets keep the
// difference the origin declared between two Representations.
func TestServedOffsetsKeepTheOriginsDifference(t *testing.T) {
	// goldenPeriod gives v1 a presentationTimeOffset of 9000 (0.1 s) and v0 none.
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))

	t.Run("far into the stream", func(t *testing.T) {
		snap := publish(t, index.PublishImmediately, at(t0, video("p0", "v0", nos(1, 9)), video("p0", "v1", nos(1, 9)))...)
		got := serve(t, origin, snap, holeConfig(ModeLive))
		// v1's first segment lies 0.1 s before v0's on the Period's timeline.
		if v0, v1 := got.reps["p0/v0"].pto, got.reps["p0/v1"].pto; v1 != t0*90000 || v1-v0 != 9000 {
			t.Errorf("offsets = v0 %d, v1 %d, want v1 at %d and v0 9000 before it", v0, v1, t0*90000)
		}
	})
	// No offset can be negative: the anchor goes no earlier than that allows,
	// which is the origin's own Period start here.
	t.Run("at the start of the stream", func(t *testing.T) {
		snap := publish(t, index.PublishImmediately, video("p0", "v0", nos(1, 9)), video("p0", "v1", nos(1, 9)))
		got := serve(t, origin, snap, holeConfig(ModeLive))
		if v0, v1 := got.reps["p0/v0"].pto, got.reps["p0/v1"].pto; v0 != 0 || v1 != 9000 {
			t.Errorf("offsets = v0 %d, v1 %d, want 0 and 9000, as the origin has them", v0, v1)
		}
	})
}

// Text is presented beside the audio and video of its time and does not move
// their anchor, as it does not move a cut. With nothing else in the Period it
// sets the anchor itself.
func TestServedTextFollowsTheAnchor(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))

	for _, tc := range []struct {
		name   string
		tracks []track
		text   uint64 // the text offset, in seconds after t0
	}{
		{"text starts with the rest", goldenTracks("p0", nos(1, 9)), 0},
		{"text starts later", []track{video("p0", "v0", nos(1, 9)), audio("p0", "a0", nos(1, 9)), text("p0", "t0", nos(4, 9))}, 0},
		{"text starts earlier", []track{video("p0", "v0", nos(3, 9)), audio("p0", "a0", nos(3, 9)), text("p0", "t0", nos(1, 9))}, 4},
		{"text alone", []track{text("p0", "t0", nos(3, 9))}, 4},
	} {
		t.Run(tc.name, func(t *testing.T) {
			snap := publish(t, index.PublishImmediately, at(t0, tc.tracks...)...)
			got := serve(t, origin, snap, holeConfig(ModeLive))
			if pto, want := got.reps["p0/t0"].pto, (t0+tc.text)*1000; pto != want {
				t.Errorf("text presentationTimeOffset = %d, want %d", pto, want)
			}
			if v := got.reps["p0/v0"]; v.timeline && v.pto != (t0+tc.text)*90000 {
				t.Errorf("video presentationTimeOffset = %d, want %d", v.pto, (t0+tc.text)*90000)
			}
		})
	}
}
