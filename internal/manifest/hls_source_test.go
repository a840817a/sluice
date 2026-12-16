package manifest

import (
	"github.com/a840817a/sluice/internal/index"
	imdp "github.com/a840817a/sluice/internal/mpd"
)

// hlsSource is the description an HLS source with the variants v0 and v1 and
// the audio rendition a0 reaches Generate as (presentation.describeHLSTracks):
// one AdaptationSet per media type in every period of snap, with what snap has
// segments of, and no addressing of its own.
func hlsSource(snap index.Snapshot) *imdp.ParsedMPD {
	p := &imdp.ParsedMPD{}
	for _, periodID := range snap.PeriodIDs(nil) {
		period := &imdp.ParsedPeriod{ID: periodID}
		add := func(id string, media imdp.MediaType, mime string, reps ...*imdp.ParsedRepresentation) {
			as := &imdp.ParsedAdaptationSet{ID: id, MediaType: media, MimeType: mime}
			for _, rep := range reps {
				if len(snap.Published(periodID, id, rep.ID)) > 0 {
					rep.MimeType = mime
					as.Representations = append(as.Representations, rep)
				}
			}
			if len(as.Representations) > 0 {
				period.AdaptationSets = append(period.AdaptationSets, as)
			}
		}
		add("0", imdp.MediaVideo, "video/mp4",
			&imdp.ParsedRepresentation{ID: "v0", Bandwidth: 1280000, Codecs: "avc1.4d401f", Width: 1280, Height: 720},
			&imdp.ParsedRepresentation{ID: "v1", Bandwidth: 640000, Codecs: "avc1.4d401e", Width: 640, Height: 360})
		add("1", imdp.MediaAudio, "audio/mp4", &imdp.ParsedRepresentation{ID: "a0", Codecs: "mp4a.40.2"})
		p.Periods = append(p.Periods, period)
	}
	return p
}
