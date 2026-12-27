package presentation

import (
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/a840817a/sluice/internal/hlsdesc"
	"github.com/a840817a/sluice/internal/index"
	"github.com/a840817a/sluice/internal/index/indextest"
	"github.com/a840817a/sluice/internal/manifest"
	imdp "github.com/a840817a/sluice/internal/mpd"
)

// noInit is an init that names no codecs.
func noInit(string) string { return "" }

func testVariants() []hlsdesc.Variant {
	return []hlsdesc.Variant{
		{RepID: "v0", Bandwidth: 1280000, Codecs: "avc1.4d401f,mp4a.40.2", Width: 1280, Height: 720},
		{RepID: "v1", Bandwidth: 640000, Codecs: "avc1.4d401e,mp4a.40.2", Width: 640, Height: 360},
	}
}

func TestDescribeHLSTracksShape(t *testing.T) {
	ci := indextest.VideoIndex(t, "0", []string{"v0", "v1"}, 3)
	p := describeHLSTracks(Tracks{Variants: testVariants()}, ci.Snapshot(), noInit)
	if p == nil {
		t.Fatal("describeHLSTracks returned nil")
	}

	// What the manifest is and how it updates is Generate's to decide from its
	// Mode and window; the description holds only tracks.
	if p.Type != "" || p.MinimumUpdatePeriod != 0 || p.TimeShiftBufferDepth != 0 {
		t.Errorf("Type = %v, MUP = %v, TSBD = %v, want none of them", p.Type, p.MinimumUpdatePeriod, p.TimeShiftBufferDepth)
	}
	if len(p.Periods) != 1 {
		t.Fatalf("len(Periods) = %d, want 1", len(p.Periods))
	}
	as := p.Periods[0].AdaptationSets[0]
	if as.ID != "0" || as.MediaType != imdp.MediaVideo || as.MimeType != "video/mp4" {
		t.Errorf("AdaptationSet = %+v", as)
	}
	if len(as.Representations) != 2 {
		t.Fatalf("len(Representations) = %d, want 2", len(as.Representations))
	}

	r := as.Representations[0]
	if r.ID != "v0" || r.Bandwidth != 1280000 || r.Width != 1280 || r.Height != 720 {
		t.Errorf("representation = %+v", r)
	}
	if r.Codecs != "avc1.4d401f,mp4a.40.2" {
		t.Errorf("Codecs = %q", r.Codecs)
	}
	// The timeline and its timescale come from the index when Generate
	// writes the manifest; the description addresses no segment itself.
	if r.SegTemplate != nil || r.SegList != nil || r.SegBase != nil {
		t.Errorf("representation carries addressing: %+v", r)
	}
}

func TestDescribeHLSTracksSkipsRepsWithNoSegments(t *testing.T) {
	// A variant discovered in the master playlist but not yet downloaded has no
	// timescale and nothing to put on a timeline; advertising it would send
	// players after segments that do not exist.
	ci := indextest.VideoIndex(t, "0", []string{"v0"}, 2)
	p := describeHLSTracks(Tracks{Variants: testVariants()}, ci.Snapshot(), noInit)
	if p == nil {
		t.Fatal("nil MPD")
	}
	reps := p.Periods[0].AdaptationSets[0].Representations
	if len(reps) != 1 || reps[0].ID != "v0" {
		t.Fatalf("representations = %+v, want only v0", reps)
	}
}

func TestDescribeHLSTracksNilWhenNothingPublished(t *testing.T) {
	if p := describeHLSTracks(Tracks{Variants: testVariants()}, index.NewChannelIndex(index.PublishImmediately, index.Retention{}).Snapshot(), noInit); p != nil {
		t.Errorf("expected nil for an empty index, got %+v", p)
	}
	if p := describeHLSTracks(Tracks{}, indextest.VideoIndex(t, "0", []string{"v0"}, 2).Snapshot(), noInit); p != nil {
		t.Error("expected nil when there are no variants")
	}
}

func TestDescribeHLSTracksPeriodsAreStablyOrdered(t *testing.T) {
	// Origin resets create extra periods. Map iteration order must not leak
	// into the presentation, or the period order would change per request.
	ci := indextest.VideoIndex(t, "0", []string{"v0"}, 2)
	for _, pid := range []string{"2", "1"} {
		ps := ci.Period(pid)
		as := ps.AS("0")
		as.SetMediaType("video")
		indextest.Publish(t, ci, indextest.Segs(index.RepRef{PeriodID: pid, ASID: "0", RepID: "v0"},
			index.SegmentState{SegNo: 0, EndPTS: 4 * indextest.Timescale, Timescale: indextest.Timescale})...)
	}

	for i := 0; i < 5; i++ {
		p := describeHLSTracks(Tracks{Variants: testVariants()[:1]}, ci.Snapshot(), noInit)
		if p == nil {
			t.Fatal("nil MPD")
		}
		var got []string
		for _, per := range p.Periods {
			got = append(got, per.ID)
		}
		if strings.Join(got, ",") != "0,1,2" {
			t.Fatalf("period order = %v, want 0,1,2 on every call", got)
		}
	}
}

// TestSynthesizedMPDGeneratesPlayableManifest is the point of the whole
// exercise: the stand-in must drive the real generator to a manifest whose
// segment URLs and timeline are correct.
func TestSynthesizedMPDGeneratesPlayableManifest(t *testing.T) {
	ci := indextest.VideoIndex(t, "0", []string{"v0", "v1"}, 3)
	p := describeHLSTracks(Tracks{Variants: testVariants()}, ci.Snapshot(), noInit)

	out, err := manifest.Generate(p, ci.Snapshot(), manifest.GeneratorConfig{
		Mode:                        manifest.ModeLive,
		GatewayBaseURL:              "https://gw.example.com",
		ChannelID:                   "ch1",
		Window:                      index.Window{Depth: time.Hour},
		FallbackMinimumUpdatePeriod: 4 * time.Second,
	})
	if err != nil {
		t.Fatalf("Generate: %v", err)
	}
	xml := string(out)

	for _, want := range []string{
		`type="dynamic"`,
		`mimeType="video/mp4"`,
		`bandwidth="1280000"`,
		`width="1280"`,
		`codecs="avc1.4d401f,mp4a.40.2"`,
		`v1/channels/ch1/segments/0/v0/$Number%09d$.m4s`,
		`v1/channels/ch1/init/0/v0.mp4`,
		`<SegmentTimeline>`,
		`timescale="48000"`,
	} {
		if !strings.Contains(xml, want) {
			t.Errorf("generated MPD missing %q:\n%s", want, xml)
		}
	}
	// Both representations must be present.
	if !strings.Contains(xml, `segments/0/v1/`) {
		t.Errorf("second representation missing:\n%s", xml)
	}
	// A 4 s segment at timescale 48000 is 192000 ticks.
	if !strings.Contains(xml, `d="192000"`) {
		t.Errorf("timeline duration not derived from the index:\n%s", xml)
	}
}

func TestDescribeHLSTracksDemuxedAudio(t *testing.T) {
	ci := indextest.VideoIndex(t, "0", []string{"v0"}, 2)
	indextest.AddAudio(t, ci, "0", "a0", 2)

	p := describeHLSTracks(Tracks{
		Variants:   []hlsdesc.Variant{{RepID: "v0", Bandwidth: 800000, Codecs: "avc1.42c01e,mp4a.40.2", Width: 640, Height: 360}},
		Renditions: []hlsdesc.Rendition{{RepID: "a0"}},
	}, ci.Snapshot(), noInit)
	if p == nil || len(p.Periods) != 1 {
		t.Fatalf("periods = %v", p)
	}
	sets := p.Periods[0].AdaptationSets
	if len(sets) != 2 {
		t.Fatalf("AdaptationSets = %d, want 2 (video+audio)", len(sets))
	}
	video, audio := sets[0], sets[1]
	if video.MediaType != imdp.MediaVideo || audio.MediaType != imdp.MediaAudio {
		t.Fatalf("AS types = %v,%v", video.MediaType, audio.MediaType)
	}
	if audio.MimeType != "audio/mp4" {
		t.Errorf("audio mime = %q", audio.MimeType)
	}
	// Codecs must be split: video keeps avc1, audio keeps mp4a.
	if got := video.Representations[0].Codecs; got != "avc1.42c01e" {
		t.Errorf("video codecs = %q, want just avc1", got)
	}
	if got := audio.Representations[0].Codecs; got != "mp4a.40.2" {
		t.Errorf("audio codecs = %q, want just mp4a", got)
	}
}

func TestDescribeHLSTracksMuxedKeepsFullCodecs(t *testing.T) {
	// No audio renditions: the (muxed) variant keeps its full CODECS.
	ci := indextest.VideoIndex(t, "0", []string{"v0"}, 1)
	p := describeHLSTracks(Tracks{Variants: []hlsdesc.Variant{{RepID: "v0", Bandwidth: 1, Codecs: "avc1.42c01e,mp4a.40.2"}}}, ci.Snapshot(), noInit)
	if n := len(p.Periods[0].AdaptationSets); n != 1 {
		t.Fatalf("muxed produced %d AS, want 1", n)
	}
	if got := p.Periods[0].AdaptationSets[0].Representations[0].Codecs; got != "avc1.42c01e,mp4a.40.2" {
		t.Errorf("muxed codecs = %q, want the full list", got)
	}
}

// Without CODECS (a media playlist given with no master playlist) the codecs
// come from each representation's own init; stated CODECS still win.
func TestDescribeHLSTracksNamesCodecsFromTheInitWithoutCODECS(t *testing.T) {
	inits := map[string]string{
		"/data/ch1/periods/0/video_0/v0/init.mp4": "avc1.64001E,mp4a.40.2", // muxed
		"/data/ch1/periods/0/video_0/v1/init.mp4": "avc1.64001F,mp4a.40.2",
		"ainit.mp4": "mp4a.40.5",
	}
	var asked []string
	fromInit := func(p string) string { asked = append(asked, p); return inits[p] }
	demuxed := []hlsdesc.Rendition{{RepID: "a0"}}
	codecs := func(p *imdp.ParsedMPD) []string {
		var out []string
		for _, as := range p.Periods[0].AdaptationSets {
			for _, r := range as.Representations {
				out = append(out, r.ID+"="+r.Codecs)
			}
		}
		return out
	}

	t.Run("muxed", func(t *testing.T) {
		ci := indextest.VideoIndex(t, "0", []string{"v0", "v1"}, 1)
		vs := []hlsdesc.Variant{{RepID: "v0", Bandwidth: 2}, {RepID: "v1", Bandwidth: 1, Codecs: "avc1.4d401e,mp4a.40.2"}}
		asked = nil
		got := codecs(describeHLSTracks(Tracks{Variants: vs}, ci.Snapshot(), fromInit))
		want := []string{"v0=avc1.64001E,mp4a.40.2", "v1=avc1.4d401e,mp4a.40.2"}
		if strings.Join(got, " ") != strings.Join(want, " ") {
			t.Errorf("codecs = %q, want %q", got, want)
		}
		if len(asked) != 1 {
			t.Errorf("inits read = %q, want only v0's: a variant with CODECS keeps them", asked)
		}
	})
	t.Run("demuxed", func(t *testing.T) {
		ci := indextest.VideoIndex(t, "0", []string{"v0"}, 1)
		indextest.AddAudio(t, ci, "0", "a0", 1)
		got := codecs(describeHLSTracks(Tracks{Variants: []hlsdesc.Variant{{RepID: "v0", Bandwidth: 1}}, Renditions: demuxed}, ci.Snapshot(), fromInit))
		want := []string{"v0=avc1.64001E", "a0=mp4a.40.5"}
		if strings.Join(got, " ") != strings.Join(want, " ") {
			t.Errorf("codecs = %q, want %q", got, want)
		}
	})
	t.Run("an init it cannot name keeps the old default", func(t *testing.T) {
		ci := indextest.VideoIndex(t, "0", []string{"v9"}, 1)
		indextest.AddAudio(t, ci, "0", "a0", 1)
		got := codecs(describeHLSTracks(Tracks{Variants: []hlsdesc.Variant{{RepID: "v9", Bandwidth: 1}}, Renditions: demuxed}, ci.Snapshot(), noInit))
		want := []string{"v9=", "a0=mp4a.40.2"}
		if strings.Join(got, " ") != strings.Join(want, " ") {
			t.Errorf("codecs = %q, want %q", got, want)
		}
	})
}

func TestHLSAudioSets(t *testing.T) {
	r := func(id, group, name, lang string) hlsdesc.Rendition {
		return hlsdesc.Rendition{RepID: id, GroupID: group, Name: name, Language: lang, Channels: "2"}
	}
	def := func(a hlsdesc.Rendition) hlsdesc.Rendition { a.Default = true; return a }
	surround := func(a hlsdesc.Rendition) hlsdesc.Rendition { a.Channels = "6"; return a }
	plays := func(group, codecs string) hlsdesc.Variant {
		return hlsdesc.Variant{RepID: "v-" + group, AudioGroup: group, Codecs: codecs}
	}
	aac := []hlsdesc.Variant{plays("lo", "avc1.64001f,mp4a.40.2"), plays("hi", "avc1.64001f,mp4a.40.2"), plays("dd", "avc1.64001f,ac-3")}
	for _, tc := range []struct {
		name  string
		audio []hlsdesc.Rendition
		want  string
	}{
		{"no audio", nil, ""},
		{"a set per language, the default first",
			[]hlsdesc.Rendition{r("a0", "lo", "Español", "es"), def(r("a1", "lo", "English", "en")), r("a2", "lo", "Français", "fr")}, "a1 | a0 | a2"},
		{"no default: as the source lists them",
			[]hlsdesc.Rendition{r("a0", "lo", "Español", "es"), r("a1", "lo", "English", "en")}, "a0 | a1"},
		{"two names in one language",
			[]hlsdesc.Rendition{r("a0", "lo", "English", "en"), r("a1", "lo", "Commentary", "en")}, "a0 | a1"},
		{"one name in two languages",
			[]hlsdesc.Rendition{r("a0", "lo", "Main", "en"), r("a1", "lo", "Main", "es")}, "a0 | a1"},
		{"the same audio in two groups is one set's qualities",
			[]hlsdesc.Rendition{r("a0", "lo", "Español", "es"), def(r("a1", "lo", "English", "en")), r("a2", "hi", "Español", "es"), def(r("a3", "hi", "English", "en"))}, "a1 a3 | a0 a2"},
		{"the default of one group alone puts the set first",
			[]hlsdesc.Rendition{r("a0", "lo", "Español", "es"), r("a1", "lo", "English", "en"), def(r("a2", "hi", "English", "en"))}, "a1 a2 | a0"},
		{"another name in the other group is not",
			[]hlsdesc.Rendition{r("a0", "lo", "English", "en"), r("a1", "hi", "Commentary", "en")}, "a0 | a1"},
		{"nor one name in another language",
			[]hlsdesc.Rendition{r("a0", "lo", "Main", "en"), r("a1", "hi", "Main", "es")}, "a0 | a1"},
		{"nor in another codec",
			[]hlsdesc.Rendition{r("a0", "lo", "English", "en"), r("a1", "dd", "English", "en")}, "a0 | a1"},
		{"nor with other channels",
			[]hlsdesc.Rendition{r("a0", "lo", "English", "en"), surround(r("a1", "hi", "English", "en"))}, "a0 | a1"},
		{"two of one group that nothing tells apart",
			[]hlsdesc.Rendition{{RepID: "a0"}, {RepID: "a1"}}, "a0 | a1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var sets []string
			for _, set := range hlsAudioSets(aac, tc.audio) {
				var ids []string
				for _, a := range set {
					ids = append(ids, a.RepID)
				}
				sets = append(sets, strings.Join(ids, " "))
			}
			if got := strings.Join(sets, " | "); got != tc.want {
				t.Errorf("sets = %q, want %q", got, tc.want)
			}
		})
	}
}

// A DASH player lets a viewer choose between AdaptationSets and picks inside
// one by itself, so each language is a set that says what it is, and each
// rendition names the codec of the variants that play its own group.
func TestHLSSourceManifestNamesItsAudioLanguages(t *testing.T) {
	ci := indextest.VideoIndex(t, "0", []string{"v0", "v1"}, 2)
	for _, id := range []string{"a0", "a1", "a3"} {
		indextest.AddAudio(t, ci, "0", id, 2)
	}
	p := describeHLSTracks(Tracks{Variants: []hlsdesc.Variant{
		{RepID: "v0", Bandwidth: 1, Codecs: "avc1.64001f,mp4a.40.2", AudioGroup: "aac"},
		{RepID: "v1", Bandwidth: 2, Codecs: "avc1.64001f,ac-3", AudioGroup: "dd"},
	}, Renditions: []hlsdesc.Rendition{
		{RepID: "a0", GroupID: "aac", Name: "Español", Language: "es"},
		{RepID: "a1", GroupID: "aac", Name: "English", Language: "en", Default: true},
		{RepID: "a2", GroupID: "aac", Name: "Français", Language: "fr"}, // nothing stored
		{RepID: "a3", GroupID: "dd", Name: "Español", Language: "es"},
	}}, ci.Snapshot(), noInit)
	if n := len(p.Periods[0].AdaptationSets); n != 4 {
		t.Errorf("AdaptationSets = %d, want 4: the video and three audio, none for the one with nothing stored", n)
	}
	for _, mode := range []manifest.Mode{manifest.ModeLive, manifest.ModeVOD} {
		out, err := manifest.Generate(p, ci.Snapshot(), manifest.GeneratorConfig{ChannelID: "ch1", Mode: mode})
		if err != nil {
			t.Fatal(err)
		}
		s := string(out)
		var got []string
		for _, m := range regexp.MustCompile(`<AdaptationSet [^>]*contentType="audio"([^>]*)>|<Label>([^<]*)|<Role [^>]*value="([^"]*)"|<Representation id="(a\d)"[^>]*codecs="([^"]*)"|/(a\d)/\$`).FindAllStringSubmatch(s, -1) {
			got = append(got, strings.TrimSpace(strings.Join(m[1:], " ")))
		}
		want := []string{
			`lang="en"`, "English", "main", "a1 mp4a.40.2", "a1",
			`lang="es"`, "Español", "a0 mp4a.40.2", "a0",
			`lang="es"`, "Español", "a3 ac-3", "a3",
		}
		if !slices.Equal(got, want) {
			t.Errorf("mode %v:\n got %q\nwant %q\n%s", mode, got, want, s)
		}
	}
}

// Each audio set says how many channels it has, so a DASH player can tell
// stereo from surround; a source that leaves one out gets none at all, as for
// a DASH source (manifest writes a period's counts only when every track states one).
func TestHLSSourceManifestSaysHowManyChannels(t *testing.T) {
	ci := indextest.VideoIndex(t, "0", []string{"v0"}, 2)
	for _, id := range []string{"a0", "a1"} {
		indextest.AddAudio(t, ci, "0", id, 2)
	}
	for _, tc := range []struct {
		name   string
		a0, a1 string // the CHANNELS of two renditions
		want   []string
	}{
		{"each states a count", "2", "6", []string{"2", "6"}},
		{"a usage beside the count", "2/-/BINAURAL", "8", []string{"2", "8"}},
		{"one states none", "2", "", nil},
		{"one counts objects", "2", "16/JOC", nil},
		{"one is malformed", "2", "six", nil},
		{"one is zero", "2", "0", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := describeHLSTracks(Tracks{
				Variants: []hlsdesc.Variant{{RepID: "v0", Bandwidth: 1, Codecs: "avc1.64001f,mp4a.40.2", AudioGroup: "aud"}},
				Renditions: []hlsdesc.Rendition{
					{RepID: "a0", GroupID: "aud", Name: "Stereo", Language: "en", Channels: tc.a0},
					{RepID: "a1", GroupID: "aud", Name: "Surround", Language: "en", Channels: tc.a1},
				},
			}, ci.Snapshot(), noInit)
			for _, mode := range []manifest.Mode{manifest.ModeLive, manifest.ModeVOD} {
				out, err := manifest.Generate(p, ci.Snapshot(), manifest.GeneratorConfig{ChannelID: "ch1", Mode: mode})
				if err != nil {
					t.Fatal(err)
				}
				var got []string
				for _, m := range regexp.MustCompile(`<AudioChannelConfiguration schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011" value="([^"]*)"`).FindAllStringSubmatch(string(out), -1) {
					got = append(got, m[1])
				}
				if !slices.Equal(got, tc.want) {
					t.Errorf("mode %v: channel counts %q, want %q\n%s", mode, got, tc.want, out)
				}
			}
		})
	}
}
