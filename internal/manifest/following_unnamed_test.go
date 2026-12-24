package manifest

import (
	"testing"

	"github.com/a840817a/sluice/internal/index"
	"github.com/a840817a/sluice/internal/index/indextest"
)

// A Representation the origin description does not name follows where the
// index says it does, whatever its media type: one stored from before the
// audio and video start does not make a VOD's length count from there.
func TestUnnamedFollowingRepresentationFollows(t *testing.T) {
	const t0 = 1000
	var segs []indextest.Seg
	for _, tr := range at(t0, video("p0", "v0", nos(2, 9)), audio("p0", "a0", nos(2, 9))) {
		segs = append(segs, tr.segs()...)
	}
	unnamed := trickTrack(nos(1, 9))
	unnamed.repID = "gone"
	for _, s := range at(t0, unnamed)[0].segs() {
		s.Ref.Follows = true
		segs = append(segs, s)
	}
	ci := index.NewChannelIndex(index.PublishImmediately, index.Retention{})
	indextest.Publish(t, ci, segs...)

	got := serve(t, followingOrigin("static", ""), ci.Snapshot(), holeConfig(ModeVOD))
	if got.duration != "PT16S" {
		t.Errorf("mediaPresentationDuration = %q, want PT16S:\n%s", got.duration, got.raw)
	}
}
