package presentation

import (
	"errors"
	"regexp"
	"strings"
	"testing"

	"github.com/a840817a/sluice/internal/gwurl"
	"github.com/a840817a/sluice/internal/hlsdesc"
	"github.com/a840817a/sluice/internal/hlsout"
	"github.com/a840817a/sluice/internal/index"
	"github.com/a840817a/sluice/internal/index/indextest"
	imdp "github.com/a840817a/sluice/internal/mpd"
)

// A segment the index committed but never published — a video segment whose
// audio never arrived before an origin reset, say — is not part of what the
// playlist can list. It must not open a gap in the media sequence at a period
// boundary, or the playlist cuts at the gap and loses whole periods.
//
// The index is built the way ingest builds it, through Commit under the A/V
// barrier, because that is where the committed-only segment comes from: once
// an audio AdaptationSet is known but has no segment, the barrier holds every
// later video segment back.
func TestUnpublishedSegmentAtAPeriodEdgeKeepsBothPeriods(t *testing.T) {
	ci := index.NewChannelIndex(index.PublishAVBarrier, index.Retention{})
	commit := func(period string, first, last, publishedTo uint64) {
		for n := first; n <= last; n++ {
			if n == publishedTo+1 {
				ci.Period(period).AS("1").SetMediaType(index.MediaAudio)
			}
			ci.Commit(index.RepRef{PeriodID: period, ASID: "0", RepID: "v0", MediaType: index.MediaVideo},
				index.SegmentState{SegNo: n, StartPTS: int64(n) * 90000, EndPTS: int64(n+1) * 90000, Timescale: 90000, Path: "/x/" + period})
		}
	}
	commit("0", 1, 5, 4) // segment 5 committed, never published
	commit("1", 1, 3, 3)

	periods := ci.Timeline("v0", nil)
	want := []string{"0/v0/1", "0/v0/2", "0/v0/3", "0/v0/4", "1/v0/1", "1/v0/2", "1/v0/3"}
	for _, vod := range []bool{true, false} {
		out := string(hlsout.Media(periods, hlsout.MediaOptions{GatewayBaseURL: "http://gw", ChannelID: "c", RepID: "v0", VOD: vod, TargetDuration: 1}))
		var got []string
		for _, m := range regexp.MustCompile(`/segments/(\S+)\.m4s`).FindAllStringSubmatch(out, -1) {
			got = append(got, m[1])
		}
		if strings.Join(got, " ") != strings.Join(want, " ") {
			t.Errorf("VOD=%v lists %v, want both periods' published segments %v\n%s", vod, got, want, out)
		}
	}
}

// A DASH source served as HLS lists its periods in the order its MPD does,
// each opened by its own init: the published one, not one still pending.
func TestHLSMediaFollowsTheDocumentOrderAndInitURLs(t *testing.T) {
	ci := index.NewChannelIndex(index.PublishAVBarrier, index.Retention{})
	for _, id := range []string{"2", "10"} {
		ref := index.RepRef{PeriodID: id, ASID: "0", RepID: "v", MediaType: index.MediaVideo}
		indextest.Publish(t, ci, indextest.Segs(ref, index.SegmentState{SegNo: 1, InitPath: "published", EndPTS: 1, Timescale: 1, Path: "/x.m4s"})...)
		// An audio AdaptationSet with no segment holds the barrier, so the
		// next video segment stays committed: the pending init.
		ci.Period(id).AS("1").SetMediaType(index.MediaAudio)
		ci.Commit(ref, index.SegmentState{SegNo: 2, InitPath: "pending"})
	}
	ch := Channel{
		ID: "c", Index: ci, VOD: true,
		ParsedMPD: &imdp.ParsedMPD{Periods: []*imdp.ParsedPeriod{{ID: "10"}, {ID: "2"}}},
		Tracks:    Tracks{ServesHLS: true, Variants: []hlsdesc.Variant{{RepID: "v", Bandwidth: 1}}},
	}
	out, err := testGenerator().Media(ch, "v")
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, line := range strings.Split(string(out), "\n") {
		if strings.HasPrefix(line, "#EXT-X-MAP:") || strings.Contains(line, "/segments/") {
			got = append(got, line)
		}
	}
	want := []string{
		`#EXT-X-MAP:URI="` + gwurl.InitURL("http://gw.test", "c", "10", "v") + `"`,
		gwurl.SegmentURL("http://gw.test", "c", "10", "v", 1, ".m4s"),
		`#EXT-X-MAP:URI="` + gwurl.InitURL("http://gw.test", "c", "2", "v") + `"`,
		gwurl.SegmentURL("http://gw.test", "c", "2", "v", 1, ".m4s"),
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Errorf("playlist lists\n%s\nwant\n%s\n\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"), out)
	}
}

func TestMasterRefusesWhatTheChannelCannotServe(t *testing.T) {
	g := testGenerator()
	encrypted := Channel{ID: "c1", Tracks: Tracks{ServesDASH: true}}
	if _, err := g.Master(encrypted); !errors.Is(err, ErrNotServed) {
		t.Errorf("encrypted DASH source: Master error = %v, want ErrNotServed", err)
	}
	undiscovered := Channel{ID: "c1", Tracks: Tracks{ServesHLS: true, ServesDASH: true}}
	if _, err := g.Master(undiscovered); !errors.Is(err, ErrNotReady) {
		t.Errorf("no tracks yet: Master error = %v, want ErrNotReady", err)
	}
	out, err := g.Master(fmp4HLSChannel(hlsIndex(t, "v0", 1)))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(out), "http://gw.test/v1/channels/c1/media/v0.m3u8") {
		t.Errorf("master does not point at v0's media playlist:\n%s", out)
	}
}

// A VOD stores nothing more, so its master playlist lists only the tracks
// that have a stored segment. The media playlist of one without is empty for
// good: a player that picks it has nothing to play, and Shaka 5.3.7 fails on
// the whole master.
//
// A live channel's master lists every audio and subtitle track, because one
// that has nothing stored yet may be stored later. Its variants are
// alternatives of one another, so once one of them has a stored segment the
// master leaves out those that have none: the same Shaka fails on a live
// master that lists a second variant its origin never served. While no
// variant is stored the master lists them all.
func TestMasterListsOnlyStoredTracks(t *testing.T) {
	g := testGenerator()
	channel := func(vod bool, stored ...string) Channel {
		ci := index.NewChannelIndex(index.PublishImmediately, index.Retention{})
		for _, repID := range stored {
			mediaType := map[byte]string{'v': index.MediaVideo, 'a': index.MediaAudio, 's': index.MediaText}[repID[0]]
			indextest.Publish(t, ci, indextest.Segs(index.RepRef{PeriodID: "p0", ASID: mediaType, RepID: repID, MediaType: mediaType}, index.SegmentState{
				SegNo: 1, StartPTS: 0, EndPTS: 2000, Timescale: 1000, Path: "/d/" + repID + ".m4s", InitPath: "/d/" + repID + "/init.mp4",
			})...)
		}
		return Channel{ID: "c1", Index: ci, VOD: vod, Tracks: Tracks{
			Variants: []hlsdesc.Variant{
				{RepID: "v0", Bandwidth: 1000, AudioGroup: "audio", SubtitleGroup: "subs"},
				{RepID: "v1", Bandwidth: 2000, AudioGroup: "audio", SubtitleGroup: "subs"},
			},
			Renditions: []hlsdesc.Rendition{
				{RepID: "a0", GroupID: "audio", Name: "ja", Default: true},
				{RepID: "a1", GroupID: "audio", Name: "en"},
			},
			Subtitles: []hlsdesc.Subtitle{{RepID: "s0", GroupID: "subs", Name: "ja"}},
			Ready:     true, ServesHLS: true, ServesDASH: true,
		}}
	}
	playlists := regexp.MustCompile(`media/(\w+)\.m3u8`)
	for _, tc := range []struct {
		name   string
		ch     Channel
		lists  string
		groups string // the group attributes a variant line keeps
	}{
		{"live with nothing stored lists every track", channel(false), "a0 a1 s0 v0 v1", `AUDIO="audio",SUBTITLES="subs"`},
		{"live with no video stored lists every variant", channel(false, "a0"), "a0 a1 s0 v0 v1", `AUDIO="audio",SUBTITLES="subs"`},
		{"live leaves out a variant with nothing stored beside a stored one", channel(false, "v0", "a0"), "a0 a1 s0 v0", `AUDIO="audio",SUBTITLES="subs"`},
		{"live with every variant stored", channel(false, "v0", "v1"), "a0 a1 s0 v0 v1", `AUDIO="audio",SUBTITLES="subs"`},
		{"a VOD lists the stored ones", channel(true, "v0", "a0"), "a0 v0", `AUDIO="audio"`},
		{"a VOD with every track stored", channel(true, "v0", "v1", "a0", "a1", "s0"), "a0 a1 s0 v0 v1", `AUDIO="audio",SUBTITLES="subs"`},
		{"a VOD without stored audio names no audio group", channel(true, "v1"), "v1", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			out, err := g.Master(tc.ch)
			if err != nil {
				t.Fatal(err)
			}
			var got []string
			for _, m := range playlists.FindAllStringSubmatch(string(out), -1) {
				got = append(got, m[1])
			}
			if strings.Join(got, " ") != tc.lists {
				t.Errorf("master lists %q, want %q:\n%s", strings.Join(got, " "), tc.lists, out)
			}
			for _, line := range strings.Split(string(out), "\n") {
				if !strings.HasPrefix(line, "#EXT-X-STREAM-INF:") {
					continue
				}
				kept := ""
				if i := strings.Index(line, "AUDIO="); i >= 0 {
					kept = line[i:]
				} else if i := strings.Index(line, "SUBTITLES="); i >= 0 {
					kept = line[i:]
				}
				if kept != tc.groups {
					t.Errorf("variant line names groups %q, want %q:\n%s", kept, tc.groups, out)
				}
			}
		})
	}

	// Without a stored variant there is nothing HLS can play.
	if _, err := g.Master(channel(true, "a0")); !errors.Is(err, ErrNotServed) {
		t.Errorf("a VOD with no stored video: Master error = %v, want ErrNotServed", err)
	}
}

func TestMediaRefusesWhatTheChannelCannotServe(t *testing.T) {
	g := testGenerator()
	if _, err := g.Media(Channel{ID: "c1", Tracks: Tracks{ServesDASH: true}}, "v0"); !errors.Is(err, ErrNotServed) {
		t.Errorf("encrypted DASH source: Media error = %v, want ErrNotServed", err)
	}
	if _, err := g.Media(fmp4HLSChannel(hlsIndex(t, "v0", 1)), "nope"); !errors.Is(err, ErrNotServed) {
		t.Errorf("unknown representation: Media error = %v, want ErrNotServed", err)
	}
}

func segmentCount(playlist []byte) int {
	return strings.Count(string(playlist), "#EXTINF:")
}

// A live playlist lists the configured window — 120s of 4s segments — while a
// channel that keeps everything, or has become VOD, lists every segment.
func TestMediaWindow(t *testing.T) {
	g := testGenerator()
	ch := fmp4HLSChannel(hlsIndex(t, "v0", 40))

	for _, tc := range []struct {
		name         string
		keepAll, vod bool
		want         int
		wantEndList  bool
	}{
		{"live", false, false, 30, false},
		{"keep all", true, false, 40, false},
		{"VOD", false, true, 40, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ch.KeepAll, ch.VOD = tc.keepAll, tc.vod
			out, err := g.Media(ch, "v0")
			if err != nil {
				t.Fatal(err)
			}
			if got := segmentCount(out); got != tc.want {
				t.Errorf("lists %d segments, want %d", got, tc.want)
			}
			if got := strings.Contains(string(out), "#EXT-X-ENDLIST"); got != tc.wantEndList {
				t.Errorf("ENDLIST = %v, want %v", got, tc.wantEndList)
			}
		})
	}
}

// RFC 8216 forbids a playlist's target duration from shrinking between
// reloads, so once a long segment has been advertised the target stays.
func TestMediaTargetDurationNeverShrinks(t *testing.T) {
	g := testGenerator()
	long := index.NewChannelIndex(index.PublishAVBarrier, index.Retention{})
	indextest.Publish(t, long, indextest.Segs(index.RepRef{PeriodID: "0", ASID: "0", RepID: "v0", MediaType: index.MediaVideo},
		index.SegmentState{SegNo: 0, EndPTS: 10000, Timescale: 1000, Path: "/d/0.m4s", InitPath: "/d/init.mp4"})...)

	first, err := g.Media(fmp4HLSChannel(long), "v0")
	if err != nil {
		t.Fatal(err)
	}
	later, err := g.Media(fmp4HLSChannel(hlsIndex(t, "v0", 3)), "v0")
	if err != nil {
		t.Fatal(err)
	}
	td := regexp.MustCompile(`#EXT-X-TARGETDURATION:(\d+)`)
	if a, b := td.FindSubmatch(first), td.FindSubmatch(later); a == nil || b == nil || string(a[1]) != "10" || string(b[1]) != "10" {
		t.Errorf("target durations %q then %q, want 10 both times", a, b)
	}
}

// A channel deleted and created again under the same ID is a new channel: it
// must not be held to the target duration the old one advertised.
func TestForgetChannelDropsItsTargetDuration(t *testing.T) {
	g := testGenerator()
	long := index.NewChannelIndex(index.PublishAVBarrier, index.Retention{})
	indextest.Publish(t, long, indextest.Segs(index.RepRef{PeriodID: "0", ASID: "0", RepID: "v0", MediaType: index.MediaVideo},
		index.SegmentState{SegNo: 0, EndPTS: 10000, Timescale: 1000, Path: "/d/0.m4s", InitPath: "/d/init.mp4"})...)
	if _, err := g.Media(fmp4HLSChannel(long), "v0"); err != nil {
		t.Fatal(err)
	}

	g.ForgetChannel("c1")

	later, err := g.Media(fmp4HLSChannel(hlsIndex(t, "v0", 3)), "v0")
	if err != nil {
		t.Fatal(err)
	}
	if m := regexp.MustCompile(`#EXT-X-TARGETDURATION:(\d+)`).FindSubmatch(later); m == nil || string(m[1]) != "4" {
		t.Errorf("target duration after ForgetChannel = %q, want 4", m)
	}
}
