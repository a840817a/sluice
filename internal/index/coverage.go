package index

import "github.com/a840817a/sluice/internal/store"

// Coverage is the time of a Period that a Representation holds media for, or
// several together (CONTEXT.md). It is what decides where a finished
// recording starts and ends (PublishFinished), and which tracks of a VOD are
// too short to offer or worth a warning. The zero value covers nothing.
type Coverage struct {
	// Stored is whether there is any media at all.
	Stored bool
	// Start and End are the earliest start and the latest end, in seconds.
	// They mean nothing beside another Representation's when Unclear.
	Start, End float64
	// Unclear: the media does not say where it is. A segment has no timing
	// or none of its own (placed), or the time goes back.
	Unclear bool
}

// CoverageOf is what segs, the segments of one Representation sorted by
// SegNo, cover. A hole in them does not shorten it.
func CoverageOf(segs []SegmentState) Coverage {
	if len(segs) == 0 {
		return Coverage{}
	}
	c := Coverage{Stored: true, Start: segs[0].StartSec(), End: segs[len(segs)-1].EndSec()}
	for i, seg := range segs {
		if !placed(seg) || i > 0 && seg.StartSec() < segs[i-1].StartSec() {
			c.Unclear = true
		}
	}
	return c
}

// With is what c and o cover together. It is unclear if either is.
func (c Coverage) With(o Coverage) Coverage {
	switch {
	case !c.Stored:
		return o
	case !o.Stored:
		return c
	}
	return Coverage{Stored: true, Start: min(c.Start, o.Start), End: max(c.End, o.End), Unclear: c.Unclear || o.Unclear}
}

// placed reports whether seg says where it is beside the other tracks: its
// start time is in its own bytes. The gateway counts the time of an MPEG-TS or
// WebVTT segment up from the playlist durations of its own track, so two such
// tracks that were not met at the same moment do not agree.
func placed(seg SegmentState) bool {
	return seg.Timescale != 0 && store.FormatOfPath(seg.Path).TimedByContainer()
}
