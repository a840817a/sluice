package presentation

import (
	"slices"
	"strings"

	gompeg "github.com/unki2aut/go-mpd"

	"github.com/a840817a/sluice/internal/hlsdesc"
	"github.com/a840817a/sluice/internal/hlsingest"
	"github.com/a840817a/sluice/internal/index"
	imdp "github.com/a840817a/sluice/internal/mpd"
)

// describeHLSTracks lays out the tracks of an HLS source as the parsed MPD
// manifest.Generate reads: the other direction of TracksFromMPD.
//
// An HLS source has no MPD, but what Generate needs of one is either known
// from the master playlist (representation IDs, bandwidth, codecs, resolution)
// or already in the segment index (timing). The description carries only the
// tracks: which output mode the manifest takes, its update period and window,
// and when a live one began come from GeneratorConfig, and the timeline from
// the index.
//
// Demuxed audio renditions become AdaptationSets of their own (hlsAudioSets).
//
// initCodecs names the codecs of the init segment stored at a path, as a
// comma-separated CODECS list, or "" when it cannot. It fills in what the
// playlists did not say: a media playlist given without its master playlist
// has no CODECS, and a Representation without @codecs is one no player can
// choose.
//
// Only fMP4 sources can be published this way (Tracks.ServesDASH); callers
// gate on that before calling.
//
// Returns nil when no variant has any published segment, since a presentation
// with nothing in it is not worth serving.
func describeHLSTracks(t Tracks, snap index.Snapshot, initCodecs func(initPath string) string) *imdp.ParsedMPD {
	if len(t.Variants) == 0 {
		return nil
	}

	p := &imdp.ParsedMPD{}

	// When audio is demuxed, a variant's CODECS lists both the video and audio
	// codecs; the video AdaptationSet should advertise only the video part, and
	// the audio AdaptationSets the audio part.
	demuxed := len(t.Renditions) > 0
	audioSets := hlsAudioSets(t.Variants, t.Renditions)

	for _, periodID := range snap.PeriodIDs(nil) {
		var sets []*imdp.ParsedAdaptationSet

		vas := &imdp.ParsedAdaptationSet{
			ID:        hlsingest.VideoASID,
			MediaType: imdp.MediaVideo,
			MimeType:  "video/mp4",
		}
		for _, v := range t.Variants {
			if !hasTimedSegments(snap, periodID, hlsingest.VideoASID, v.RepID) {
				continue // nothing published for this representation yet
			}
			codecs := v.Codecs
			if codecs == "" {
				codecs = codecsFromInit(initCodecs, snap, periodID, hlsingest.VideoASID, v.RepID)
			}
			if demuxed {
				codecs = videoCodecs(codecs)
			}
			vas.Representations = append(vas.Representations, &imdp.ParsedRepresentation{
				ID:        v.RepID,
				Bandwidth: v.Bandwidth,
				Codecs:    codecs,
				Width:     uint64(v.Width),
				Height:    uint64(v.Height),
				MimeType:  "video/mp4",
			})
		}
		if len(vas.Representations) > 0 {
			sets = append(sets, vas)
		}

		if demuxed {
			for _, set := range audioSets {
				// The sets share the ID the index keys them by: a segment is
				// looked up by it and its Representation's ID together.
				aas := &imdp.ParsedAdaptationSet{
					ID:        hlsingest.AudioASID,
					MediaType: imdp.MediaAudio,
					MimeType:  "audio/mp4",
					Lang:      set[0].Language,
					// The renditions of one set state the same CHANNELS.
					ChannelConfigurations: channelsToDASH(set[0].Channels),
				}
				if name := set[0].Name; name != "" {
					aas.Labels = []imdp.Label{{Text: name}}
				}
				if slices.ContainsFunc(set, isDefault) {
					scheme, value := roleScheme, "main"
					aas.Roles = []*gompeg.Descriptor{{SchemeIDURI: &scheme, Value: &value}}
				}
				for _, a := range set {
					if !hasTimedSegments(snap, periodID, hlsingest.AudioASID, a.RepID) {
						continue
					}
					// HLS names a demuxed audio track's codec only in the
					// CODECS of the variants that play its group, so it is
					// taken from there, or else from the rendition's own init.
					codecs := audioCodecsFrom(t.Variants, a.GroupID)
					if codecs == "" {
						codecs = filterCodecs(codecsFromInit(initCodecs, snap, periodID, hlsingest.AudioASID, a.RepID), false)
					}
					if codecs == "" {
						codecs = "mp4a.40.2" // sensible default: AAC-LC
					}
					aas.Representations = append(aas.Representations, &imdp.ParsedRepresentation{
						ID:       a.RepID,
						Codecs:   codecs,
						MimeType: "audio/mp4",
					})
				}
				if len(aas.Representations) > 0 {
					sets = append(sets, aas)
				}
			}
		}

		if len(sets) > 0 {
			p.Periods = append(p.Periods, &imdp.ParsedPeriod{
				ID:             periodID,
				AdaptationSets: sets,
			})
		}
	}

	if len(p.Periods) == 0 {
		return nil
	}
	return p
}

// codecsFromInit names the codecs of a representation's init in periodID, or
// "" when no published segment names an init.
func codecsFromInit(initCodecs func(string) string, snap index.Snapshot, periodID, asID, repID string) string {
	for _, s := range snap.Published(periodID, asID, repID) {
		if s.InitPath != "" {
			return initCodecs(s.InitPath)
		}
	}
	return ""
}

// hasTimedSegments reports whether a representation has a published segment
// the index recorded a timescale for, which Generate needs to write its
// timeline.
func hasTimedSegments(snap index.Snapshot, periodID, asID, repID string) bool {
	for _, s := range snap.Published(periodID, asID, repID) {
		if s.Timescale > 0 {
			return true
		}
	}
	return false
}

// videoCodecs returns the comma-separated video codecs from a variant CODECS
// string, dropping any audio codecs (used when audio is demuxed into its own AS).
func videoCodecs(codecs string) string {
	return filterCodecs(codecs, true)
}

// roleScheme is the DASH role scheme, whose "main" marks the audio a player
// starts with.
const roleScheme = "urn:mpeg:dash:role:2011"

// hlsAudioSets groups the audio renditions of an HLS source into the
// AdaptationSets its DASH manifest lists them in, the order included. A player
// picks among the Representations of one set by itself and lets a viewer
// choose between sets, so a set holds one content: the renditions that
// different audio groups offer under the same name, language and channels in
// the same codec, which are its qualities. Two renditions of one group are
// never one content, whatever they are called.
//
// The sets the source marks DEFAULT come first. Shaka Player 5.3.7 starts on
// the first one listed, whatever its role.
func hlsAudioSets(variants []hlsdesc.Variant, audio []hlsdesc.Rendition) [][]hlsdesc.Rendition {
	type content struct {
		name, language, channels, codecs string
		// nth tells apart the renditions of one group that are alike in all that.
		nth int
	}
	type member struct {
		content
		group string
	}
	var sets [][]hlsdesc.Rendition
	at := make(map[content]int)
	met := make(map[member]int)
	for _, a := range audio {
		c := content{name: a.Name, language: a.Language, channels: a.Channels, codecs: audioCodecsFrom(variants, a.GroupID)}
		m := member{c, a.GroupID}
		c.nth = met[m]
		met[m]++
		i, ok := at[c]
		if !ok {
			i = len(sets)
			at[c] = i
			sets = append(sets, nil)
		}
		sets[i] = append(sets[i], a)
	}
	slices.SortStableFunc(sets, func(a, b []hlsdesc.Rendition) int {
		first, second := slices.ContainsFunc(a, isDefault), slices.ContainsFunc(b, isDefault)
		switch {
		case first == second:
			return 0
		case first:
			return -1
		}
		return 1
	})
	return sets
}

func isDefault(r hlsdesc.Rendition) bool { return r.Default }

// audioCodecsFrom returns the audio codec in the CODECS of the variants that
// play audio group group, whose renditions' EXT-X-MEDIA names none, or "" when
// none of them says.
func audioCodecsFrom(variants []hlsdesc.Variant, group string) string {
	for _, v := range variants {
		if v.AudioGroup != group {
			continue
		}
		if a := filterCodecs(v.Codecs, false); a != "" {
			return a
		}
	}
	return ""
}

// filterCodecs keeps either the video or the audio codecs from a CODECS list.
func filterCodecs(codecs string, wantVideo bool) string {
	var kept []string
	for _, c := range strings.Split(codecs, ",") {
		c = strings.TrimSpace(c)
		if c == "" {
			continue
		}
		if isVideoCodec(c) == wantVideo {
			kept = append(kept, c)
		}
	}
	return strings.Join(kept, ",")
}

// isVideoCodec classifies a RFC 6381 codec string as video (vs audio).
func isVideoCodec(c string) bool {
	for _, p := range []string{"avc1", "avc3", "hev1", "hvc1", "vp08", "vp09", "av01", "dvh1", "dvhe"} {
		if strings.HasPrefix(c, p) {
			return true
		}
	}
	return false
}
