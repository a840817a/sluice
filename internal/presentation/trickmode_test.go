package presentation

import (
	"errors"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/a840817a/sluice/internal/index"
	imdp "github.com/a840817a/sluice/internal/mpd"
)

// trickMPD is a DASH source of two qualities, v0 and v1, a track made for fast
// forward and rewind, t0, and audio.
const trickMPD = `<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" minBufferTime="PT2S" mediaPresentationDuration="PT40S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011">
<Period id="p0" start="PT0S">
  <AdaptationSet mimeType="video/mp4" contentType="video"><SegmentTemplate timescale="1000" duration="2000" startNumber="1" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/$Number$.m4s"/>
    <Representation id="v0" bandwidth="800000" codecs="avc1.64001f" width="640" height="360"/>
    <Representation id="v1" bandwidth="1600000" codecs="avc1.64001f" width="1280" height="720"/></AdaptationSet>
  <AdaptationSet mimeType="video/mp4" contentType="video"><EssentialProperty schemeIdUri="http://dashif.org/guidelines/trickmode" value="1"/>
    <SegmentTemplate timescale="1000" duration="2000" startNumber="1" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/$Number$.m4s"/>
    <Representation id="t0" bandwidth="60000" codecs="avc1.64001f" width="640" height="360"/></AdaptationSet>
  <AdaptationSet mimeType="audio/mp4" contentType="audio"><SegmentTemplate timescale="1000" duration="2000" startNumber="1" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/$Number$.m4s"/>
    <Representation id="a0" bandwidth="128000" codecs="mp4a.40.2"/></AdaptationSet>
</Period></MPD>`

// trickVOD is the VOD of trickMPD (edited by edit, if set) with segments first
// to last of each Representation, given as "id": {first, last}.
func trickVOD(t *testing.T, edit func(string) string, stored map[string][2]int) (Channel, index.Snapshot) {
	t.Helper()
	raw := trickMPD
	if edit != nil {
		raw = edit(raw)
	}
	p, err := imdp.Parse([]byte(raw))
	if err != nil {
		t.Fatal(err)
	}
	var tracks []unevenTrack
	for _, as := range p.Periods[0].AdaptationSets {
		for _, rep := range as.Representations {
			span, ok := stored[rep.ID]
			if !ok {
				span = [2]int{1, 20}
			}
			tracks = append(tracks, unevenTrack{period: "p0", as: as.ID, mediaType: string(as.MediaType), rep: rep.ID, first: span[0], last: span[1], follows: as.Follows(rep)})
		}
	}
	ch, snap := unevenVOD(t, tracks...)
	ch.ParsedMPD, ch.Tracks = p, TracksFromMPD(p)
	return ch, snap
}

// The HLS master lists no track made for fast forward and rewind, where a
// player would take it for a quality to play, live or VOD; the DASH manifest
// lists it with the property that says so.
func TestHLSListsNoTrickModeTrack(t *testing.T) {
	g := testGenerator()
	listed := func(ch Channel) string {
		t.Helper()
		out, err := g.Master(ch)
		if err != nil {
			t.Fatal(err)
		}
		var ids []string
		for _, m := range regexp.MustCompile(`media/(\w+)\.m3u8`).FindAllStringSubmatch(string(out), -1) {
			ids = append(ids, m[1])
		}
		slices.Sort(ids)
		return strings.Join(ids, " ")
	}
	ch, snap := trickVOD(t, nil, nil)
	live := ch
	live.VOD = false
	for name, c := range map[string]Channel{"VOD": ch, "live": live} {
		if got := listed(c); got != "a0 v0 v1" {
			t.Errorf("the %s master lists %q, want a0 v0 v1", name, got)
		}
	}
	if _, err := g.Media(ch, "t0"); !errors.Is(err, ErrNotServed) {
		t.Errorf("the media playlist of t0: err = %v, want ErrNotServed", err)
	}
	dash, err := g.DASH(ch, snap)
	if err != nil {
		t.Fatal(err)
	}
	if s := string(dash); !strings.Contains(s, `id="t0"`) || strings.Count(s, "guidelines/trickmode") != 1 {
		t.Errorf("DASH manifest: want t0 with its property:\n%s", s)
	}

	// One that also suits normal playback says so with another element.
	ch, _ = trickVOD(t, func(s string) string { return strings.Replace(s, "<EssentialProperty", "<SupplementalProperty", 1) }, nil)
	if got := listed(ch); got != "a0 t0 v0 v1" {
		t.Errorf("with a SupplementalProperty the master lists %q, want t0 too", got)
	}

	// The property means the same on audio.
	ch, _ = trickVOD(t, func(s string) string {
		return strings.Replace(s, `contentType="audio">`, `contentType="audio"><EssentialProperty schemeIdUri="http://dashif.org/guidelines/trickmode" value="1"/>`, 1)
	}, nil)
	if got := listed(ch); got != "v0 v1" {
		t.Errorf("with trick-mode audio too the master lists %q, want v0 v1", got)
	}
}

// A player does not pick a trick-mode track in place of a quality, so neither
// is judged short by the other, and no warning says what a player on it meets.
func TestTrickModeTrackIsNoAlternativeToAQuality(t *testing.T) {
	for _, tc := range []struct {
		name   string
		stored map[string][2]int
		want   []string
		uneven []string
	}{
		{"the qualities end before it", map[string][2]int{"v0": {1, 10}, "v1": {1, 10}}, nil, []string{
			`audio stored for 20s after the video ends, in period "p0", is not served: the VOD ends where the first of them does`}},
		{"trick-mode audio outlasts the audio of its set", map[string][2]int{"a0": {1, 10}}, nil, []string{
			`video stored for 20s after the audio ends, in period "p0", is not served: the VOD ends where the first of them does`}},
		{"it ends before the qualities", map[string][2]int{"t0": {1, 5}}, nil, nil},
		{"one quality ends before the other", map[string][2]int{"v1": {1, 10}}, []string{"v1"}, []string{
			`video Representation "v1" ends 20s before period "p0" does: left out of the VOD`}},
	} {
		ch, snap := trickVOD(t, func(s string) string {
			const a0 = `<Representation id="a0" bandwidth="128000" codecs="mp4a.40.2"/>`
			return strings.Replace(s, a0, a0+`<Representation id="a1" bandwidth="8000" codecs="mp4a.40.2"><EssentialProperty schemeIdUri="http://dashif.org/guidelines/trickmode" value="2"/></Representation>`, 1)
		}, tc.stored)
		var got []string
		for ref := range shortAlternatives(ch, snap) {
			got = append(got, ref.RepID)
		}
		if !slices.Equal(got, tc.want) {
			t.Errorf("%s: left out %v, want %v", tc.name, got, tc.want)
		}
		if got := vodUneven(ch, snap); !slices.Equal(got, tc.uneven) {
			t.Errorf("%s: warnings\n got %q\nwant %q", tc.name, got, tc.uneven)
		}
	}
}

// A trick-mode track and audio stored from before the picture starts do not
// start a VOD early: the audio and the qualities are listed from where the
// picture starts and the Period is anchored there, as without the track.
func TestVODStartsWithThePictureBesideAnEarlierTrickModeTrack(t *testing.T) {
	trickSet := regexp.MustCompile(`(?s)\s*<AdaptationSet [^>]*>\s*<EssentialProperty.*?</AdaptationSet>`)
	stored := map[string][2]int{"v0": {4, 20}, "v1": {4, 20}}
	render := func(edit func(string) string) string {
		t.Helper()
		ch, snap := trickVOD(t, edit, stored)
		out, err := testGenerator().DASH(ch, snap)
		if err != nil {
			t.Fatal(err)
		}
		return string(out)
	}
	with := render(nil)
	without := render(func(s string) string { return trickSet.ReplaceAllString(s, "") })

	// 6 s to 40 s, for the two qualities and the audio.
	for attr, n := range map[string]int{
		`mediaPresentationDuration="PT34S"`: 1,
		`presentationTimeOffset="6000"`:     3,
		`<S t="6000" d="2000" r="16"`:       3,
	} {
		if got := strings.Count(without, attr); got != n {
			t.Errorf("without the trick-mode track %s occurs %d times, want %d:\n%s", attr, got, n, without)
		}
	}
	listed := trickSet.FindString(with)
	if got := strings.Replace(with, listed, "", 1); got != without {
		t.Errorf("beside the trick-mode track the manifest is\n%s\nwant, but for that track,\n%s", with, without)
	}
	// The track is stored from 0 s, and the anchor lies past what it has
	// before the picture, so none of that plays.
	for _, want := range []string{`id="t0"`, `presentationTimeOffset="6000"`, `<S t="0" d="2000" r="19"`} {
		if !strings.Contains(listed, want) {
			t.Errorf("the trick-mode track is listed without %s:\n%s", want, listed)
		}
	}
}
