package presentation

import (
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/a840817a/sluice/internal/index"
)

// vodUneven says where the audio and video of a VOD do not cover the same
// time, one line each, period by period:
//
//   - what is stored of one of them before the other starts or after it ends,
//     which the VOD does not serve (index.PublishFinished), where that is
//     more than one segment: one is what their segments' edges leave over;
//   - the Representations that start after their period does, or end before it
//     does, by more than half the length of their first segment: a last
//     segment is often a short one, and tracks that end that close together
//     are not worth a line. Each says whether the VOD leaves it out
//     (shortAlternatives) or offers it and what a player on it then meets.
//
// Representations of one media type with the same line but for their id share
// it. The second says nothing of a track made for fast forward and rewind,
// which no player plays through. It says nothing at all of text, of a Representation of which it is unclear
// what it covers (index.Coverage), or of a channel that is not VOD. A hole in
// a track is VODCuts'.
func vodUneven(ch Channel, snap index.Snapshot) []string {
	if !ch.VOD {
		return nil
	}
	type track struct {
		ref              index.RepRef
		served, withheld []index.SegmentState
		plays            index.Coverage // what served covers
	}
	periods := make(map[string][]track)
	snap.ForEachRep(func(ref index.RepRef, served []index.SegmentState) {
		if ref.MediaType != index.MediaVideo && ref.MediaType != index.MediaAudio {
			return
		}
		tr := track{ref, served, snap.Withheld(ref.PeriodID, ref.ASID, ref.RepID), index.CoverageOf(served)}
		if tr.plays.Unclear { // then nothing of its period is withheld
			return
		}
		periods[ref.PeriodID] = append(periods[ref.PeriodID], tr)
	})

	leftOut := shortAlternatives(ch, snap)
	trick := trickModeReps(ch.ParsedMPD)
	other := map[string]string{index.MediaAudio: index.MediaVideo, index.MediaVideo: index.MediaAudio}
	var lines []string
	for _, id := range snap.PeriodIDs(ch.PeriodDocOrder()) {
		// What the VOD plays of the period.
		var plays index.Coverage
		for _, tr := range periods[id] {
			plays = plays.With(tr.plays)
		}
		if !plays.Stored {
			continue
		}

		// The most that a Representation of each type holds outside it.
		before, after := map[string]float64{}, map[string]float64{}
		for _, tr := range periods[id] {
			n := 0 // of the segments withheld, those before the period's start
			for n < len(tr.withheld) && tr.withheld[n].StartSec() < plays.Start {
				n++
			}
			for _, side := range []struct {
				segs []index.SegmentState
				most map[string]float64
			}{{tr.withheld[:n], before}, {tr.withheld[n:], after}} {
				if len(side.segs) < 2 {
					continue
				}
				var length float64
				for _, seg := range side.segs {
					length += seg.EndSec() - seg.StartSec()
				}
				side.most[tr.ref.MediaType] = max(side.most[tr.ref.MediaType], length)
			}
		}
		for _, of := range []string{index.MediaAudio, index.MediaVideo} {
			if d := before[of]; d > 0 {
				lines = append(lines, fmt.Sprintf("%s stored for %s before the %s starts, in period %q, is not served: the VOD starts where both do",
					of, seconds(d), other[of], id))
			}
		}
		for _, of := range []string{index.MediaAudio, index.MediaVideo} {
			if d := after[of]; d > 0 {
				lines = append(lines, fmt.Sprintf("%s stored for %s after the %s ends, in period %q, is not served: the VOD ends where the first of them does",
					of, seconds(d), other[of], id))
			}
		}

		// The Representations of one type that are off by the same amount
		// and treated the same, in the order the first of each is met.
		type off struct {
			mediaType, verb, rest string
		}
		var order []off
		reps := make(map[off][]string)
		note := func(tr track, verb, where, does string) {
			if trick[repKey{tr.ref.PeriodID, tr.ref.ASID, tr.ref.RepID}] {
				return
			}
			meets := "with this track a player can " + does
			switch {
			case leftOut[tr.ref] && tr.ref.MediaType == index.MediaAudio && ch.Tracks.ServesHLS:
				// The HLS master names every audio track, so there it is
				// still only for who chooses it.
				meets = "left out of the DASH manifest, and with this track an HLS player can " + does
			case leftOut[tr.ref]:
				meets = "left out of the VOD"
			}
			o := off{tr.ref.MediaType, verb, where + ": " + meets}
			if reps[o] == nil {
				order = append(order, o)
			}
			reps[o] = append(reps[o], strconv.Quote(tr.ref.RepID))
		}
		for _, tr := range periods[id] {
			if !tr.plays.Stored {
				continue
			}
			if by := tr.plays.Start - plays.Start; 2*by > tr.served[0].EndSec()-tr.served[0].StartSec() {
				note(tr, "start", fmt.Sprintf("%s after period %q does", seconds(by), id), "skip to there")
			}
		}
		for _, tr := range periods[id] {
			if !tr.plays.Stored {
				continue
			}
			if by := plays.End - tr.plays.End; 2*by > tr.served[0].EndSec()-tr.served[0].StartSec() {
				note(tr, "end", fmt.Sprintf("%s before period %q does", seconds(by), id), "stop there")
			}
		}
		for _, tr := range periods[id] {
			if !tr.plays.Stored && len(tr.withheld) > 0 {
				lines = append(lines, fmt.Sprintf("%s Representation %q has nothing stored where period %q plays: left out of the VOD",
					tr.ref.MediaType, tr.ref.RepID, id))
			}
		}
		for _, o := range order {
			if len(reps[o]) == 1 {
				lines = append(lines, fmt.Sprintf("%s Representation %s %ss %s", o.mediaType, reps[o][0], o.verb, o.rest))
				continue
			}
			lines = append(lines, fmt.Sprintf("%s Representations %s %s %s", o.mediaType, strings.Join(reps[o], ", "), o.verb, o.rest))
		}
	}
	return lines
}

// seconds writes a length of time as the other VOD warnings do.
func seconds(sec float64) string {
	return time.Duration(sec * float64(time.Second)).Round(time.Millisecond).String()
}
