package presentation

import (
	"slices"

	"github.com/a840817a/sluice/internal/hlsdesc"
	"github.com/a840817a/sluice/internal/index"
	"github.com/a840817a/sluice/internal/manifest"
	imdp "github.com/a840817a/sluice/internal/mpd"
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
// The alternatives of a video Representation are all the video of its period
// that a player plays (one made for fast forward and rewind is an alternative
// of none), those of an audio one the others of its AdaptationSet. For an HLS source
// that is the set its DASH manifest lists it in (manifest.HLSAudioSets), the
// same audio in other qualities: the index keeps all its audio under one ID.
// The HLS master still offers an audio rendition left out of DASH.
//
// None is left out where no alternative covers all of it, or where what one
// covers is unclear (index.Coverage), as that of every MPEG-TS track is. An
// audio track that is short and has an AdaptationSet of its own is offered:
// only who picks it is affected (vodUneven says so).
func shortAlternatives(ch Channel, snap index.Snapshot) map[index.RepRef]bool {
	if !ch.VOD {
		return nil
	}
	type group struct {
		period, asID string // asID is empty for the video
		hlsSet       int    // of the sets of an HLS source's audio
	}
	trick := trickModeReps(ch.ParsedMPD)
	hlsSets := make(map[string]int) // by Representation
	if ch.IsHLSSource {
		for i, set := range manifest.HLSAudioSets(ch.Tracks.Variants, ch.Tracks.Renditions) {
			for _, r := range set {
				hlsSets[r.RepID] = i
			}
		}
	}
	type member struct {
		ref    index.RepRef
		covers index.Coverage
	}
	groups := make(map[group][]member)
	snap.ForEachRep(func(ref index.RepRef, published []index.SegmentState) {
		g := group{period: ref.PeriodID}
		switch ref.MediaType {
		case index.MediaVideo:
			if trick[repKey{ref.PeriodID, ref.ASID, ref.RepID}] {
				return
			}
		case index.MediaAudio:
			g.asID, g.hlsSet = ref.ASID, hlsSets[ref.RepID]
		default:
			return
		}
		if covers := index.CoverageOf(published); covers.Stored {
			groups[g] = append(groups[g], member{ref, covers})
		}
	})

	out := make(map[index.RepRef]bool)
	for _, reps := range groups {
		var all index.Coverage
		for _, r := range reps {
			all = all.With(r.covers)
		}
		if all.Unclear {
			continue
		}
		var short []index.RepRef
		for _, r := range reps {
			if r.covers.Start-all.Start > shortQuality || all.End-r.covers.End > shortQuality {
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

// repKey names one Representation of a DASH source.
type repKey struct{ periodID, asID, repID string }

// trickModeReps is the Representations of p made for fast forward and rewind
// only (ParsedAdaptationSet.TrickMode); none for a nil p.
func trickModeReps(p *imdp.ParsedMPD) map[repKey]bool {
	out := make(map[repKey]bool)
	if p == nil {
		return out
	}
	for _, period := range p.Periods {
		for _, as := range period.AdaptationSets {
			for _, rep := range as.Representations {
				if as.TrickMode(rep) {
					out[repKey{period.ID, as.ID, rep.ID}] = true
				}
			}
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
