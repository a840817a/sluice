package presentation

import (
	"reflect"
	"slices"
	"sort"
	"strings"
	"testing"

	"github.com/a840817a/sluice/internal/hlsdesc"
	"github.com/a840817a/sluice/internal/hlsingest"
	"github.com/a840817a/sluice/internal/index"
	imdp "github.com/a840817a/sluice/internal/mpd"
)

// A player picks a video quality by itself, so a VOD does not offer one that
// misses more than 10 s at the start or the end of a period, unless no other
// covers the period. It picks among the audio of one AdaptationSet too, so the
// DASH manifest does not list a short one there; one with an AdaptationSet of
// its own is offered.
func TestVODLeavesOutShortVideoQualities(t *testing.T) {
	q := func(period, rep string, first, last int) unevenTrack {
		return unevenTrack{period: period, as: "0", mediaType: index.MediaVideo, rep: rep, first: first, last: last}
	}
	a := func(period, rep string, first, last int) unevenTrack {
		return unevenTrack{period: period, as: "1", mediaType: index.MediaAudio, rep: rep, first: first, last: last}
	}
	own := func(tr unevenTrack) unevenTrack { tr.as = "2"; return tr }
	untimed := func(tr unevenTrack) unevenTrack { tr.untimed = true; return tr }
	// 1000 s in, and from segment at on 1000 s earlier.
	in1000 := func(tr unevenTrack) unevenTrack { tr.shiftMs = 1000_000; return tr }
	back := func(tr unevenTrack, at int) unevenTrack { tr.back = at; return in1000(tr) }
	ts := func(tr unevenTrack) unevenTrack { tr.ts = true; return tr }
	for _, tc := range []struct {
		name     string
		tracks   []unevenTrack
		want     []string // "period/rep" left out of the DASH manifest
		variants []string // of v0 and v1, in the HLS master
	}{
		{"both whole", []unevenTrack{q("p0", "v0", 1, 20), q("p0", "v1", 1, 20), a("p0", "a0", 1, 20)}, nil, []string{"v0", "v1"}},
		{"one ends 10 s early", []unevenTrack{q("p0", "v0", 1, 20), q("p0", "v1", 1, 15), a("p0", "a0", 1, 20)}, nil, []string{"v0", "v1"}},
		{"one ends 12 s early", []unevenTrack{q("p0", "v0", 1, 20), q("p0", "v1", 1, 14), a("p0", "a0", 1, 20)}, []string{"p0/v1"}, []string{"v0"}},
		{"one starts 10 s late", []unevenTrack{q("p0", "v0", 1, 20), q("p0", "v1", 6, 20), a("p0", "a0", 1, 20)}, nil, []string{"v0", "v1"}},
		{"one starts 12 s late", []unevenTrack{q("p0", "v0", 7, 20), q("p0", "v1", 1, 20), a("p0", "a0", 1, 20)}, []string{"p0/v0"}, []string{"v1"}},
		{"shorter than the other, but not than the VOD",
			[]unevenTrack{q("p0", "v0", 1, 20), q("p0", "v1", 1, 12), a("p0", "a0", 1, 12)}, nil, []string{"v0", "v1"}},
		{"none covers the period: both are offered",
			[]unevenTrack{q("p0", "v0", 1, 12), q("p0", "v1", 9, 20), a("p0", "a0", 1, 20)}, nil, []string{"v0", "v1"}},
		{"one without timing: nothing to judge the other by",
			[]unevenTrack{untimed(q("p0", "v0", 1, 20)), q("p0", "v1", 1, 5), q("p0", "v2", 1, 20), a("p0", "a0", 1, 20)}, nil, []string{"v0", "v1"}},
		{"a short audio with an AdaptationSet of its own is offered",
			[]unevenTrack{q("p0", "v0", 1, 20), q("p0", "v1", 1, 20), a("p0", "a0", 1, 20), own(a("p0", "a1", 1, 5))}, nil, []string{"v0", "v1"}},
		{"one that shares it with a whole one is not listed, and takes no variant with it",
			[]unevenTrack{q("p0", "v0", 1, 20), q("p0", "v1", 1, 20), a("p0", "v1", 1, 5), a("p0", "a0", 1, 20)}, []string{"p0/v1"}, []string{"v0", "v1"}},
		{"unless it misses no more than 10 s",
			[]unevenTrack{q("p0", "v0", 1, 20), q("p0", "v1", 1, 20), a("p0", "a0", 1, 20), a("p0", "a1", 1, 15)}, nil, []string{"v0", "v1"}},
		{"an audio without timing does not stop a short quality from being left out",
			[]unevenTrack{q("p0", "v0", 1, 20), q("p0", "v1", 1, 5), untimed(a("p0", "a0", 1, 20))}, []string{"p0/v1"}, []string{"v0"}},
		// Measured from its first start to its last end, the whole quality was
		// the one that seemed short, and the VOD offered only the other.
		{"a whole one whose time goes back is offered, beside one that lacks what follows",
			[]unevenTrack{back(q("p0", "v0", 1, 20), 11), in1000(q("p0", "v1", 1, 10)), back(a("p0", "a0", 1, 20), 11)}, nil, []string{"v0", "v1"}},
		{"and beside one that lacks what came before",
			[]unevenTrack{back(q("p0", "v0", 1, 20), 11), q("p0", "v1", 11, 20), back(a("p0", "a0", 1, 20), 11)}, nil, []string{"v0", "v1"}},
		{"an audio whose time goes back does not stop a short quality from being left out",
			[]unevenTrack{in1000(q("p0", "v0", 1, 20)), in1000(q("p0", "v1", 1, 5)), back(a("p0", "a0", 1, 20), 11)}, []string{"p0/v1"}, []string{"v0"}},
		{"an MPEG-TS one beside it: nothing to judge the other by",
			[]unevenTrack{q("p0", "v0", 1, 20), ts(q("p0", "v1", 1, 5)), a("p0", "a0", 1, 20)}, nil, []string{"v0", "v1"}},
		{"short in one period: left out there, and out of the whole HLS master",
			[]unevenTrack{
				q("p0", "v0", 1, 20), q("p0", "v1", 1, 5), a("p0", "a0", 1, 20),
				q("p1", "v0", 1, 20), q("p1", "v1", 1, 20), a("p1", "a0", 1, 20),
			}, []string{"p0/v1"}, []string{"v0"}},
		{"nothing of it served in one period, whole in the next: it stays in the HLS master",
			[]unevenTrack{
				q("p0", "v0", 1, 10), q("p0", "v1", 11, 20), a("p0", "a0", 1, 10),
				q("p1", "v0", 1, 20), q("p1", "v1", 1, 20), a("p1", "a0", 1, 20),
			}, nil, []string{"v0", "v1"}},
		{"each short in one period: the HLS master keeps both",
			[]unevenTrack{
				q("p0", "v0", 1, 20), q("p0", "v1", 1, 5), a("p0", "a0", 1, 20),
				q("p1", "v0", 1, 5), q("p1", "v1", 1, 20), a("p1", "a0", 1, 20),
			}, []string{"p0/v1", "p1/v0"}, []string{"v0", "v1"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ch, snap := unevenVOD(t, tc.tracks...)
			leftOut := func(ch Channel, snap index.Snapshot) []string {
				var got []string
				served := offered(ch, snap)
				snap.ForEachRep(func(ref index.RepRef, published []index.SegmentState) {
					now := served.Published(ref.PeriodID, ref.ASID, ref.RepID)
					switch {
					case len(now) == 0 && len(published) > 0:
						got = append(got, ref.PeriodID+"/"+ref.RepID)
						if w := served.Withheld(ref.PeriodID, ref.ASID, ref.RepID); len(w) < len(published) {
							t.Errorf("%s: %d segments withheld, want at least the %d published", ref.RepID, len(w), len(published))
						}
					case !reflect.DeepEqual(now, published):
						t.Errorf("%s: offered in part", ref.RepID)
					}
				})
				sort.Strings(got)
				return got
			}
			if got := leftOut(ch, snap); !reflect.DeepEqual(got, tc.want) {
				t.Errorf("left out %v, want %v", got, tc.want)
			}

			variants := []hlsdesc.Variant{{RepID: "v0"}, {RepID: "v1"}}
			var ids []string
			for _, v := range offeredVariants(ch, snap, variants) {
				ids = append(ids, v.RepID)
			}
			if !reflect.DeepEqual(ids, tc.variants) {
				t.Errorf("variants %v, want %v", ids, tc.variants)
			}
			if variants[0].RepID != "v0" || variants[1].RepID != "v1" {
				t.Errorf("the channel's own variants were changed: %v", variants)
			}

			live, hls := ch, ch
			live.VOD = false
			hls.IsHLSSource, hls.Tracks.ServesDASH = true, true
			tracks := slices.Clone(tc.tracks)
			for i := range tracks {
				tracks[i].ts = true
			}
			tsHLS, tsSnap := unevenVOD(t, tracks...)
			tsHLS.IsHLSSource = true
			if got := leftOut(live, snap); got != nil {
				t.Errorf("a channel that is not VOD leaves out %v", got)
			}
			if got := leftOut(hls, snap); !reflect.DeepEqual(got, tc.want) {
				t.Errorf("an fMP4 HLS source's VOD leaves out %v, want %v", got, tc.want)
			}
			if got := leftOut(tsHLS, tsSnap); got != nil {
				t.Errorf("an MPEG-TS HLS source's VOD leaves out %v", got)
			}
		})
	}
}

// The outputs and the warnings of a VOD agree on a quality that is too
// short: the DASH manifest and the HLS master do not name it, a hole in it
// cuts nothing, and the one line about it does not call it unstored.
func TestVODOutputsLeaveOutAShortQuality(t *testing.T) {
	const mpd = `<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" minBufferTime="PT2S" mediaPresentationDuration="PT40S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011">
<Period id="p0" start="PT0S">
  <AdaptationSet mimeType="video/mp4" contentType="video">
    <SegmentTemplate timescale="1000" duration="2000" startNumber="1" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/$Number$.m4s"/>
    <Representation id="v0" bandwidth="800000" codecs="avc1.64001f" width="640" height="360"/>
    <Representation id="v1" bandwidth="1600000" codecs="avc1.64001f" width="1280" height="720"/></AdaptationSet>
  <AdaptationSet mimeType="audio/mp4" contentType="audio"><Representation id="a0" bandwidth="128000" codecs="mp4a.40.2">
    <SegmentTemplate timescale="1000" duration="2000" startNumber="1" initialization="a0/init.mp4" media="a0/$Number$.m4s"/></Representation></AdaptationSet>
</Period></MPD>`
	p, err := imdp.Parse([]byte(mpd))
	if err != nil {
		t.Fatal(err)
	}
	// v1 holds 1 to 3 and 5 to 8 of 20.
	tr := unevenTrack{period: "p0", as: "0", mediaType: index.MediaVideo}
	with := func(rep, as, mediaType string, first, last int) unevenTrack {
		c := tr
		c.rep, c.as, c.mediaType, c.first, c.last = rep, as, mediaType, first, last
		return c
	}
	ch, snap := unevenVOD(t, with("v0", "0", index.MediaVideo, 1, 20), with("v1", "0", index.MediaVideo, 1, 3),
		with("v1", "0", index.MediaVideo, 5, 8), with("a0", "1", index.MediaAudio, 1, 20))
	ch.ParsedMPD, ch.Tracks = p, TracksFromMPD(p)
	g := &Generator{}

	dash, err := g.DASH(ch, snap)
	if err != nil {
		t.Fatal(err)
	}
	if s := string(dash); strings.Contains(s, `"v1"`) || !strings.Contains(s, `"v0"`) || !strings.Contains(s, `mediaPresentationDuration="PT40S"`) {
		t.Errorf("DASH manifest: want v0 alone for 40 s:\n%s", s)
	}
	master, err := g.Master(ch)
	if err != nil {
		t.Fatal(err)
	}
	if s := string(master); strings.Contains(s, "v1.m3u8") || !strings.Contains(s, "v0.m3u8") || !strings.Contains(s, "a0.m3u8") {
		t.Errorf("HLS master: want v0 and a0:\n%s", s)
	}
	want := []string{`video Representation "v1" ends 24s before period "p0" does: left out of the VOD`}
	if got := g.VODPlaybackWarnings(ch, snap); !slices.Equal(got, want) {
		t.Errorf("warnings:\n got %q\nwant %q", got, want)
	}
}

// A Representation that is stored, but only where the VOD does not play, is
// not called unstored.
func TestVODWarningsDoNotCallWithheldUnstored(t *testing.T) {
	tr := func(as, mediaType, rep string, first, last int) unevenTrack {
		return unevenTrack{period: "p0", as: as, mediaType: mediaType, rep: rep, first: first, last: last}
	}
	ch, snap := unevenVOD(t, tr("0", index.MediaVideo, "v0", 1, 12), tr("1", index.MediaAudio, "a0", 1, 12), tr("2", index.MediaAudio, "t0", 14, 20))
	p, err := imdp.Parse([]byte(`<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" minBufferTime="PT2S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011">` + vodCutPeriod("p0", "PT0S") + `</MPD>`))
	if err != nil {
		t.Fatal(err)
	}
	ch.ParsedMPD = p
	if got := vodUnstored(ch, snap); got != nil {
		t.Errorf("vodUnstored = %q, want nothing", got)
	}
}

// DRM speaks of what the manifest lists: protection only a quality the VOD
// leaves out carries is not signalled.
func TestVODDRMIgnoresAQualityLeftOut(t *testing.T) {
	set := func(rep, protection string) string {
		return `<AdaptationSet mimeType="video/mp4" contentType="video">` + protection + `<Representation id="` + rep + `" bandwidth="800000" codecs="avc1.64001f" width="640" height="360">
<SegmentTemplate timescale="1000" duration="2000" startNumber="1" initialization="i.mp4" media="$Number$.m4s"/></Representation></AdaptationSet>`
	}
	p, err := imdp.Parse([]byte(`<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" minBufferTime="PT2S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011"><Period id="p0" start="PT0S">` +
		set("v0", "") + set("v1", drmTestWidevine) + `</Period></MPD>`))
	if err != nil {
		t.Fatal(err)
	}
	for last, want := range map[int]bool{20: true, 5: false} {
		ch, _ := unevenVOD(t, unevenTrack{period: "p0", as: "0", mediaType: index.MediaVideo, rep: "v0", first: 1, last: 20},
			unevenTrack{period: "p0", as: "1", mediaType: index.MediaVideo, rep: "v1", first: 1, last: last})
		ch.ParsedMPD, ch.Tracks, ch.Widevine = p, TracksFromMPD(p), true
		if _, got := (&Generator{}).DRM(ch); got != want {
			t.Errorf("v1 to segment %d of 20: Widevine signalled = %v, want %v", last, got, want)
		}
	}
}

// A short audio rendition of an fMP4 HLS source is offered where a viewer
// chooses it: in DASH as a set of its own unless it is another quality of a
// whole one, and in the HLS master always. The warning says what is true.
func TestVODOfAnHLSSourceOffersAShortLanguageButNotAShortQuality(t *testing.T) {
	for _, tc := range []struct {
		name         string
		short        hlsdesc.Rendition
		inDASH       bool
		meets, noHLS string
	}{
		{"a language of its own", hlsdesc.Rendition{RepID: "a1", GroupID: "aud", Name: "es", Language: "es"}, true,
			"with this track a player can stop there", "with this track a player can stop there"},
		{"another quality of the whole one", hlsdesc.Rendition{RepID: "a1", GroupID: "hi", Name: "en", Language: "en"}, false,
			"left out of the DASH manifest, and with this track an HLS player can stop there", "left out of the VOD"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ch, snap := unevenVOD(t,
				unevenTrack{period: "0", as: hlsingest.VideoASID, mediaType: index.MediaVideo, rep: "v0", first: 1, last: 20},
				unevenTrack{period: "0", as: hlsingest.VideoASID, mediaType: index.MediaVideo, rep: "v1", first: 1, last: 20},
				unevenTrack{period: "0", as: hlsingest.AudioASID, mediaType: index.MediaAudio, rep: "a0", first: 1, last: 20},
				unevenTrack{period: "0", as: hlsingest.AudioASID, mediaType: index.MediaAudio, rep: "a1", first: 1, last: 5})
			ch.IsHLSSource = true
			ch.Tracks = Tracks{Ready: true, ServesHLS: true, ServesDASH: true,
				Variants: []hlsdesc.Variant{{RepID: "v0", Bandwidth: 1, Codecs: "avc1.64001f,mp4a.40.2", AudioGroup: "aud"},
					{RepID: "v1", Bandwidth: 2, Codecs: "avc1.64001f,mp4a.40.2", AudioGroup: "hi"}},
				Renditions: []hlsdesc.Rendition{{RepID: "a0", GroupID: "aud", Name: "en", Language: "en"}, tc.short}}
			g := &Generator{}
			dash, err := g.DASH(ch, snap)
			if err != nil {
				t.Fatal(err)
			}
			if s := string(dash); strings.Contains(s, `"a1"`) != tc.inDASH || !strings.Contains(s, `"a0"`) {
				t.Errorf("DASH manifest: want a0, and a1 listed = %v:\n%s", tc.inDASH, s)
			}
			master, err := g.Master(ch)
			if err != nil {
				t.Fatal(err)
			}
			if s := string(master); !strings.Contains(s, "a0.m3u8") || !strings.Contains(s, "a1.m3u8") {
				t.Errorf("HLS master: want a0 and a1:\n%s", s)
			}
			line := `audio Representation "a1" ends 30s before period "0" does: `
			if got := g.VODPlaybackWarnings(ch, snap); !slices.Equal(got, []string{line + tc.meets}) {
				t.Errorf("warnings:\n got %q\nwant %q", got, line+tc.meets)
			}
			// A channel that serves no HLS has nowhere else to offer it.
			ch.Tracks.ServesHLS = false
			if got := vodUneven(ch, snap); !slices.Equal(got, []string{line + tc.noHLS}) {
				t.Errorf("without HLS output:\n got %q\nwant %q", got, line+tc.noHLS)
			}
		})
	}
}

// With every stored variant too short somewhere the master lists them all, and
// the cuts are those of the playlists it lists: a variant with nothing stored
// does not stand in for them.
func TestVODCutsAreOfThePlaylistsTheMasterLists(t *testing.T) {
	tr := func(period, as, mediaType, rep string, first, last int) unevenTrack {
		return unevenTrack{period: period, as: as, mediaType: mediaType, rep: rep, first: first, last: last}
	}
	video := func(period, rep string, first, last int) unevenTrack {
		return tr(period, hlsingest.VideoASID, index.MediaVideo, rep, first, last)
	}
	ch, snap := unevenVOD(t,
		video("0", "v0", 1, 4), video("0", "v0", 6, 20), video("1", "v0", 1, 10), // a hole at 5, and short in "1"
		video("0", "v1", 1, 10), video("1", "v1", 1, 20), // short in "0"
		tr("0", hlsingest.AudioASID, index.MediaAudio, "a0", 1, 20), tr("1", hlsingest.AudioASID, index.MediaAudio, "a0", 1, 20))
	ch.IsHLSSource = true
	ch.Tracks = Tracks{Ready: true, ServesHLS: true, ServesDASH: true,
		Variants:   []hlsdesc.Variant{{RepID: "v0", AudioGroup: "aud"}, {RepID: "v1", AudioGroup: "aud"}, {RepID: "v2", AudioGroup: "aud"}},
		Renditions: []hlsdesc.Rendition{{RepID: "a0", GroupID: "aud", Name: "en"}}}
	g := &Generator{}

	master, err := g.Master(ch)
	if err != nil {
		t.Fatal(err)
	}
	for rep, want := range map[string]bool{"v0": true, "v1": true, "v2": false} {
		if got := strings.Contains(string(master), "/"+rep+".m3u8"); got != want {
			t.Errorf("the master lists %s: %v, want %v:\n%s", rep, got, want, master)
		}
	}
	want := `HLS playlist of v0 ends 8s into the VOD, in period "0": segments stored after a hole in the segment numbers are not served`
	if got := g.VODCuts(ch, snap); !slices.Contains(got, want) {
		t.Errorf("cuts %q, want among them %q", got, want)
	}
}
