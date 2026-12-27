package presentation

import (
	"encoding/base64"
	"encoding/binary"
	"errors"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"
	"unicode/utf16"

	"github.com/a840817a/sluice/internal/config"
	"github.com/a840817a/sluice/internal/hlsdesc"
	"github.com/a840817a/sluice/internal/hlsingest"
	"github.com/a840817a/sluice/internal/index"
	"github.com/a840817a/sluice/internal/index/indextest"
	imdp "github.com/a840817a/sluice/internal/mpd"
)

func testGenerator() *Generator {
	var cfg config.Config
	cfg.Server.BaseURL = "http://gw.test"
	cfg.Window.Depth = 120 * time.Second
	cfg.Window.SafeEdgeBuffer = 6 * time.Second
	cfg.Origin.PollInterval = 2 * time.Second
	return NewGenerator(cfg)
}

// hlsIndex holds n published fMP4 segments of one video representation of an
// HLS source, in the AdaptationSet the HLS ingest writes video to.
func hlsIndex(t testing.TB, repID string, n int) *index.ChannelIndex {
	t.Helper()
	ci := index.NewChannelIndex(index.PublishImmediately, index.Retention{})
	ref := index.RepRef{PeriodID: "0", ASID: hlsingest.VideoASID, RepID: repID, MediaType: index.MediaVideo}
	for i := 0; i < n; i++ {
		indextest.Publish(t, ci, indextest.Segs(ref, index.SegmentState{
			SegNo: uint64(i), StartPTS: int64(i) * 4000, EndPTS: int64(i+1) * 4000, Timescale: 1000,
			Path: "/d/" + repID + ".m4s", InitPath: "/d/" + repID + "/init.mp4",
		})...)
	}
	return ci
}

func fmp4HLSChannel(ci *index.ChannelIndex) Channel {
	return Channel{
		ID: "c1", Index: ci, IsHLSSource: true, ConfigIsHLS: true,
		StaticIngestStart: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC),
		Tracks: Tracks{
			Variants:  []hlsdesc.Variant{{RepID: "v0", Bandwidth: 1000000, Codecs: "avc1.4d401f", Width: 1280, Height: 720}},
			Ready:     true,
			ServesHLS: true, ServesDASH: true,
		},
	}
}

// A channel that is static ingesting lists the oldest run of its segments, as
// an asset still downloading is meant to be whole. One whose live source has
// ended lists the newest, as it did while it was live.
func TestDASHOfAnEndedLiveSourceListsTheNewestRun(t *testing.T) {
	ci := index.NewChannelIndex(index.PublishImmediately, index.Retention{})
	ref := index.RepRef{PeriodID: "0", ASID: hlsingest.VideoASID, RepID: "v0", MediaType: index.MediaVideo}
	for _, n := range []uint64{0, 1, 2, 4, 5} { // 3 was lost
		indextest.Publish(t, ci, indextest.Segs(ref, index.SegmentState{
			SegNo: n, StartPTS: int64(n) * 4000, EndPTS: int64(n+1) * 4000, Timescale: 1000,
			Path: "/d/v0.m4s", InitPath: "/d/v0/init.mp4",
		})...)
	}
	for _, tc := range []struct {
		name        string
		endedLive   bool
		startNumber string
		timeline    string // its one entry: the first segment's time, and how many follow it
	}{
		{"a finished asset still downloading", false, `startNumber="0"`, `<S t="0" d="4000" r="2"`},
		{"a live source that ended", true, `startNumber="4"`, `<S t="16000" d="4000" r="1"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ch := fmp4HLSChannel(ci)
			ch.StaticIngesting = true
			ch.EndedLive = tc.endedLive
			out, err := testGenerator().DASHNow(ch)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(string(out), tc.startNumber) {
				t.Errorf("manifest does not start at %s:\n%s", tc.startNumber, out)
			}
			if !strings.Contains(string(out), tc.timeline) || strings.Count(string(out), "<S ") != 1 {
				t.Errorf("manifest does not list exactly %s:\n%s", tc.timeline, out)
			}
		})
	}
}

// playReadyLAURLs returns the LA_URL of every PlayReady header in doc. Each
// sits base64-encoded, as UTF-16LE, inside an <mspr:pro> element.
func playReadyLAURLs(doc string) []string {
	var out []string
	for _, m := range regexp.MustCompile(`(?s)<mspr:pro>(.*?)</mspr:pro>`).FindAllStringSubmatch(doc, -1) {
		raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(m[1]))
		if err != nil || len(raw)%2 != 0 {
			continue
		}
		u := make([]uint16, len(raw)/2)
		for i := range u {
			u[i] = binary.LittleEndian.Uint16(raw[2*i:])
		}
		hdr := string(utf16.Decode(u))
		if i := strings.Index(hdr, "<LA_URL>"); i >= 0 {
			if j := strings.Index(hdr[i:], "</LA_URL>"); j >= 0 {
				out = append(out, hdr[i+len("<LA_URL>"):i+j])
			}
		}
	}
	return out
}

func attr(t *testing.T, mpd []byte, name string) string {
	t.Helper()
	m := regexp.MustCompile(`\b` + name + `="([^"]*)"`).FindSubmatch(mpd)
	if m == nil {
		return ""
	}
	return string(m[1])
}

func TestDASHRefusesWhatTheChannelCannotServe(t *testing.T) {
	g := testGenerator()
	for _, tc := range []struct {
		name string
		ch   Channel
		want error
	}{
		{"MPEG-TS HLS source", Channel{ID: "c1", Index: hlsIndex(t, "v0", 3), IsHLSSource: true, Tracks: Tracks{ServesHLS: true}}, ErrNotServed},
		{"DASH source before its first MPD", Channel{ID: "c1", Index: index.NewChannelIndex(index.PublishImmediately, index.Retention{}), Tracks: Tracks{ServesHLS: true, ServesDASH: true}}, ErrNotReady},
		{"fMP4 HLS source with nothing published", fmp4HLSChannel(index.NewChannelIndex(index.PublishImmediately, index.Retention{})), ErrNotReady},
	} {
		t.Run(tc.name, func(t *testing.T) {
			out, err := g.DASHNow(tc.ch)
			if !errors.Is(err, tc.want) || out != nil {
				t.Fatalf("DASHNow = %d bytes, %v; want nil, %v", len(out), err, tc.want)
			}
			if strings.HasPrefix(err.Error(), "output not") {
				t.Errorf("error %q reads as the sentinel, want the reason a player sees", err)
			}
		})
	}
}

// An fMP4 HLS source has no MPD; the one DASH serves is synthesized from its
// variants and published segments, live until the channel is VOD.
func TestDASHSynthesizesAnHLSSourcesMPD(t *testing.T) {
	g := testGenerator()
	ch := fmp4HLSChannel(hlsIndex(t, "v0", 5))

	live, err := g.DASHNow(ch)
	if err != nil {
		t.Fatalf("live: %v", err)
	}
	if got := attr(t, live, "type"); got != "dynamic" {
		t.Errorf("live type = %q, want dynamic", got)
	}
	if !strings.Contains(string(live), `id="v0"`) {
		t.Errorf("live MPD does not list representation v0:\n%s", live)
	}

	ch.VOD = true
	vod, err := g.DASHNow(ch)
	if err != nil {
		t.Fatalf("vod: %v", err)
	}
	if got := attr(t, vod, "type"); got != "static" {
		t.Errorf("VOD type = %q, want static", got)
	}
	// A VOD asset lasts as long as its published segments: five of 4s.
	if got := attr(t, vod, "mediaPresentationDuration"); got != "PT20S" {
		t.Errorf("VOD mediaPresentationDuration = %q, want PT20S", got)
	}
}

// An HLS source given as a media playlist has no master playlist, so no
// variant carries CODECS. A DASH Representation without @codecs is one no
// player can choose (Shaka fails with 4032), so the codecs come from the init
// segment the gateway stored instead.
func TestDASHOfAnHLSSourceWithoutCODECSNamesItsInitsCodecs(t *testing.T) {
	init, err := os.ReadFile("../../testdata/cenc/clear/video/avc1/init.mp4")
	if err != nil {
		t.Fatal(err)
	}
	initPath := t.TempDir() + "/init.mp4"
	if err := os.WriteFile(initPath, init, 0o644); err != nil {
		t.Fatal(err)
	}
	ci := index.NewChannelIndex(index.PublishImmediately, index.Retention{})
	ref := index.RepRef{PeriodID: "0", ASID: hlsingest.VideoASID, RepID: "v0", MediaType: index.MediaVideo}
	for i := 0; i < 3; i++ {
		indextest.Publish(t, ci, indextest.Segs(ref, index.SegmentState{
			SegNo: uint64(i), StartPTS: int64(i) * 4000, EndPTS: int64(i+1) * 4000, Timescale: 1000,
			Path: "/d/v0.m4s", InitPath: initPath,
		})...)
	}
	ch := fmp4HLSChannel(ci)
	ch.VOD = true
	ch.Tracks.Variants[0].Codecs = ""

	out, err := testGenerator().DASHNow(ch)
	if err != nil {
		t.Fatal(err)
	}
	// What Bento4's mp4info reports for this init.
	if got := attr(t, out, "codecs"); got != "avc1.42D00B" {
		t.Errorf("codecs = %q, want avc1.42D00B:\n%s", got, out)
	}
}

// What an fMP4 HLS source's manifest is comes from the channel's facts alone:
// a VOD is static with no live anchor or update fields, and a source still
// being downloaded is dynamic with a day of time shift anchored at the moment
// ingestion started.
func TestDASHModeOfAnHLSSourceFollowsTheChannel(t *testing.T) {
	g := testGenerator()
	start := time.Date(2026, 3, 4, 5, 6, 7, 0, time.UTC)

	t.Run("vod", func(t *testing.T) {
		ch := fmp4HLSChannel(hlsIndex(t, "v0", 5))
		ch.VOD = true
		ch.StaticIngestStart = start
		out, err := g.DASHNow(ch)
		if err != nil {
			t.Fatal(err)
		}
		if got := attr(t, out, "type"); got != "static" {
			t.Errorf("type = %q, want static", got)
		}
		for _, name := range []string{"availabilityStartTime", "minimumUpdatePeriod", "timeShiftBufferDepth"} {
			if got := attr(t, out, name); got != "" {
				t.Errorf("%s = %q, want none on a static MPD", name, got)
			}
		}
	})

	t.Run("static ingesting", func(t *testing.T) {
		ch := fmp4HLSChannel(hlsIndex(t, "v0", 5))
		ch.StaticIngesting = true
		ch.StaticIngestStart = start
		out, err := g.DASHNow(ch)
		if err != nil {
			t.Fatal(err)
		}
		if got := attr(t, out, "type"); got != "dynamic" {
			t.Errorf("type = %q, want dynamic", got)
		}
		if got := attr(t, out, "timeShiftBufferDepth"); got != "PT86400S" {
			t.Errorf("timeShiftBufferDepth = %q, want PT86400S", got)
		}
		if got := attr(t, out, "availabilityStartTime"); !strings.HasPrefix(got, "2026-03-04T05:06:07") {
			t.Errorf("availabilityStartTime = %q, want the ingest start 2026-03-04T05:06:07", got)
		}
	})
}

// A period that still waits for its audio or its video is not listed, and
// with no other there is no manifest yet. A VOD waits for nothing.
func TestDASHLeavesOutAPendingPeriod(t *testing.T) {
	ci := hlsIndex(t, "v0", 5)
	indextest.Publish(t, ci, indextest.Segs(
		index.RepRef{PeriodID: "1", ASID: hlsingest.VideoASID, RepID: "v0", MediaType: index.MediaVideo},
		index.SegmentState{SegNo: 0, EndPTS: 4000, Timescale: 1000, Path: "/d/v0.m4s", InitPath: "/d/v0/init.mp4"})...)
	ch := fmp4HLSChannel(ci)
	pending := []string{"1"}
	ch.LiveStarts = func(index.Snapshot, []string) (map[string]hlsdesc.LiveStart, []string) {
		return map[string]hlsdesc.LiveStart{"0": {At: time.Date(2026, 3, 4, 5, 6, 7, 0, time.UTC)}}, pending
	}
	out, err := testGenerator().DASHNow(ch)
	if err != nil {
		t.Fatal(err)
	}
	if n := strings.Count(string(out), "<Period "); n != 1 || !strings.Contains(string(out), `id="0"`) {
		t.Errorf("%d periods listed, want period 0 alone:\n%s", n, out)
	}

	pending = []string{"0", "1"}
	if _, err := testGenerator().DASHNow(ch); !errors.Is(err, ErrNotReady) {
		t.Errorf("err = %v with every period pending, want ErrNotReady", err)
	}
	ch.VOD = true
	if _, err := testGenerator().DASHNow(ch); err != nil {
		t.Errorf("VOD: %v", err)
	}
}

// A channel that keeps every segment offers a day of time shift instead of the
// configured window.
func TestDASHWindowFollowsKeepAll(t *testing.T) {
	g := testGenerator()
	ch := fmp4HLSChannel(hlsIndex(t, "v0", 5))

	windowed, err := g.DASHNow(ch)
	if err != nil {
		t.Fatal(err)
	}
	ch.KeepAll = true
	all, err := g.DASHNow(ch)
	if err != nil {
		t.Fatal(err)
	}
	if got := attr(t, windowed, "timeShiftBufferDepth"); got != "PT120S" {
		t.Errorf("windowed timeShiftBufferDepth = %q, want PT120S", got)
	}
	if got := attr(t, all, "timeShiftBufferDepth"); got != "PT86400S" {
		t.Errorf("keep-all timeShiftBufferDepth = %q, want PT86400S", got)
	}
}

// Only the DRM systems a channel enables are signalled, and PlayReady's
// license acquisition points at the gateway's license proxy.
const widevineSystemID = "edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"

func TestDASHSignalsOnlyEnabledDRM(t *testing.T) {
	data, err := os.ReadFile("../../testdata/manifest.mpd")
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	p, err := imdp.Parse(data)
	if err != nil {
		t.Fatalf("parse fixture: %v", err)
	}
	// Every Representation is stored: a VOD names no other.
	ci := index.NewChannelIndex(index.PublishImmediately, index.Retention{})
	var segs []indextest.Seg
	for _, period := range p.Periods {
		for _, as := range period.AdaptationSets {
			for _, rep := range as.Representations {
				ref := index.RepRef{PeriodID: period.ID, ASID: as.ID, RepID: rep.ID, MediaType: string(as.MediaType)}
				segs = append(segs, indextest.Segs(ref, index.SegmentState{SegNo: 1, StartPTS: 0, EndPTS: 2000, Timescale: 1000})...)
			}
		}
	}
	indextest.Publish(t, ci, segs...)
	ch := Channel{
		ID: "c1", Index: ci, ParsedMPD: p,
		Tracks: TracksFromMPD(p), PlayReady: true, VOD: true,
	}

	out, err := testGenerator().DASHNow(ch)
	if err != nil {
		t.Fatal(err)
	}
	const want = "http://gw.test/v1/channels/c1/license/playready"
	urls := playReadyLAURLs(string(out))
	if len(urls) == 0 {
		t.Error("enabled PlayReady is not signalled")
	}
	for _, u := range urls {
		if u != want {
			t.Errorf("PlayReady LA_URL = %q, want the gateway's proxy %q", u, want)
		}
	}
	if strings.Contains(string(out), widevineSystemID) {
		t.Error("disabled Widevine is still signalled")
	}
}
