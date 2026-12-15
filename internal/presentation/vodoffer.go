package presentation

import (
	"slices"

	"github.com/a840817a/sluice/internal/hlsdesc"
	"github.com/a840817a/sluice/internal/index"
)

// shortQuality is how many seconds of a period a video Representation may
// miss, at its start or at its end, and still be offered by a VOD. A player
// stalls for good at the end of one that misses more than it buffers ahead,
// and 10 s is what Shaka Player buffers by default; with less it plays on to
// the end of the VOD over the last picture.
const shortQuality = 10.0

// shortVideo is the video Representations of a DASH channel's VOD, period by
// period, that the outputs leave out because they miss more than shortQuality
// at the start or the end of what the period's video covers. Nobody has to
// choose one to meet it: a player picks the quality by itself, and one that
// ends early stalls it, while one that starts late makes it skip there.
//
// None is left out of a period in which no other covers all of it, or where
// one carries no timing and so does not say what it covers. An audio
// Representation that is short is offered: only who picks it is affected
// (vodUneven says so). An HLS source's VOD offers everything.
func shortVideo(ch Channel, snap index.Snapshot) map[index.RepRef]bool {
	if !ch.VOD || ch.IsHLSSource {
		return nil
	}
	type cover struct {
		ref        index.RepRef
		start, end float64
	}
	periods := make(map[string][]cover)
	untimed := make(map[string]bool)
	snap.ForEachRep(func(ref index.RepRef, published []index.SegmentState) {
		if ref.MediaType != index.MediaVideo || len(published) == 0 {
			return
		}
		if slices.ContainsFunc(published, func(s index.SegmentState) bool { return s.Timescale == 0 }) {
			untimed[ref.PeriodID] = true
			return
		}
		periods[ref.PeriodID] = append(periods[ref.PeriodID], cover{ref, published[0].StartSec(), published[len(published)-1].EndSec()})
	})

	out := make(map[index.RepRef]bool)
	for id, reps := range periods {
		if untimed[id] {
			continue
		}
		start, end := reps[0].start, reps[0].end
		for _, r := range reps {
			start, end = min(start, r.start), max(end, r.end)
		}
		var short []index.RepRef
		for _, r := range reps {
			if r.start-start > shortQuality || end-r.end > shortQuality {
				short = append(short, r.ref)
			}
		}
		if len(short) == len(reps) {
			continue
		}
		for _, ref := range short {
			out[ref] = true
		}
	}
	return out
}

// offered is snap as the DASH manifest of ch lists it: without the video
// Representations that are too short to offer (shortVideo). What is stored of
// them stays in local.* and in an Export.
func offered(ch Channel, snap index.Snapshot) index.Snapshot {
	return snap.Without(shortVideo(ch, snap))
}

// offeredVariants is variants without those whose Representation is too
// short to offer in any period (shortVideo): a media playlist runs through
// every period, so one left out of a period would play out of step with the
// audio in the next. All of them are kept when that would leave none.
func offeredVariants(ch Channel, snap index.Snapshot, variants []hlsdesc.Variant) []hlsdesc.Variant {
	short := make(map[string]bool)
	for ref := range shortVideo(ch, snap) {
		short[ref.RepID] = true
	}
	kept := slices.DeleteFunc(slices.Clone(variants), func(v hlsdesc.Variant) bool { return short[v.RepID] })
	if len(kept) == 0 {
		return variants
	}
	return kept
}
