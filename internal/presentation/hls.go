package presentation

import (
	"math"

	"github.com/a840817a/sluice/internal/gwurl"
	"github.com/a840817a/sluice/internal/hlsdesc"
	"github.com/a840817a/sluice/internal/hlsout"
	"github.com/a840817a/sluice/internal/index"
)

// Master renders ch's HLS multivariant playlist. A live channel's lists every
// audio and subtitle track, because one with nothing stored yet may be
// stored later, and of its variants those liveVariants keeps. A VOD stores
// nothing more, so its master lists only some of them (vodHLSTracks).
func (g *Generator) Master(ch Channel) ([]byte, error) {
	if err := servesMaster(ch); err != nil {
		return nil, err
	}
	variants, renditions, subtitles := ch.Tracks.Variants, ch.Tracks.Renditions, ch.Tracks.Subtitles
	if ch.VOD {
		variants, renditions, subtitles = vodHLSTracks(ch, ch.Index.Snapshot())
		if len(variants) == 0 {
			return nil, notServed("channel has no stored video to serve as HLS")
		}
	} else {
		variants = liveVariants(variants, ch.Index.Snapshot())
	}
	return hlsout.Master(variants, hlsout.MasterOptions{
		GatewayBaseURL:      g.baseURL,
		ChannelID:           ch.ID,
		IndependentSegments: ch.Tracks.IndependentSegments,
		Renditions:          renditions,
		Subtitles:           subtitles,
	}), nil
}

// liveVariants is the variants a live master lists: those with a published
// segment in snap, and all of them while none has one. Variants are
// alternatives of one another, and a player does not read the master again:
// one that picks a variant with an empty media playlist has nothing to play
// (Shaka 5.3.7 fails on the master), while the others play. A variant
// stored later is listed for the players that load from then on.
func liveVariants(variants []hlsdesc.Variant, snap index.Snapshot) []hlsdesc.Variant {
	published := storedRepIDs(snap)
	var stored []hlsdesc.Variant
	for _, v := range variants {
		if published[v.RepID] {
			stored = append(stored, v)
		}
	}
	if len(stored) == 0 {
		return variants
	}
	return stored
}

// vodHLSTracks is the tracks the master of a VOD lists: those with a stored
// segment (storedTracks), as the media playlist of another is empty for good,
// without the variants too short to offer (offeredVariants). The order counts:
// offeredVariants keeps every variant when all are short, and one with nothing
// stored, which is never short, would stand in for them.
func vodHLSTracks(ch Channel, snap index.Snapshot) ([]hlsdesc.Variant, []hlsdesc.Rendition, []hlsdesc.Subtitle) {
	variants, renditions, subtitles := storedTracks(ch.Tracks, snap)
	return offeredVariants(ch, snap, variants), renditions, subtitles
}

// storedTracks is the tracks of tr that have a published segment in snap,
// for a playlist over a channel that stores nothing more. A variant names no
// audio or subtitle group that is left without a track.
func storedTracks(tr Tracks, snap index.Snapshot) ([]hlsdesc.Variant, []hlsdesc.Rendition, []hlsdesc.Subtitle) {
	published := storedRepIDs(snap)
	var renditions []hlsdesc.Rendition
	var subtitles []hlsdesc.Subtitle
	audioGroups, subtitleGroups := map[string]bool{}, map[string]bool{}
	for _, r := range tr.Renditions {
		if published[r.RepID] {
			renditions = append(renditions, r)
			audioGroups[r.GroupID] = true
		}
	}
	for _, s := range tr.Subtitles {
		if published[s.RepID] {
			subtitles = append(subtitles, s)
			subtitleGroups[s.GroupID] = true
		}
	}
	var variants []hlsdesc.Variant
	for _, v := range tr.Variants {
		if !published[v.RepID] {
			continue
		}
		if !audioGroups[v.AudioGroup] {
			v.AudioGroup = ""
		}
		if !subtitleGroups[v.SubtitleGroup] {
			v.SubtitleGroup = ""
		}
		variants = append(variants, v)
	}
	return variants, renditions, subtitles
}

// Media renders the HLS media playlist of ch's representation repID.
//
// The advertised target duration never shrinks between reloads of the same
// playlist, so the Generator remembers the largest it has advertised for each
// channel and representation.
func (g *Generator) Media(ch Channel, repID string) ([]byte, error) {
	if !ch.Tracks.ServesHLS {
		return nil, notServed("channel cannot be served as HLS")
	}
	if !ch.Tracks.KnownRep(repID) {
		// net/http's NotFound text, which this answer has always carried.
		return nil, notServed("404 page not found")
	}

	periods := ch.Index.Timeline(repID, ch.PeriodDocOrder())
	var segs []index.SegmentState
	for _, p := range periods {
		segs = append(segs, p.Segments...)
	}
	targetDur := g.targetDuration.Get(ch.ID+"/"+repID, segs)

	return hlsout.Media(periods, hlsout.MediaOptions{
		GatewayBaseURL: g.baseURL,
		ChannelID:      ch.ID,
		RepID:          repID,
		VOD:            ch.VOD,
		TargetDuration: targetDur,
		WindowSegments: windowSegments(g.window.Depth.Seconds(), targetDur, ch.KeepAll || ch.VOD),
		// Segments kept encrypted on disk are advertised with a key URI
		// pointing at this gateway's proxy. Decrypt-on-ingest channels store
		// cleartext and carry no key material, so nothing is emitted for them.
		KeyProxyBase: keyProxyURL(g.baseURL, ch.ID),
		URLVersion:   ch.URLVersion,
	}), nil
}

// windowSegments converts the configured sliding-window depth into a segment
// count. Returns 0 (no cap) when the channel keeps its full history.
func windowSegments(depthSec float64, targetDur int, keepAll bool) int {
	if keepAll || depthSec <= 0 || targetDur <= 0 {
		return 0
	}
	n := int(math.Ceil(depthSec / float64(targetDur)))
	// RFC 8216 §6.2.2 requires a live playlist to hold at least three segments.
	if n < 3 {
		n = 3
	}
	return n
}

// keyProxyURL returns the base URL of a channel's AES-128 key proxy.
//
// A thin wrapper over gwurl so that urls_test.go's byte-exact cases — including
// the trailing-slash ones — keep guarding the shape from this side.
func keyProxyURL(baseURL, channelID string) string {
	return gwurl.KeyProxyBaseURL(baseURL, channelID)
}
