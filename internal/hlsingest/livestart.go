package hlsingest

import (
	"log/slog"
	"maps"
	"math"
	"slices"
	"strconv"
	"time"

	"github.com/a840817a/sluice/internal/hlsdesc"
	"github.com/a840817a/sluice/internal/hlssrc"
	"github.com/a840817a/sluice/internal/index"
)

// A live DASH manifest has to say when its presentation began
// (availabilityStartTime), and a player works out the live edge from that. An
// HLS playlist says nothing of the kind, so it is measured: when a playlist is
// read, the media it ends with has just come out. A playlist does not name
// media times either, those of an fMP4 segment being in the segment, so the
// measurement is kept (liveEdge) until one of its segments is stored.
//
// What is measured is kept for good, in the channel's source state: measured
// again, on another request or after a restart, it would come out a little
// different and move the timeline under whoever is watching.

// liveEdge is one reading of a live fMP4 playlist.
type liveEdge struct {
	v  variant
	at time.Time
	// since is when the first reading of v in the period was taken, which
	// this one may have replaced.
	since time.Time
	// toEnd is, by segment number, how many seconds of the playlist follow
	// the segment, and length how many the playlist lists. Both reach back to
	// the last discontinuity only, behind which media times are unrelated.
	toEnd  map[uint64]float64
	length float64
	head   uint64 // the first segment they reach back to
}

// noteLiveEdge records a playlist of v, read at now, that the start of
// periodID can be measured from, unless that start is known or an earlier
// reading of v still serves. A finished playlist has no live edge, and only an
// fMP4 source is served as DASH.
func (w *Watcher) noteLiveEdge(v variant, periodID string, m *hlssrc.Media, now time.Time) {
	n := len(m.Segments)
	if m.EndList || n == 0 || m.Segments[n-1].Map == nil || v.kind == renditionSubtitle {
		return
	}
	edge := liveEdge{v: v, at: now, since: now, toEnd: make(map[uint64]float64, n)}
	for _, seg := range slices.Backward(m.Segments) {
		edge.toEnd[seg.SeqNo] = edge.length
		edge.length += seg.Duration
		edge.head = seg.SeqNo
		if seg.Discontinuity {
			break
		}
	}

	w.mu.Lock()
	defer w.mu.Unlock()
	if _, known := w.liveStarts[periodID]; known {
		return
	}
	key := v.asID + "/" + v.RepID
	if kept, ok := w.liveEdges[periodID][key]; ok {
		if _, _, held := w.measure(periodID, kept); held {
			return
		}
		// Read again without anything new in it, the playlist ends with media
		// that came out a while ago: the first reading is the closer one.
		if _, same := kept.toEnd[m.Segments[n-1].SeqNo]; same {
			return
		}
		edge.since = kept.since
	}
	if w.liveEdges[periodID] == nil {
		w.liveEdges[periodID] = make(map[string]liveEdge)
	}
	w.liveEdges[periodID][key] = edge
}

// measure returns the media time, in seconds, at which edge's representation
// starts in periodID, and when media time 0 came out. The representation
// starts with the earliest of what is stored, or with the playlist's first
// segment while that is still to be stored. ok is false while no segment of
// edge is stored.
func (w *Watcher) measure(periodID string, edge liveEdge) (first float64, zero time.Time, ok bool) {
	first = math.Inf(1)
	var end float64 // of the playlist
	headStored := false
	for _, s := range w.timedSegments(periodID, edge.v) {
		first = min(first, s.StartSec())
		headStored = headStored || s.SegNo <= edge.head
		if toEnd, listed := edge.toEnd[s.SegNo]; listed && !ok {
			end = s.EndSec() + toEnd
			zero, ok = edge.at.Add(-seconds(end)), true
		}
	}
	if ok && !headStored {
		first = min(first, end-edge.length)
	}
	return max(first, 0), zero, ok
}

// timedSegments are the stored segments of v in periodID that say where they
// lie in time.
func (w *Watcher) timedSegments(periodID string, v variant) []index.SegmentState {
	rep := w.ci.FindRep(periodID, v.asID, v.RepID)
	if rep == nil {
		return nil
	}
	return slices.DeleteFunc(rep.Held(), untimed)
}

// liveStartWait is how long after its playlists were first read a period
// waits for its audio and its video to have both been published.
const liveStartWait = 10 * time.Second

// LiveStarts returns when each period of a live fMP4 source began, of the
// periods measured so far. Of periodIDs, the ones a manifest is about to
// list from snap, it first measures those not measured yet, and returns as
// pending the ones that cannot be yet: of such a period snap has only the
// audio or only the video to list, and it is not to be listed. A player that loads a manifest without one
// of the two does not take it up later, and the start, which stays as it is
// measured, would be that of one of them. One that does not come within
// liveStartWait is not waited for any longer. A period whose playlists this
// watcher has not read, as just after a restart, is in neither.
func (w *Watcher) LiveStarts(snap index.Snapshot, periodIDs []string) (starts map[string]hlsdesc.LiveStart, pending []string) {
	return w.liveStartsAt(snap, periodIDs, time.Now())
}

func (w *Watcher) liveStartsAt(snap index.Snapshot, periodIDs []string, now time.Time) (starts map[string]hlsdesc.LiveStart, pending []string) {
	w.mu.Lock()
	changed := false
	for _, id := range periodIDs {
		if _, known := w.liveStarts[id]; known || len(w.liveEdges[id]) == 0 {
			continue
		}
		start, ok := w.measurePeriodLocked(id)
		if !ok || w.awaitsTrackLocked(snap, id, now) {
			pending = append(pending, id)
			continue
		}
		w.liveStarts[id] = start
		delete(w.liveEdges, id)
		changed = true
		slog.Info("HLS live start measured", "channel", w.channelID,
			"period", id, "at", start.At, "media_sec", start.MediaSec)
	}
	starts = maps.Clone(w.liveStarts)
	w.mu.Unlock()
	if changed {
		w.saveState()
	}
	return starts, pending
}

// awaitsTrackLocked reports whether periodID is still to wait for its audio
// or its video, of those the source has: until snap has each published from
// where the later of the two starts. Before that a manifest lists one of them
// alone, though the other may have a segment further on. Caller holds w.mu.
func (w *Watcher) awaitsTrackLocked(snap index.Snapshot, periodID string, now time.Time) bool {
	for _, edge := range w.liveEdges[periodID] {
		if now.Sub(edge.since) >= liveStartWait {
			return false
		}
	}
	published := make(map[string][]index.SegmentState) // by AdaptationSet
	for _, v := range w.variants {
		if v.kind != renditionSubtitle {
			published[v.asID] = append(published[v.asID], slices.DeleteFunc(snap.Published(periodID, v.asID, v.RepID), untimed)...)
		}
	}
	var together float64
	for _, segs := range published {
		first := math.Inf(1) // with none published, nowhere
		for _, s := range segs {
			first = min(first, s.StartSec())
		}
		together = max(together, first)
	}
	for _, segs := range published {
		if !slices.ContainsFunc(segs, func(s index.SegmentState) bool { return startsFrom(s, together) }) {
			return true
		}
	}
	return false
}

// startsFrom reports whether s belongs to what starts at media second start:
// at least half of it lies after that, as the manifest has it.
func startsFrom(s index.SegmentState, start float64) bool {
	return 2*(s.EndSec()-start) >= s.EndSec()-s.StartSec()
}

func untimed(s index.SegmentState) bool { return s.Timescale == 0 }

// measurePeriodLocked measures the start of one period from the readings of
// its playlists. The period starts where its audio and its video have both
// started, with the earliest segment that mostly lies after that: the first
// one its manifest lists, as the manifest starts the two together by the same
// measure. Of their several measurements of the clock the earliest is taken,
// the one whose playlist was read soonest after it changed. Caller holds w.mu.
func (w *Watcher) measurePeriodLocked(periodID string) (hlsdesc.LiveStart, bool) {
	firsts := make(map[string]float64) // by AdaptationSet
	var zero time.Time
	for _, edge := range w.liveEdges[periodID] {
		first, z, ok := w.measure(periodID, edge)
		if !ok {
			continue
		}
		if known, seen := firsts[edge.v.asID]; !seen || first < known {
			firsts[edge.v.asID] = first
		}
		if zero.IsZero() || z.Before(zero) {
			zero = z
		}
	}
	if len(firsts) == 0 {
		return hlsdesc.LiveStart{}, false
	}
	together := slices.Max(slices.Collect(maps.Values(firsts)))
	media := together
	for _, edge := range w.liveEdges[periodID] {
		for _, s := range w.timedSegments(periodID, edge.v) {
			if startsFrom(s, together) {
				media = min(media, s.StartSec())
			}
		}
	}
	start := hlsdesc.LiveStart{At: zero.Add(seconds(media)).UTC().Round(time.Millisecond), MediaSec: media}
	// Periods follow one another, whatever the clock did in between.
	for id, other := range w.liveStarts {
		if periodNumber(id) < periodNumber(periodID) && start.At.Before(other.At) {
			start.At = other.At
		}
	}
	return start, true
}

// restoreLiveStarts keeps the starts a restart found in the source state. They
// belong to the media that is stored: with none, the origin may have started
// over since, and nothing would show it.
func restoreLiveStarts(ci *index.ChannelIndex, saved map[string]hlsdesc.LiveStart) map[string]hlsdesc.LiveStart {
	if len(ci.PeriodIDs()) == 0 || saved == nil {
		return make(map[string]hlsdesc.LiveStart)
	}
	return saved
}

// periodNumber is the number an HLS period is named by.
func periodNumber(id string) int {
	n, _ := strconv.Atoi(id)
	return n
}

func seconds(s float64) time.Duration { return time.Duration(s * float64(time.Second)) }
