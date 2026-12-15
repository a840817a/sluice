package index

// publishFinished publishes the committed segments of ps for the index of a
// finished recording (PublishFinished), and returns how many it published.
// Such an index keeps everything, so what it holds is what is stored.
//
// A period runs from where the later of its audio and its video starts to
// where the earlier of them ends, and the audio and video segments outside
// that stay committed. "Audio" and "video" are each every AdaptationSet of
// that type together: the audio lasts as long as its longest Representation,
// so one that is shorter cuts nothing, and is published to its own end. Less
// than half of a segment outside is the measure the A/V barrier matches
// segments by, and here what keeps a first or last one.
//
// Text is published from its start, since a player does not wait for it, up
// to its last segment that starts before the period's end: further on it
// would make the recording longer than its audio and video. AdaptationSets of
// any other type are published whole.
//
// Everything is published of a period that holds only audio or only video,
// of one whose audio or video does not say where it is (a segment without
// timing, or a time that goes back), and where leaving out would take every
// segment of the audio or of the video.
func (ps *PeriodState) publishFinished() int {
	type track struct {
		rep       *RepresentationState
		mediaType string
		segs      []SegmentState
	}
	var tracks []track
	var video, audio extent
	ps.ForEachRep(func(_, mediaType string, rep *RepresentationState) {
		tr := track{rep, mediaType, rep.Held()}
		tracks = append(tracks, tr)
		switch mediaType {
		case MediaVideo:
			video.add(tr.segs)
		case MediaAudio:
			audio.add(tr.segs)
		}
	})

	if video.stored && audio.stored && !video.unclear && !audio.unclear {
		start, end := max(video.start, audio.start), min(video.end, audio.end)
		inside := make([][]SegmentState, len(tracks))
		left := map[string]bool{}
		for i, tr := range tracks {
			segs := tr.segs
			switch tr.mediaType {
			case MediaVideo, MediaAudio:
				for len(segs) > 0 && 2*(segs[0].EndSec()-start) < segs[0].EndSec()-segs[0].StartSec() {
					segs = segs[1:]
				}
				for n := len(segs) - 1; n >= 0 && 2*(end-segs[n].StartSec()) < segs[n].EndSec()-segs[n].StartSec(); n-- {
					segs = segs[:n]
				}
				left[tr.mediaType] = left[tr.mediaType] || len(segs) > 0
			case MediaText:
				for n := len(segs) - 1; n >= 0 && segs[n].StartSec() >= end; n-- {
					segs = segs[:n]
				}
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

// extent is the time a period's video, or its audio, covers: from the
// earliest start to the latest end of its Representations.
type extent struct {
	stored     bool
	start, end float64
	unclear    bool // a Representation does not say where it is
}

// add widens e by a Representation that holds segs, sorted by SegNo.
func (e *extent) add(segs []SegmentState) {
	if len(segs) == 0 {
		return
	}
	for i, seg := range segs {
		if seg.Timescale == 0 || i > 0 && seg.StartSec() < segs[i-1].StartSec() {
			e.unclear = true
		}
	}
	start, end := segs[0].StartSec(), segs[len(segs)-1].EndSec()
	if !e.stored {
		e.stored, e.start, e.end = true, start, end
		return
	}
	e.start, e.end = min(e.start, start), max(e.end, end)
}
