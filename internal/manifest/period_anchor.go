package manifest

import (
	"math"
	"slices"
)

// The Representations of a Period are one stream, so they share one Period
// anchor (CONTEXT.md): a moment on the Period's own timeline, where the
// origin's offsets put each Representation's media, at which the Period a
// manifest describes starts. This file is the one place that says where it
// lies and how long what is listed lasts from it, for the manifests the
// gateway serves and for local.mpd.
//
// Audio and video set it, and the length. A Following Representation (text,
// or a track made for trick mode) does not move the anchor or lengthen the
// Period, as it does not move a cut, unless the Period lists nothing else:
// what it says before the anchor is not presented. An offset cannot be
// negative, so the anchor is never earlier than the origin's offsets allow
// (servedList.floor).

// firstStart is where the Period that lists describe starts by its first
// segments: where the earliest first segment of its audio and video lies, so
// that a Representation whose first segment is later starts that much into the
// Period, beside the media of its time. An anchor that followed each
// Representation's own first segment instead presented two tracks apart by
// whatever their first segments differed by. It reports false when none has
// timing.
//
// A served manifest is anchored here. It differs from earliestStart only where
// media time goes back inside the Period (an HLS discontinuity keeps the
// Period), and is kept apart from it for that case alone: the output there is
// as it always was, and what a player makes of either is not known.
func firstStart(lists []servedList) (float64, bool) {
	return periodStart(lists, servedList.first)
}

// earliestStart is where the earliest of all the media of lists lies: where
// local.mpd is anchored, and what the length of a Period counts from. See
// firstStart.
func earliestStart(lists []servedList) (float64, bool) {
	return periodStart(lists, func(list servedList) (float64, bool) {
		at, found := 0.0, false
		for _, seg := range list.segs {
			if seg.Timescale == 0 || seg.EndPTS == 0 {
				continue
			}
			if s := seg.StartSec() - list.offset; !found || s < at {
				at, found = s, true
			}
		}
		return at, found
	})
}

// periodStart is the earliest of what from says of lists: of those that do not
// follow, or of the Following Representations where they say nothing. Each
// counts from its floor, for media before it is not presented.
func periodStart(lists []servedList, from func(servedList) (float64, bool)) (float64, bool) {
	for _, follows := range []bool{false, true} {
		start, found := 0.0, false
		for _, list := range lists {
			if list.follows != follows {
				continue
			}
			if at, ok := from(list); ok {
				if at = max(at, list.floor); !found || at < start {
					start, found = at, true
				}
			}
		}
		if found {
			return start, true
		}
	}
	return 0, false
}

// setFloor gives lists, the Representations of one Period, their floor: the
// earliest moment the Period can be anchored at with no offset below zero,
// which is where the Representation with the smallest origin offset has its
// media time 0.
func setFloor(lists []servedList) {
	floor := math.Inf(-1)
	for _, list := range lists {
		if _, ok := list.first(); ok {
			floor = max(floor, -list.offset)
		}
	}
	for i := range lists {
		lists[i].floor = floor
	}
}

// first is where the first segment of the list lies on the Period's timeline.
func (l servedList) first() (float64, bool) {
	if len(l.segs) == 0 || l.segs[0].Timescale == 0 {
		return 0, false
	}
	return l.segs[0].StartSec() - l.offset, true
}

// ptsAt is the media time of the list, in its own timescale, at the moment at
// of the Period's timeline: the presentationTimeOffset that anchors the Period
// there. It is counted back from the first segment, so that a Representation
// that starts at the anchor keeps that segment's start to the tick.
func (l servedList) ptsAt(at float64) int64 {
	first, ok := l.first()
	if !ok {
		return 0
	}
	seg := l.segs[0]
	return seg.StartPTS - int64(math.Round((first-at)*float64(seg.Timescale)))
}

// measured is the lists a length is measured over, as the anchor is taken
// (periodStart): those that do not follow, or all of lists where they say
// nothing. A following track is published up to the last segment that starts
// before the Period ends, and that one can run past the end.
func measured(lists []servedList) []servedList {
	leading := slices.DeleteFunc(slices.Clone(lists), func(l servedList) bool { return l.follows })
	if _, ok := earliestStart(leading); ok {
		return leading
	}
	return lists
}

// lengthOf is how long, in seconds, what lists hold lasts, or 0 if none has
// timing: from where their media starts (earliestStart) to the latest end of
// the media of those measured.
//
// It is a span and not the latest end alone, because the timestamps of a live
// stream are large: its latest end alone would be decades. It is measured on
// one timeline, the one the origin's offsets put every Representation on,
// because the Representations are presented on one: measured per timescale,
// a track that both started and ended later than the others was cut short.
// The span is counted in the ticks of the Representation that ends it, so
// that tracks that start together give what that track's own segments span.
func lengthOf(lists []servedList) float64 {
	lists = measured(lists)
	begin, ok := earliestStart(lists)
	if !ok {
		return 0
	}
	var longest float64
	for _, list := range lists {
		for _, seg := range list.segs {
			if seg.Timescale == 0 || seg.EndPTS == 0 {
				continue
			}
			from := int64(math.Round((begin + list.offset) * float64(seg.Timescale)))
			longest = max(longest, float64(seg.EndPTS-from)/float64(seg.Timescale))
		}
	}
	return longest
}

// latestEnd is where the last of the media of the lists measured ends on the
// Period's timeline. From earliestStart to it is how long local.mpd says a
// Period lasts: what lengthOf says, less its rounding to ticks, which with
// text of 1000 ticks a second is up to half a millisecond.
func latestEnd(lists []servedList) float64 {
	end := math.Inf(-1)
	for _, list := range measured(lists) {
		for _, seg := range list.segs {
			end = max(end, seg.EndSec()-list.offset)
		}
	}
	return end
}
