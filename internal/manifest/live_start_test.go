package manifest

import (
	"testing"
	"time"

	"github.com/a840817a/sluice/internal/hlsdesc"
	"github.com/a840817a/sluice/internal/index"
	"github.com/a840817a/sluice/internal/index/indextest"
	imdp "github.com/a840817a/sluice/internal/mpd"
)

var liveBegan = time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)

// liveStartMPD is the manifest of an HLS source with n 4 s segments stored,
// under a window of 12 s, in mode.
func liveStartMPD(t *testing.T, n int, mode Mode, edit func(*GeneratorConfig)) *imdp.ParsedMPD {
	t.Helper()
	ci := cmafIndex(t, "0", []string{"v0", "v1"}, n)
	commitAudioAS(t, ci, "0", "a0", n)
	snap := ci.Snapshot()
	cfg := GeneratorConfig{
		Mode: mode, GatewayBaseURL: "https://gw.example.com", ChannelID: "ch1",
		Window:            index.Window{Depth: 12 * time.Second},
		StaticIngestStart: liveBegan.Add(time.Hour),
		LiveStarts:        map[string]hlsdesc.LiveStart{"0": {At: liveBegan}},
	}
	if edit != nil {
		edit(&cfg)
	}
	return generateParsed(t, DescribeHLSTracks(testVariants(), snap, HLSTrackOptions{
		ASID: "0", MediaType: imdp.MediaVideo, MimeType: "video/mp4",
		Audio: []hlsdesc.Rendition{{RepID: "a0"}}, AudioASID: "1",
	}), snap, cfg)
}

func generateParsed(t *testing.T, orig *imdp.ParsedMPD, snap index.Snapshot, cfg GeneratorConfig) *imdp.ParsedMPD {
	t.Helper()
	out, err := Generate(orig, snap, cfg)
	if err != nil {
		t.Fatalf("Generate: %v", err)
	}
	p, err := imdp.Parse(out)
	if err != nil {
		t.Fatalf("parse: %v\n%s", err, out)
	}
	return p
}

// presented is, for each Representation of period i, the second of the
// presentation its first listed segment is at.
func presented(t *testing.T, p *imdp.ParsedMPD, i int) map[string]float64 {
	t.Helper()
	out := make(map[string]float64)
	for _, as := range p.Periods[i].AdaptationSets {
		for _, rep := range as.Representations {
			tmpl := rep.SegTemplate
			if tmpl == nil || len(tmpl.Timeline) == 0 {
				t.Fatalf("no timeline on %s", rep.ID)
			}
			at := (float64(tmpl.Timeline[0].T) - float64(tmpl.PresentationTimeOffset)) / float64(tmpl.Timescale)
			out[rep.ID] = p.Periods[i].Start.Seconds() + at
		}
	}
	return out
}

// A segment keeps its place in a live HLS source's presentation while the
// window moves on, and the presentation the moment it began.
func TestLiveHLSSourceKeepsItsTimelineAsTheWindowMoves(t *testing.T) {
	for n, first := range map[int]float64{3: 0, 4: 4, 10: 28} {
		p := liveStartMPD(t, n, ModeLive, nil)
		if !p.AvailabilityStartTime.Equal(liveBegan) {
			t.Errorf("%d stored: availabilityStartTime = %v, want %v", n, p.AvailabilityStartTime, liveBegan)
		}
		for rep, at := range presented(t, p, 0) {
			if at != first {
				t.Errorf("%d stored: %s starts at %v s, want %v", n, rep, at, first)
			}
		}
	}
}

// The measured start stands however near the first listed segment it is: the
// window, listing from 4 s on, may have moved on by less than a segment.
func TestLiveHLSSourceGoesByTheMeasuredStart(t *testing.T) {
	for _, measured := range []float64{0, 2.5, 3.5} {
		p := liveStartMPD(t, 4, ModeLive, func(cfg *GeneratorConfig) {
			cfg.LiveStarts["0"] = hlsdesc.LiveStart{At: liveBegan, MediaSec: measured}
		})
		if got := presented(t, p, 0)["v0"]; got != 4-measured {
			t.Errorf("measured %v: the first segment is at %v s, want %v", measured, got, 4-measured)
		}
	}
}

// Audio and video seldom start at the same instant. What the window lists
// first then starts a little after the Period does or, once it has moved on,
// well after, and neither moves the Period's media time.
func TestLiveHLSSourceKeepsItsTimelineWhenAudioStartsLater(t *testing.T) {
	const late = 1008 // 21 ms, one AAC frame
	for n, first := range map[int]float64{3: 0, 4: 4, 5: 8} {
		ci := cmafIndex(t, "0", []string{"v0"}, n)
		for i := range n {
			indextest.Publish(t, ci, indextest.Segs(index.RepRef{PeriodID: "0", ASID: "1", RepID: "a0", MediaType: index.MediaAudio}, index.SegmentState{
				SegNo: uint64(i), StartPTS: int64(i)*4*cmafTimescale + late, EndPTS: int64(i+1)*4*cmafTimescale + late,
				Timescale: cmafTimescale, Path: "a.m4s", InitPath: "ainit.mp4",
			})...)
		}
		snap := ci.Snapshot()
		p := generateParsed(t, DescribeHLSTracks(testVariants()[:1], snap, HLSTrackOptions{
			ASID: "0", MediaType: imdp.MediaVideo, MimeType: "video/mp4",
			Audio: []hlsdesc.Rendition{{RepID: "a0"}}, AudioASID: "1",
		}), snap, GeneratorConfig{
			Mode: ModeLive, GatewayBaseURL: "https://gw.example.com", ChannelID: "ch1",
			Window:     index.Window{Depth: 12 * time.Second},
			LiveStarts: map[string]hlsdesc.LiveStart{"0": {At: liveBegan}},
		})
		got := presented(t, p, 0)
		if got["v0"] != first || got["a0"] != first+float64(late)/cmafTimescale {
			t.Errorf("%d stored: the video starts at %v s and the audio at %v, want %v and 21 ms later", n, got["v0"], got["a0"], first)
		}
	}
}

// Once its source has ended, what was live keeps its timeline until the VOD
// is published. A VOD, and an asset finished from the start, has no live one.
func TestOnlyALivePresentationGoesByItsLiveStart(t *testing.T) {
	ended := liveStartMPD(t, 10, ModeStaticIngesting, func(cfg *GeneratorConfig) { cfg.EndedLive = true })
	if !ended.AvailabilityStartTime.Equal(liveBegan) {
		t.Errorf("ended live: availabilityStartTime = %v, want %v", ended.AvailabilityStartTime, liveBegan)
	}
	asset := liveStartMPD(t, 10, ModeStaticIngesting, nil)
	if want := liveBegan.Add(time.Hour); !asset.AvailabilityStartTime.Equal(want) {
		t.Errorf("finished asset: availabilityStartTime = %v, want the ingest start %v", asset.AvailabilityStartTime, want)
	}
	if vod := liveStartMPD(t, 10, ModeVOD, nil); !vod.AvailabilityStartTime.IsZero() {
		t.Errorf("VOD: availabilityStartTime = %v, want none", vod.AvailabilityStartTime)
	}
}

// Each time the origin started over, its media follows in a Period that
// starts when that happened, also once the first is no longer listed.
func TestLiveHLSSourcePeriodsStartWhenTheyBegan(t *testing.T) {
	ci := cmafIndex(t, "1", []string{"v0"}, 2)
	snap := ci.Snapshot()
	cfg := GeneratorConfig{
		Mode: ModeLive, GatewayBaseURL: "https://gw.example.com", ChannelID: "ch1",
		LiveStarts: map[string]hlsdesc.LiveStart{
			"0": {At: liveBegan, MediaSec: 500},
			"1": {At: liveBegan.Add(90 * time.Second)},
		},
	}
	p := generateParsed(t, DescribeHLSTracks(testVariants(), snap, synthOpts()), snap, cfg)
	if !p.AvailabilityStartTime.Equal(liveBegan) {
		t.Errorf("availabilityStartTime = %v, want %v", p.AvailabilityStartTime, liveBegan)
	}
	if got := presented(t, p, 0)["v0"]; got != 90 {
		t.Errorf("the period's first segment is at %v s, want 90", got)
	}
}
