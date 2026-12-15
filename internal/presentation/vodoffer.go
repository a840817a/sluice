package presentation

import (
	"slices"

	"github.com/a840817a/sluice/internal/hlsdesc"
	"github.com/a840817a/sluice/internal/index"
	"github.com/a840817a/sluice/internal/manifest"
)

// shortQuality is how many seconds of a period a video Representation may
// miss, at its start or at its end, and still be offered by a VOD. A player
// stalls for good at the end of one that misses more than it buffers ahead,
// and 10 s is what Shaka Player buffers by default; with less it plays on to
// the end of the VOD over the last picture.
const shortQuality = 10.0

// shortAlternatives is the Representations of a channel's VOD, period by
// period, that a player picks by itself and that miss more than shortQuality
// at the start or the end of what their alternatives cover. Nobody has to
// choose one to meet it: one that ends early stalls the player, and one that
// starts late makes it skip there. The DASH manifest leaves them out.
//
// The alternatives of a video Representation are all the video of its period,
// those of an audio one the others of its AdaptationSet. For an HLS source
// that is the set its DASH manifest lists it in (manifest.HLSAudioSets), the
// same audio in other qualities: the index keeps all its audio under one ID.
// The HLS master still offers an audio rendition left out of DASH.
//
// None is left out where no alternative covers all of it, or where one
// carries no timing and so does not say what it covers. An audio track that
// is short and has an AdaptationSet of its own is offered: only who picks it
// is affected (vodUneven says so). The VOD of an HLS source in MPEG-TS offers
// everything: the times of its tracks do not tell where they are beside one
// another.
func shortAlternatives(ch Channel, snap index.Snapshot) map[index.RepRef]bool {
	if !ch.VOD || ch.IsHLSSource && servesDASH(ch) != nil {
		return nil
	}
	type group struct {
		period, asID string // asID is empty for the video
		hlsSet       int    // of the sets of an HLS source's audio
	}
	hlsSets := make(map[string]int) // by Representation
	if ch.IsHLSSource {
		for i, set := range manifest.HLSAudioSets(ch.Tracks.Variants, ch.Tracks.Renditions) {
			for _, r := range set {
				hlsSets[r.RepID] = i
			}
		}
	}
	type cover struct {
		ref        index.RepRef
		start, end float64
	}
	groups := make(map[group][]cover)
	untimed := make(map[group]bool)
	snap.ForEachRep(func(ref index.RepRef, published []index.SegmentState) {
		g := group{period: ref.PeriodID}
		switch ref.MediaType {
		case index.MediaVideo:
		case index.MediaAudio:
			g.asID, g.hlsSet = ref.ASID, hlsSets[ref.RepID]
		default:
			return
		}
		if len(published) == 0 {
			return
		}
		if slices.ContainsFunc(published, func(s index.SegmentState) bool { return s.Timescale == 0 }) {
			untimed[g] = true
			return
		}
		groups[g] = append(groups[g], cover{ref, published[0].StartSec(), published[len(published)-1].EndSec()})
	})

	out := make(map[index.RepRef]bool)
	for g, reps := range groups {
		if untimed[g] {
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

// offered is snap as the DASH manifest of ch lists it: without the
// Representations too short to offer (shortAlternatives). What is stored of
// them stays in local.* and in an Export.
func offered(ch Channel, snap index.Snapshot) index.Snapshot {
	return snap.Without(shortAlternatives(ch, snap))
}

// offeredVariants is variants without those whose Representation is too
// short to offer in any period (shortAlternatives): a media playlist runs through
// every period, so one left out of a period would play out of step with the
// audio in the next. All of them are kept when that would leave none.
func offeredVariants(ch Channel, snap index.Snapshot, variants []hlsdesc.Variant) []hlsdesc.Variant {
	short := make(map[string]bool)
	for ref := range shortAlternatives(ch, snap) {
		if ref.MediaType == index.MediaVideo {
			short[ref.RepID] = true
		}
	}
	kept := slices.DeleteFunc(slices.Clone(variants), func(v hlsdesc.Variant) bool { return short[v.RepID] })
	if len(kept) == 0 {
		return variants
	}
	return kept
}
