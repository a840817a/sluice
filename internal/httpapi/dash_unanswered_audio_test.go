package httpapi

import (
	"slices"
	"testing"
	"time"

	ch "github.com/a840817a/sluice/internal/channel"
	"github.com/a840817a/sluice/internal/config"
	"github.com/a840817a/sluice/internal/index"
)

// From segment 9 on the origin leaves every audio request unanswered. The
// head moves one segment every 2 s through segment 12, and the video of
// segment 13 is then published within 3 s.
func TestLiveVideoIsFetchedWhileAudioRequestsAreUnanswered(t *testing.T) {
	f := newFixture(t, withConfig(func(c *config.Config) {
		c.Origin.PollInterval = 100 * time.Millisecond
		c.Window.Depth = 120 * time.Second
	}))
	o := startAVOrigin(t, 8)
	f.createChannel("c", ch.Config{SourceURL: o.srv.URL + "/manifest.mpd", Enabled: true})
	published := func(repID string, segNo uint64) bool {
		var found bool
		f.servingIndex("c").ForEachRep(func(ref index.RepRef, rep *index.RepresentationState) {
			if ref.RepID == repID {
				found = found || slices.ContainsFunc(rep.Published(), func(s index.SegmentState) bool { return s.SegNo == segNo })
			}
		})
		return found
	}
	waitFor(t, "segment 8 of both tracks", func() bool { return published("v0", 8) && published("a0", 8) })

	o.silentFrom.Store(9)
	for head := int32(9); head <= 12; head++ {
		o.head.Store(head)
		stays(t, "video segment 8 being published", 2*time.Second, func() bool { return published("v0", 8) })
	}
	o.head.Store(13)
	waitWithin(t, "video segment 13", 3*time.Second, func() bool { return published("v0", 13) })
}
