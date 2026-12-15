package manifest

import (
	"math"
	"slices"
	"time"

	"github.com/a840817a/sluice/internal/index"
	imdp "github.com/a840817a/sluice/internal/mpd"
)

// A DASH client numbers the segments of a $Number$ SegmentTemplate by
// position: the nth entry of the SegmentTimeline is segment startNumber+n-1.
// Segments stored under numbers that skip (1,2,3,7,8,9) would be asked for
// under numbers the gateway never stored, so the manifest lists one run of
// consecutive numbers, as the HLS playlists do (index.ContiguousRun): the
// oldest run for a VOD and for the static modes, whose history is meant to be
// complete, and the newest for live, which follows the live edge past a
// segment that is lost for good. A live source that has ended lists as live
// until its VOD is published (GeneratorConfig.listsAsLive). A gap in time between consecutive numbers is
// no hole: the timeline starts a new entry there and the numbering still holds.
//
// The audio and video of a presentation are one stream, so the run is cut at
// one media time for all of them (and across periods, for one run in all).
// In the period the presentation is cut in, a Representation's run also ends
// where its time goes back (risingRun): a cut at one time leaves a run only
// if time rises with the number. Every timed audio or video Representation
// there that its own run shortens, by a hole or by a rewind, sets that time;
// one it does not shorten, and text, never move it. Text is cut to its own
// run and clipped to that time. Which period is cut in is decided by holes in
// the numbers alone, so a period without one lists what the index holds, even
// where its time goes back.
//
// A manifest that lists as live first starts the audio and the video of
// each period together (startTogether), before any of the above.
//
// A cut of the newest run waits for the tracks. Audio and video are not stored in step, so
// one can be listed past a hole before the other has a segment there, and the
// cut would then leave that AdaptationSet out: a player that loads such a
// manifest does not take the track up when it is listed again. While the cut
// would leave an audio or video AdaptationSet of its period with nothing, the
// manifest lists what it would if the segments after the cut were not stored
// yet. The wait ends when every such AdaptationSet has a segment after the
// cut, when more than liveCutWait is listed after it (the track that is
// behind is then taken to have stopped), or when a later period lists a
// segment. One Representation is enough for its AdaptationSet. Text is not
// waited for, nor is a Representation whose segments carry no timing.

// liveCutWait is how much a live manifest may list after a cut that an audio
// or video AdaptationSet has not reached before the cut is made without it.
const liveCutWait = 10 * time.Second

// repKey is one Representation of the index.
type repKey struct {
	periodID, asID, repID string
}

// servedList is what the manifest lists of one Representation.
type servedList struct {
	segs []index.SegmentState
	// anchorPTS is the media time, in the Representation's own timescale,
	// that the manifest presents at the start of the Period: its
	// presentationTimeOffset. It names one moment for every Representation
	// of the Period (anchorPeriod), and is taken before any cut.
	anchorPTS int64
	// text and offset are the member's: what puts the Representation on
	// the Period's timeline (see member).
	text   bool
	offset float64
}

// servedRun is the segments a manifest lists, for every Representation its
// origin description names. A Representation whose numbers skip none lists
// what the index holds, as projected on to the live window, unless a hole in
// timed audio or video cuts its period or drops it.
type servedRun struct {
	snap  index.Snapshot
	lists map[repKey]servedList
	// dropped are the periods the run leaves out whole, because it ends before
	// them (a VOD) or starts after them (live).
	dropped map[string]bool
	// cut are the periods the run cuts at a time: the one in which timed
	// audio or video has a hole in its numbers. A Representation of such a
	// period that the cut empties is left out, and is not named with nothing
	// listed either.
	cut map[string]bool
	// dynamic is whether the manifest is written as type="dynamic"
	// (Mode.dynamic). Only such a manifest names a Representation that has
	// nothing stored.
	dynamic bool
}

// serveRun decides which segments of snap the manifest of orig lists.
func serveRun(orig *imdp.ParsedMPD, snap index.Snapshot, cfg GeneratorConfig) servedRun {
	fromOldest := !cfg.listsAsLive()
	run := servedRun{
		snap:    snap,
		lists:   make(map[repKey]servedList),
		dropped: make(map[string]bool),
		cut:     make(map[string]bool),
		dynamic: cfg.Mode.dynamic(),
	}

	// What each Representation holds, before any cut: all the index holds of
	// it, from where the audio and video of its period start together
	// (startTogether), and of that what the live window shows.
	members := make([][]member, len(orig.Periods))
	stored := make([]bool, len(orig.Periods)+1) // whether a period or one after it holds a segment
	for i, period := range orig.Periods {
		for _, as := range period.AdaptationSets {
			for _, rep := range as.Representations {
				key := repKey{period.ID, as.ID, rep.ID}
				segs := snap.Published(period.ID, as.ID, rep.ID)
				m := member{
					key:    key,
					text:   as.MediaType == imdp.MediaText,
					offset: orig.Addressing("", period, as, rep).Timing().OffsetSeconds(),
				}
				run.lists[key] = servedList{segs: segs, text: m.text, offset: m.offset}
				members[i] = append(members[i], m)
				stored[i] = stored[i] || len(segs) > 0
			}
		}
	}
	for i := len(orig.Periods) - 1; i >= 0; i-- {
		stored[i] = stored[i] || stored[i+1]
	}
	for i, period := range orig.Periods {
		if !fromOldest {
			startTogether(period, members[i], run.lists, stored[i+1])
		}
		if cfg.Mode == ModeLive {
			for _, m := range members[i] {
				list := run.lists[m.key]
				list.segs = projectPublishedSegments(list.segs, cfg)
				run.lists[m.key] = list
			}
		}
		start, live := cfg.liveStart(period.ID)
		anchorPeriod(run.lists, members[i], start.MediaSec, live)
	}

	holed, cutAt, runs := locateCut(members, run.lists, fromOldest)
	for !fromOldest && holed >= 0 && waitForTracks(orig, members, holed, run.lists, runs, cutAt) {
		holed, cutAt, runs = locateCut(members, run.lists, fromOldest)
	}

	for i, period := range orig.Periods {
		if holed >= 0 && (fromOldest && i > holed || !fromOldest && i < holed) {
			run.dropped[period.ID] = true
			continue
		}
		for _, m := range members[i] {
			list := run.lists[m.key]
			if i == holed {
				list.segs = cutKeeps(list.segs, runs, m.key, cutAt, fromOldest)
				run.cut[period.ID] = true
			} else if hasHole(list.segs) {
				list.segs = index.ContiguousRun(list.segs, fromOldest)
			}
			run.lists[m.key] = list
		}
	}
	return run
}

// locateCut finds where lists, what each member holds, are cut: holed is the
// index of the period, or -1 when no timed audio or video has a hole in its
// numbers, cutAt the time in that period, and runs the rising run of each of
// its timed audio and video Representations.
func locateCut(members [][]member, lists map[repKey]servedList, fromOldest bool) (holed int, cutAt float64, runs map[repKey][]index.SegmentState) {
	// The period the presentation is cut in, decided by holes in the numbers
	// of timed audio and video alone: one run for the whole presentation, so
	// a VOD ends at its first hole and live starts at its newest.
	holed = -1
	for i := range members {
		for _, m := range members[i] {
			segs := lists[m.key].segs
			if !m.text && hasHole(segs) && timed(segs) {
				if holed < 0 || !fromOldest {
					holed = i
				}
				break
			}
		}
	}

	// The time that period is cut at, from every timed audio and video
	// Representation whose list its own run shortens, by a hole or by a
	// rewind: where the shortest oldest run ends, or where the latest newest
	// run starts. A Representation that is not shortened does not move it, or
	// one that joined late would.
	runs = make(map[repKey][]index.SegmentState)
	if holed >= 0 {
		found := false
		for _, m := range members[holed] {
			segs := lists[m.key].segs
			if m.text || len(segs) == 0 || !timed(segs) {
				continue
			}
			whole := index.ContiguousRun(segs, fromOldest)
			r := risingRun(whole, fromOldest)
			runs[m.key] = r
			if len(r) == len(whole) && !hasHole(segs) {
				continue
			}
			at := r[0].StartSec()
			if fromOldest {
				at = r[len(r)-1].EndSec()
			}
			if !found || (fromOldest && at < cutAt) || (!fromOldest && at > cutAt) {
				cutAt, found = at, true
			}
		}
	}
	return holed, cutAt, runs
}

// cutKeeps is what a cut at cutAt leaves of segs, the list of Representation
// key in the cut period. Timed audio and video keep their rising run;
// anything else with a hole (text, an untimed Representation) keeps its own
// run of numbers. Either is then clipped to the cut.
func cutKeeps(segs []index.SegmentState, runs map[repKey][]index.SegmentState, key repKey, cutAt float64, fromOldest bool) []index.SegmentState {
	if r, ok := runs[key]; ok {
		segs = r
	} else if hasHole(segs) {
		segs = index.ContiguousRun(segs, fromOldest)
	}
	return clipToCut(segs, cutAt, fromOldest)
}

// waitForTracks reports whether the live cut at cutAt in period holed waits
// for a track (see liveCutWait), and when it does takes from lists what the
// cut would keep, the segments after it, so that the lists are those of a
// channel that has not stored them yet. The caller then locates the cut again:
// an older hole may be behind this one.
func waitForTracks(orig *imdp.ParsedMPD, members [][]member, holed int, lists map[repKey]servedList,
	runs map[repKey][]index.SegmentState, cutAt float64) bool {
	for _, later := range members[holed+1:] {
		for _, m := range later {
			if len(lists[m.key].segs) > 0 {
				return false
			}
		}
	}
	period := orig.Periods[holed]
	kept := make(map[repKey][]index.SegmentState)
	for _, m := range members[holed] {
		kept[m.key] = cutKeeps(lists[m.key].segs, runs, m.key, cutAt, false)
	}
	behind := false
	var listedTo float64
	for _, as := range period.AdaptationSets {
		if as.MediaType != imdp.MediaVideo && as.MediaType != imdp.MediaAudio || len(as.Representations) == 0 {
			continue
		}
		reached := false
		for _, rep := range as.Representations {
			key := repKey{period.ID, as.ID, rep.ID}
			if k := kept[key]; len(k) > 0 {
				reached = true
				listedTo = max(listedTo, k[len(k)-1].EndSec())
			} else if !timed(lists[key].segs) {
				// It cannot say where its segments lie, so it is not waited for.
				reached = true
			}
		}
		if !reached {
			behind = true
		}
	}
	if !behind || listedTo-cutAt > liveCutWait.Seconds() {
		return false
	}
	waits := false
	for _, m := range members[holed] {
		if n := len(kept[m.key]); n > 0 {
			list := lists[m.key]
			list.segs = list.segs[:len(list.segs)-n]
			lists[m.key] = list
			waits = true
		}
	}
	return waits
}

// startTogether makes the audio and the video of period start together in
// lists, which hold what the index stores of each of members. It is for a
// manifest that lists as live (GeneratorConfig.listsAsLive).
//
// The audio and video of a source do not start in step: one can be stored
// for seconds before the other has a segment. Listed as stored, the period
// then starts with one of them alone. A player that loads it buffers that
// one up to its goal and waits there for the other, whose first segment lies
// further on than the goal reaches: Shaka 5.3.7 with its default goal of
// 10 s never played a channel whose video started 14 s after its audio.
//
// So the period lists audio and video from where the later of the two
// starts: of each Representation the leading segments that lie before that
// time by more than half are left out, and text is clipped to it.
//
// Until both hold a segment from there on, the period does not list the two
// as stored. While only one of them holds a segment at all, it lists
// nothing, as if nothing were stored yet. While the later one has started
// and the earlier holds nothing there yet, it lists the earlier as stored
// and nothing of the later. Either wait ends when the one waited on holds
// more than liveCutWait of media: the other is then taken not to come, and
// the period lists what is stored. It ends at once when laterStored says a
// later period holds a segment.
//
// "Audio" and "video" are each every AdaptationSet of that type together: a
// second audio AdaptationSet that starts later, or never, moves nothing,
// since the period can be played without it. A period that names only audio
// or only video has nothing to wait for, and a Representation whose
// segments carry no timing cannot say where it starts, so its period is
// left as stored. Only leading segments are left out, so a period whose
// time goes back keeps what follows.
func startTogether(period *imdp.ParsedPeriod, members []member, lists map[repKey]servedList, laterStored bool) {
	// What is stored of the video, and of the audio.
	type extent struct {
		named, stored bool
		start         float64 // where its earliest first segment starts
		held          float64 // the media of the Representation that holds most, in seconds
		left          bool    // a Representation holds a segment from the common start on
	}
	var video, audio extent
	of := make(map[repKey]*extent)
	for _, as := range period.AdaptationSets {
		var e *extent
		switch as.MediaType {
		case imdp.MediaVideo:
			e = &video
		case imdp.MediaAudio:
			e = &audio
		default:
			continue
		}
		for _, rep := range as.Representations {
			key := repKey{period.ID, as.ID, rep.ID}
			e.named, of[key] = true, e
			segs := lists[key].segs
			if len(segs) == 0 {
				continue
			}
			if !timed(segs) {
				return
			}
			if start := segs[0].StartSec(); !e.stored || start < e.start {
				e.start = start
			}
			var held float64
			for _, seg := range segs {
				held += seg.EndSec() - seg.StartSec()
			}
			e.held, e.stored = max(e.held, held), true
		}
	}
	if !video.named || !audio.named || !video.stored && !audio.stored {
		return
	}

	// Where both start, and how many leading segments of each member lie
	// before it.
	start := video.start
	if !video.stored || audio.stored && audio.start > start {
		start = audio.start
	}
	leading := make(map[repKey]int)
	for _, m := range members {
		segs := lists[m.key].segs
		n := 0
		for n < len(segs) && segs[n].Timescale > 0 && startsBefore(segs[n], start, m.text) {
			n++
		}
		leading[m.key] = n
		if e := of[m.key]; e != nil && n < len(segs) {
			e.left = true
		}
	}

	if video.left && audio.left {
		for _, m := range members {
			list := lists[m.key]
			list.segs = list.segs[leading[m.key]:]
			lists[m.key] = list
		}
		return
	}
	// The one that starts later holds its first segment there, so exactly
	// one of them holds nothing from start on: the other is waited on.
	behind, on := &video, &audio
	if video.left {
		behind, on = &audio, &video
	}
	if laterStored || on.held > liveCutWait.Seconds() {
		return
	}
	for _, m := range members {
		// The one behind is listed as stored, when it holds anything, with
		// the text; the one waited on, and with nothing behind the text too,
		// is not listed.
		if behind.stored && of[m.key] != on {
			continue
		}
		list := lists[m.key]
		list.segs = nil
		lists[m.key] = list
	}
}

// startsBefore reports whether seg lies before start, where the audio and
// video of its period start together: more than half of it does, the measure
// by which the A/V barrier takes a segment of one to belong with a segment
// of the other, or all of it for text, which is clipped as a cut clips it.
func startsBefore(seg index.SegmentState, start float64, text bool) bool {
	if text {
		return seg.EndSec() <= start
	}
	return 2*(seg.EndSec()-start) < seg.EndSec()-seg.StartSec()
}

// member is one Representation of a Period, as serveRun sees it.
type member struct {
	key  repKey
	text bool
	// offset is the presentationTimeOffset the origin gave it, in seconds:
	// its media time offset is at the start of the origin's Period.
	offset float64
}

// anchorPeriod sets the anchorPTS of every Representation of one Period that
// lists a timed segment. The Representations of a Period are one stream, so
// they share one anchor: a moment on the Period's own timeline, where the
// origin's offsets put each Representation's media, at which the Period the
// manifest serves starts. It is where the earliest first segment of the
// audio and video lies, so that a Representation whose first segment is later
// starts that much into the Period, beside the media of its time. An offset
// that followed each Representation's own first segment instead presented two
// tracks apart by whatever their first segments differed by.
//
// Text does not move the anchor, as it does not move a cut, unless the Period
// lists nothing else. An offset cannot be negative, so the anchor is no
// earlier than the origin's offsets allow.
//
// With fixed, the Period starts at the media time start instead, which does
// not move as the live window does: each segment keeps its place on the
// timeline for as long as it is listed (hlsdesc.LiveStart).
func anchorPeriod(lists map[repKey]servedList, members []member, start float64, fixed bool) {
	// Where a Representation's first segment lies on the Period's timeline.
	first := func(m member) (float64, bool) {
		segs := lists[m.key].segs
		if len(segs) == 0 || segs[0].Timescale == 0 {
			return 0, false
		}
		return segs[0].StartSec() - m.offset, true
	}

	var anchor float64
	found := false
	for _, text := range []bool{false, true} {
		for _, m := range members {
			if at, ok := first(m); ok && m.text == text && (!found || at < anchor) {
				anchor, found = at, true
			}
		}
		if found {
			break
		}
	}
	if !found {
		return
	}
	if fixed {
		anchor = start
	}
	for _, m := range members {
		if _, ok := first(m); ok {
			anchor = max(anchor, -m.offset)
		}
	}

	for _, m := range members {
		at, ok := first(m)
		if !ok {
			continue
		}
		list := lists[m.key]
		// Counted back from the first segment, so that a Representation
		// that starts at the anchor keeps that segment's start to the tick.
		seg := list.segs[0]
		list.anchorPTS = seg.StartPTS - int64(math.Round((at-anchor)*float64(seg.Timescale)))
		lists[m.key] = list
	}
}

// timed reports whether every segment of segs says where it lies in time:
// one with no timescale or no end says nothing of where to cut.
func timed(segs []index.SegmentState) bool {
	for _, s := range segs {
		if s.Timescale == 0 || s.EndPTS == 0 {
			return false
		}
	}
	return true
}

// risingRun shortens segs, a run of consecutive numbers, to the part in
// which time does not go back: the longest prefix whose start times do not
// fall for the oldest run, the longest such suffix for the newest. A source
// whose timestamps rewind inside one period (an HLS discontinuity keeps the
// period) gives a rewind that ends a run as a hole does, so that, in the
// period a cut is made in, time rises with the number all through what is
// listed and a cut at one time leaves each Representation a run.
func risingRun(segs []index.SegmentState, fromOldest bool) []index.SegmentState {
	if fromOldest {
		n := 1
		for n < len(segs) && segs[n].StartPTS >= segs[n-1].StartPTS {
			n++
		}
		return segs[:n]
	}
	n := len(segs) - 1
	for n > 0 && segs[n].StartPTS >= segs[n-1].StartPTS {
		n--
	}
	return segs[n:]
}

// clipToCut trims segs, a run of consecutive numbers, at time at: the
// oldest run keeps the longest prefix of segments that start before it,
// the newest the longest suffix of segments that end after it. Trimming
// only at an end keeps a run a run, whatever order the times are in: a
// source whose timestamps rewind in one period would otherwise lose a
// segment from the middle and open a hole.
func clipToCut(segs []index.SegmentState, at float64, fromOldest bool) []index.SegmentState {
	if fromOldest {
		n := 0
		for n < len(segs) && segs[n].StartSec() < at {
			n++
		}
		return slices.Clone(segs[:n])
	}
	n := len(segs)
	for n > 0 && segs[n-1].EndSec() > at {
		n--
	}
	return slices.Clone(segs[n:])
}

// hasHole reports whether segs, sorted by number, skip one.
func hasHole(segs []index.SegmentState) bool {
	for i := 1; i < len(segs); i++ {
		if segs[i].SegNo > segs[i-1].SegNo+1 {
			return true
		}
	}
	return false
}

// forEachRep calls fn for every Representation of the snapshot with what the
// manifest lists of it: nothing of a dropped period, and nothing of a
// Representation the origin description does not name in a period the run cuts,
// where it would stretch what the cut ended. Elsewhere such a Representation
// is what the snapshot holds, on the timeline its timestamps are on.
func (r servedRun) forEachRep(fn func(index.RepRef, servedList)) {
	r.snap.ForEachRep(func(ref index.RepRef, published []index.SegmentState) {
		if r.dropped[ref.PeriodID] {
			return
		}
		list, ok := r.lists[repKey{ref.PeriodID, ref.ASID, ref.RepID}]
		if !ok {
			if r.cut[ref.PeriodID] {
				return
			}
			list = servedList{segs: published, text: ref.MediaType == index.MediaText}
		}
		fn(ref, list)
	})
}
