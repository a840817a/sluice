package presentation

import (
	"fmt"

	"github.com/a840817a/sluice/internal/index"
	"github.com/a840817a/sluice/internal/manifest"
	imdp "github.com/a840817a/sluice/internal/mpd"
)

// VODPlaybackWarnings is what an operator should know about what a VOD
// channel plays of its source: where a hole ends playback short of what is
// stored (VODCuts), then the periods its DASH manifest plays nothing of
// (vodUnplayed), then where its tracks do not cover the same time
// (vodUneven), then the Representations it does not offer because nothing of
// them is stored (vodUnstored). It is empty for a channel that is not VOD.
func (g *Generator) VODPlaybackWarnings(ch Channel, snap index.Snapshot) []string {
	lines := append(g.VODCuts(ch, snap), g.vodUnplayed(ch, snap)...)
	return append(append(lines, vodUneven(ch, snap)...), vodUnstored(ch, snap)...)
}

// vodUnplayed names, one line each, the periods of a VOD channel that
// manifest.ServedVODUnplayed returns over the input Generator.DASH uses.
func (g *Generator) vodUnplayed(ch Channel, snap index.Snapshot) []string {
	if !ch.VOD {
		return nil
	}
	p, cfg, err := g.dashInput(ch, snap)
	if err != nil || p == nil {
		return nil
	}
	var lines []string
	for _, periodID := range manifest.ServedVODUnplayed(p, offered(ch, snap), cfg) {
		lines = append(lines, fmt.Sprintf("DASH manifest plays nothing of period %q: the offsets the source declared put all the audio and video it lists before the period's start", periodID))
	}
	return lines
}

// vodUnstored names, one line each, the Representations the source of a VOD
// channel declared of which snap has no stored segment in any period: a
// DASH source's from the MPD the channel serves from, which already leaves
// out what a decrypt channel refused, and an HLS source's variants, audio
// renditions and subtitles. The VOD's DASH manifest and HLS master playlist
// leave such a Representation out (manifest.Generate, Generator.Master), so
// without the line nothing says the source had it.
//
// A Representation is known by its id here, as the HLS output knows it: one
// stored in some period and missing from another is not named.
func vodUnstored(ch Channel, snap index.Snapshot) []string {
	if !ch.VOD {
		return nil
	}
	stored := storedRepIDs(snap)
	snap.ForEachRep(func(ref index.RepRef, _ []index.SegmentState) {
		// Stored and not served is vodUneven's to say.
		if len(snap.Withheld(ref.PeriodID, ref.ASID, ref.RepID)) > 0 {
			stored[ref.RepID] = true
		}
	})
	var lines []string
	name := func(mediaType, repID, detail string) {
		if stored[repID] {
			return
		}
		stored[repID] = true // named once, however many periods declare it
		if detail != "" {
			detail = " (" + detail + ")"
		}
		lines = append(lines, fmt.Sprintf("%s Representation %q%s has no stored segment: the VOD does not offer it",
			mediaType, repID, detail))
	}
	size := func(width, height uint64) string {
		if width == 0 || height == 0 {
			return ""
		}
		return fmt.Sprintf("%dx%d", width, height)
	}

	if ch.IsHLSSource {
		for _, v := range ch.Tracks.Variants {
			name(index.MediaVideo, v.RepID, size(uint64(v.Width), uint64(v.Height)))
		}
		for _, r := range ch.Tracks.Renditions {
			name(index.MediaAudio, r.RepID, r.Language)
		}
		for _, s := range ch.Tracks.Subtitles {
			name(index.MediaText, s.RepID, s.Language)
		}
		return lines
	}
	if ch.ParsedMPD == nil {
		return nil
	}
	for _, period := range ch.ParsedMPD.Periods {
		for _, as := range period.AdaptationSets {
			for _, rep := range as.Representations {
				detail := as.Lang
				if as.MediaType == imdp.MediaVideo {
					detail = size(rep.Width, rep.Height)
				}
				name(string(as.MediaType), rep.ID, detail)
			}
		}
	}
	return lines
}

// storedRepIDs is the ids of the Representations snap has a published
// segment of, in any period.
func storedRepIDs(snap index.Snapshot) map[string]bool {
	stored := map[string]bool{}
	snap.ForEachRep(func(ref index.RepRef, segs []index.SegmentState) {
		if len(segs) > 0 {
			stored[ref.RepID] = true
		}
	})
	return stored
}
