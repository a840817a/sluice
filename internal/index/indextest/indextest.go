// Package indextest builds index fixtures for other packages' tests by
// committing segments the way ingest does, so a fixture is shaped by the same
// barrier and publish policy as the real index.
package indextest

import (
	"slices"
	"testing"

	"github.com/a840817a/sluice/internal/index"
)

// Seg is one segment to commit into one representation.
type Seg struct {
	Ref   index.RepRef
	State index.SegmentState
}

// Segs pairs each state with ref.
func Segs(ref index.RepRef, states ...index.SegmentState) []Seg {
	out := make([]Seg, len(states))
	for i, s := range states {
		out[i] = Seg{Ref: ref, State: s}
	}
	return out
}

// Publish commits segs in order and fails the test if any of them is still
// held back afterwards, for example by the A/V barrier waiting on a track that
// has no segment yet. A fixture whose segments never reach players would pass
// against output no player can play.
func Publish(t testing.TB, ci *index.ChannelIndex, segs ...Seg) {
	t.Helper()
	for _, s := range segs {
		ci.Commit(s.Ref, s.State)
	}
	snap := ci.Snapshot()
	missing := make(map[index.RepRef][]uint64)
	for _, s := range segs {
		published := snap.Published(s.Ref.PeriodID, s.Ref.ASID, s.Ref.RepID)
		if !slices.ContainsFunc(published, func(p index.SegmentState) bool { return p.SegNo == s.State.SegNo }) {
			missing[s.Ref] = append(missing[s.Ref], s.State.SegNo)
		}
	}
	for ref, nos := range missing {
		t.Fatalf("segments %v of %s/%s/%s were committed but not published", nos, ref.PeriodID, ref.ASID, ref.RepID)
	}
}

// Timescale is the timescale of the segments VideoIndex and AddAudio publish.
const Timescale = 48000

// VideoIndex returns an index that holds n published fMP4 segments of 4 s for
// each of repIDs, in the AdaptationSet "0" of periodID: what an HLS source's
// video is indexed as.
func VideoIndex(t testing.TB, periodID string, repIDs []string, n int) *index.ChannelIndex {
	t.Helper()
	ci := index.NewChannelIndex(index.PublishAVBarrier, index.Retention{})
	ci.Period(periodID).AS("0").SetMediaType("video")
	for _, repID := range repIDs {
		dir := "/data/ch1/periods/" + periodID + "/video_0/" + repID
		publishRun(t, ci, index.RepRef{PeriodID: periodID, ASID: "0", RepID: repID}, n, dir+"/x.m4s", dir+"/init.mp4")
	}
	return ci
}

// AddAudio publishes n fMP4 segments of 4 s for repID in the AdaptationSet "1"
// of periodID: what an HLS source's demuxed audio is indexed as.
func AddAudio(t testing.TB, ci *index.ChannelIndex, periodID, repID string, n int) {
	t.Helper()
	ci.Period(periodID).AS("1").SetMediaType("audio")
	publishRun(t, ci, index.RepRef{PeriodID: periodID, ASID: "1", RepID: repID}, n, "a.m4s", "ainit.mp4")
}

func publishRun(t testing.TB, ci *index.ChannelIndex, ref index.RepRef, n int, path, init string) {
	t.Helper()
	for i := range n {
		Publish(t, ci, Segs(ref, index.SegmentState{
			SegNo:     uint64(i),
			StartPTS:  int64(i) * 4 * Timescale,
			EndPTS:    int64(i+1) * 4 * Timescale,
			Timescale: Timescale,
			Path:      path,
			InitPath:  init,
		})...)
	}
}
