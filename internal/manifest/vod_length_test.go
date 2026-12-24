package manifest

import (
	"testing"

	"github.com/a840817a/sluice/internal/index"
)

// The Representations of a Period are on one timeline (period_anchor.go), so how
// long the Period lasts is measured on it: from its earliest audio or video
// to the latest end of its audio and video. Measured per timescale instead, a
// track that both started and ended later than the others was cut short: the
// VOD ended before that track's last segment.

// every is tr with segments of sec seconds each.
func (tr track) every(sec int64) track {
	tr.dur = sec * int64(tr.timescale)
	return tr
}

func TestServedVODLengthRunsToTheLatestEnd(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`))
	for _, tc := range []struct {
		name   string
		tracks []track
		want   string
	}{
		{"the tracks start and end together",
			[]track{video("p0", "v0", nos(1, 60)), audio("p0", "a0", nos(1, 60))}, "PT120S"},
		{"video starts later and ends with the audio",
			[]track{video("p0", "v0", nos(8, 60)), audio("p0", "a0", nos(1, 60))}, "PT120S"},
		{"video starts later and ends later",
			[]track{video("p0", "v0", nos(2, 60)), audio("p0", "a0", nos(1, 59))}, "PT120S"},
		{"audio starts later and ends later",
			[]track{video("p0", "v0", nos(1, 59)), audio("p0", "a0", nos(2, 60))}, "PT120S"},
		// Video 0 to 116 s; audio of 3 s segments, 3 to 120 s.
		{"segments of another length start later and end later",
			[]track{video("p0", "v0", nos(1, 58)), audio("p0", "a0", nos(2, 40)).every(3)}, "PT120S"},
		// Audio 0 to 117 s; video 2 to 120 s.
		{"segments of another length start earlier and end earlier",
			[]track{video("p0", "v0", nos(2, 60)), audio("p0", "a0", nos(1, 39)).every(3)}, "PT120S"},
		// The origin puts v1 0.1 s before v0 (its presentationTimeOffset), so
		// v1's segments from 2 to 120 s lie from 1.9 to 119.9 s beside v0's.
		{"two Representations of one AdaptationSet, one later at both ends",
			[]track{video("p0", "v0", nos(1, 59)), video("p0", "v1", nos(2, 60))}, "PT119.9S"},
		// Text is on the Period's timeline too, but the Period neither
		// starts with text that comes before the audio and video nor ends
		// with text that runs past them: both are theirs.
		{"text ends later",
			[]track{video("p0", "v0", nos(1, 9)), audio("p0", "a0", nos(1, 9)), text("p0", "t0", nos(1, 12))}, "PT18S"},
		{"text starts earlier",
			[]track{video("p0", "v0", nos(3, 9)), audio("p0", "a0", nos(3, 9)), text("p0", "t0", nos(1, 9))}, "PT14S"},
		{"text starts later and ends later",
			[]track{video("p0", "v0", nos(1, 9)), audio("p0", "a0", nos(1, 9)), text("p0", "t0", nos(4, 12))}, "PT18S"},
		{"text alone",
			[]track{text("p0", "t0", nos(3, 9))}, "PT14S"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			snap := publish(t, index.PublishImmediately, at(t0, tc.tracks...)...)
			got := serve(t, origin, snap, holeConfig(ModeVOD))
			if got.duration != tc.want {
				t.Errorf("mediaPresentationDuration = %q, want %s:\n%s", got.duration, tc.want, got.raw)
			}
		})
	}
}

// The periods of a VOD are laid out one after another, each as long as what
// it lists lasts, so the next one starts after the latest end too.
func TestServedVODPeriodsFollowTheLatestEnd(t *testing.T) {
	origin := goldenOrigin("dynamic", goldenPeriod("p0", ` start="PT0S"`), goldenPeriod("p0.r1", ` start="PT4S"`))
	// p0: audio 0 to 8 s, video 2 to 10 s. p0.r1: 10 s of both.
	tracks := at(t0, video("p0", "v0", nos(2, 5)), audio("p0", "a0", nos(1, 4)))
	tracks = append(tracks, at(t0+10, video("p0.r1", "v0", nos(1, 5)), audio("p0.r1", "a0", nos(1, 5)))...)
	got := serve(t, origin, publish(t, index.PublishImmediately, tracks...), holeConfig(ModeVOD))
	if len(got.periods) != 2 || got.periods[1].start != "PT10S" {
		t.Errorf("periods = %+v, want the second to start at PT10S:\n%s", got.periods, got.raw)
	}
	if got.duration != "PT20S" {
		t.Errorf("mediaPresentationDuration = %q, want PT20S:\n%s", got.duration, got.raw)
	}
}

// A static manifest cut at a hole says how long what it lists lasts by the
// same measure, for the Period and for the presentation alike.
func TestServedStaticCutLengthRunsToTheLatestEnd(t *testing.T) {
	origin := goldenOrigin("static", goldenPeriod("p0", ` start="PT0S" duration="PT40S"`))
	// Video 0 to 6 s, then a hole. Audio of 4 s segments from its second:
	// the one that starts before the cut runs from 4 to 8 s.
	snap := publish(t, index.PublishImmediately, at(t0,
		video("p0", "v0", nos(1, 3, 7, 9)), audio("p0", "a0", nos(2, 9)).every(4))...)
	got := serve(t, origin, snap, holeConfig(ModeStatic))
	got.lists(t, "p0/v0", 1, 2, 3)
	got.lists(t, "p0/a0", 2)
	if got.duration != "PT8S" || got.periods[0].duration != "PT8S" {
		t.Errorf("mediaPresentationDuration = %q, Period duration = %q, want PT8S for both:\n%s",
			got.duration, got.periods[0].duration, got.raw)
	}
}
