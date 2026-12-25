package index

import "slices"

// CommonStart is what the audio and the video of a Period hold of their
// Common start (CONTEXT.md), as CommonStartOf found it.
type CommonStart struct {
	// At is the later of the seconds at which the tracks that hold a segment
	// start. A track starts where the earliest first segment of its
	// Representations does, as Coverage.Start has it. It is 0 when no track
	// holds a segment.
	At float64
	// From says of each track, in the order given, whether one of its
	// Representations holds a segment that lies mostly after At
	// (SegmentState.MostlyFrom).
	From []bool
}

// CommonStartOf reads the Common start of tracks. Each track is the audio or
// the video of a Period, given as the segments of each of its
// Representations, sorted by SegNo. StartSec and EndSec return 0 for a
// segment without timing (Timescale 0); CommonStartOf takes those values as
// it takes any other segment's.
func CommonStartOf(tracks ...[][]SegmentState) CommonStart {
	c := CommonStart{From: make([]bool, len(tracks))}
	stored := false
	for _, reps := range tracks {
		first, holds := 0.0, false
		for _, segs := range reps {
			if len(segs) > 0 && (!holds || segs[0].StartSec() < first) {
				first, holds = segs[0].StartSec(), true
			}
		}
		if holds && (!stored || first > c.At) {
			c.At, stored = first, true
		}
	}
	for i, reps := range tracks {
		c.From[i] = slices.ContainsFunc(reps, func(segs []SegmentState) bool {
			return slices.ContainsFunc(segs, func(s SegmentState) bool { return s.MostlyFrom(c.At) })
		})
	}
	return c
}

// Reached reports whether From is true of every track.
func (c CommonStart) Reached() bool { return !slices.Contains(c.From, false) }
