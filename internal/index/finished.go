package index

// publishFinished publishes the committed segments of ps for the index of a
// finished recording (PublishFinished), and returns how many it published.
// Such an index keeps everything, so what it holds is what is stored.
//
// A period runs from where the later of its audio and its video starts to
// where the earlier of them ends, and the audio and video segments outside
// that stay committed. "Audio" and "video" are each every AdaptationSet of
// that type together: the audio lasts as long as its longest Representation,
// so one that is shorter cuts nothing, and is published to its own end. A
// video Representation whose segments carry audio counts as both. Less
// than half of a segment outside is the measure the A/V barrier matches
// segments by, and here what keeps a first or last one.
//
// A Representation that follows (RepRef.Follows: text, or one made for trick
// mode) is no part of that audio or video. It is published from its start,
// since a player does not wait for it, up to its last segment that starts
// before the period's end: further on it would make the recording longer than
// its audio and video. AdaptationSets of any other type are published whole.
//
// Everything is published of a period that holds only audio or only video,
// of one whose audio or video does not say where it is (Coverage.Unclear), and
// where leaving out would take every segment of the audio or of the video.
// Text that does not say where it is, as an HLS source's WebVTT, is published
// whole.
func (ps *PeriodState) publishFinished() int {
	type track struct {
		rep       *RepresentationState
		mediaType string
		follows   bool
		segs      []SegmentState
	}
	var tracks []track
	var video, audio Coverage
	ps.ForEachRep(func(_, mediaType string, rep *RepresentationState) {
		tr := track{rep, mediaType, rep.followsAs(mediaType), rep.Held()}
		tracks = append(tracks, tr)
		if tr.follows {
			return
		}
		switch mediaType {
		case MediaVideo:
			video = video.With(CoverageOf(tr.segs))
			if rep.carriesAudio {
				audio = audio.With(CoverageOf(tr.segs))
			}
		case MediaAudio:
			audio = audio.With(CoverageOf(tr.segs))
		}
	})

	if video.Stored && audio.Stored && !video.Unclear && !audio.Unclear {
		start, end := max(video.Start, audio.Start), min(video.End, audio.End)
		inside := make([][]SegmentState, len(tracks))
		left := map[string]bool{}
		for i, tr := range tracks {
			segs := tr.segs
			switch {
			case tr.follows:
				for n := len(segs) - 1; n >= 0 && segs[n].StartSec() >= end && placed(segs[n]); n-- {
					segs = segs[:n]
				}
			case tr.mediaType == MediaVideo, tr.mediaType == MediaAudio:
				for len(segs) > 0 && 2*(segs[0].EndSec()-start) < segs[0].EndSec()-segs[0].StartSec() {
					segs = segs[1:]
				}
				for n := len(segs) - 1; n >= 0 && 2*(end-segs[n].StartSec()) < segs[n].EndSec()-segs[n].StartSec(); n-- {
					segs = segs[:n]
				}
				left[tr.mediaType] = left[tr.mediaType] || len(segs) > 0
			}
			inside[i] = segs
		}
		if left[MediaVideo] && left[MediaAudio] {
			for i := range tracks {
				tracks[i].segs = inside[i]
			}
		}
	}

	published := 0
	for _, tr := range tracks {
		segNos := make(map[uint64]struct{}, len(tr.segs))
		for _, seg := range tr.segs {
			segNos[seg.SegNo] = struct{}{}
		}
		published += tr.rep.markPublished(segNos)
	}
	return published
}
