package httpapi

import (
	"bytes"
	"encoding/xml"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	ch "github.com/a840817a/sluice/internal/channel"
	"github.com/a840817a/sluice/internal/config"
)

// servedSegment is one segment a served DASH manifest lists: the number a
// client derives for it by position, and the time the timeline says it starts.
type servedSegment struct {
	number uint64
	start  uint64
}

// listedSegments reads the segments of the first Representation of a served
// manifest the way a client numbers them, and the URL path of the media
// template. A client resolves it against the manifest's BaseURL, which is the
// gateway's.
func listedSegments(t *testing.T, mpd []byte) (media string, segs []servedSegment) {
	t.Helper()
	var doc struct {
		BaseURL  string `xml:"BaseURL"`
		Template struct {
			Media       string `xml:"media,attr"`
			StartNumber uint64 `xml:"startNumber,attr"`
			S           []struct {
				T *uint64 `xml:"t,attr"`
				D uint64  `xml:"d,attr"`
				R int     `xml:"r,attr"`
			} `xml:"SegmentTimeline>S"`
		} `xml:"Period>AdaptationSet>Representation>SegmentTemplate"`
	}
	if err := xml.Unmarshal(mpd, &doc); err != nil {
		t.Fatalf("parse manifest: %v\n%s", err, mpd)
	}
	number, start := doc.Template.StartNumber, uint64(0)
	for _, s := range doc.Template.S {
		if s.T != nil {
			start = *s.T
		}
		for i := 0; i <= s.R; i++ {
			segs = append(segs, servedSegment{number, start})
			number++
			start += s.D
		}
	}
	return strings.TrimPrefix(doc.BaseURL+doc.Template.Media, "http://gw.test"), segs
}

// holeSegDur is the length of a segment of holeOrigin's video, in ticks of
// its 90000 timescale.
const holeSegDur = 180000

// holeOrigin is a live DASH origin that lists video segments 1 to 9 and
// answers 404 for those missing reports: ingest finds them missing, so the
// gateway stores the others. The mdat of segment n names it, so body(n) says
// which one a URL gave.
func holeOrigin(t *testing.T, missing func(n int) bool) (origin *httptest.Server, body func(n int) []byte) {
	t.Helper()
	const segDur = holeSegDur
	ast := time.Now().Add(-time.Minute).UTC().Format(time.RFC3339)
	body = func(n int) []byte { return restartSegment(uint64(n-1)*segDur, byte('0'+n)) }

	mux := http.NewServeMux()
	mux.HandleFunc("/manifest.mpd", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic" availabilityStartTime="%s" minimumUpdatePeriod="PT1S" timeShiftBufferDepth="PT60S" minBufferTime="PT2S">
  <Period id="p0" start="PT0S">
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="90000" startNumber="1" initialization="init.mp4" media="$Number$.m4s">
        <SegmentTimeline><S t="0" d="%d" r="8"/></SegmentTimeline>
      </SegmentTemplate>
      <Representation id="v0" bandwidth="1000000" codecs="avc1.4d401f" width="1280" height="720"/>
    </AdaptationSet>
  </Period>
</MPD>`, ast, segDur)
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/init.mp4" {
			w.Write(fmp4Init(90000))
			return
		}
		var n int
		if _, err := fmt.Sscanf(r.URL.Path, "/%d.m4s", &n); err != nil || n < 1 || n > 9 || missing(n) {
			http.NotFound(w, r)
			return
		}
		w.Write(body(n))
	})
	origin = httptest.NewServer(mux)
	t.Cleanup(origin.Close)
	return origin, body
}

// A DASH channel whose stored segments have a hole serves a manifest whose
// every listed segment is served, with the bytes of the segment that starts
// at the time the timeline gives: a client numbers segments by position, so a
// manifest that listed both sides of the hole would ask for numbers the
// gateway never stored. Live lists the newest run, and the VOD it becomes the
// oldest.
func TestDASHManifestOfAStoredHoleListsOneRun(t *testing.T) {
	const segDur = holeSegDur
	// The origin lists segments 1 to 9 and has 4 to 6 no longer: ingest finds
	// them missing, so the gateway stores 1 to 3 and 7 to 9.
	origin, body := holeOrigin(t, func(n int) bool { return n >= 4 && n <= 6 })

	f := newFixture(t, withConfig(func(c *config.Config) {
		c.Origin = config.OriginConfig{PollInterval: 100 * time.Millisecond}
	}))
	const id = "hole"
	f.createChannel(id, ch.Config{SourceURL: origin.URL + "/manifest.mpd", Enabled: true})

	// listsEvery reads the manifest and checks every segment it lists: the
	// URL a client builds from its position answers 200 with the bytes of the
	// segment that starts at its time. It returns the numbers listed.
	listsEvery := func(what string) []uint64 {
		t.Helper()
		code, mpd := f.get("/v1/channels/" + id + "/manifest.mpd")
		if code != http.StatusOK {
			t.Fatalf("%s manifest: %d", what, code)
		}
		media, segs := listedSegments(t, mpd)
		var numbers []uint64
		for _, s := range segs {
			numbers = append(numbers, s.number)
			url := strings.Replace(media, "$Number%09d$", fmt.Sprintf("%09d", s.number), 1)
			code, got := f.get(url)
			if want := body(int(s.start/segDur) + 1); code != http.StatusOK || !bytes.Equal(got, want) {
				t.Errorf("%s manifest lists segment %d at t=%d: %s answers %d with %q, want 200 with %q:\n%s",
					what, s.number, s.start, url, code, got, want, mpd)
			}
		}
		return numbers
	}

	segment := func(n int) string { return fmt.Sprintf("/v1/channels/%s/segments/p0/v0/%09d.m4s", id, n) }
	for _, n := range []int{1, 2, 3, 7, 8, 9} {
		f.waitServed(segment(n))
	}
	if got, want := listsEvery("live"), []uint64{7, 8, 9}; !slices.Equal(got, want) {
		t.Errorf("live manifest lists %v, want the newest run %v", got, want)
	}

	if w := f.admin(http.MethodPost, "/admin/api/channels/"+id+"/transition-to-vod", nil); w.Code != http.StatusAccepted {
		t.Fatalf("transition: %d %s", w.Code, w.Body)
	}
	f.waitVODReady(id)
	if got, want := listsEvery("vod"), []uint64{1, 2, 3}; !slices.Equal(got, want) {
		t.Errorf("vod manifest lists %v, want the oldest run %v", got, want)
	}
}

// listedBySet reads which segment numbers a served manifest lists for each
// AdaptationSet, by contentType: none for one it names with nothing listed,
// and no entry for one it leaves out.
func listedBySet(t *testing.T, mpd []byte) map[string][]uint64 {
	t.Helper()
	var doc struct {
		Sets []struct {
			ContentType string `xml:"contentType,attr"`
			Template    struct {
				StartNumber uint64 `xml:"startNumber,attr"`
				S           []struct {
					R int `xml:"r,attr"`
				} `xml:"SegmentTimeline>S"`
			} `xml:"Representation>SegmentTemplate"`
		} `xml:"Period>AdaptationSet"`
	}
	if err := xml.Unmarshal(mpd, &doc); err != nil {
		t.Fatalf("parse manifest: %v\n%s", err, mpd)
	}
	out := make(map[string][]uint64)
	for _, set := range doc.Sets {
		var numbers []uint64
		number := set.Template.StartNumber
		for _, s := range set.Template.S {
			for i := 0; i <= s.R; i++ {
				numbers = append(numbers, number)
				number++
			}
		}
		out[set.ContentType] = numbers
	}
	return out
}

// A live channel that has stored one track past a hole in its numbers, before
// the other track has a segment there, keeps both AdaptationSets in its
// manifest: it lists what it would without the segments after the hole. A
// player that loaded a manifest of one track would not take up the other when
// it came. The manifest stops waiting once more than ten seconds are stored
// after the hole, and lists both tracks again when the origin delivers what it
// held back.
func TestDASHLiveManifestWaitsForATrackBehindAHole(t *testing.T) {
	// The origin holds back every video segment and audio segment 3. At
	// first it also holds back audio from 8, so the gateway stores audio 1,
	// 2 and 4 to 7: eight seconds after the hole, and twelve of audio in
	// all, more than a live manifest lists nothing for while the video has
	// not started.
	const audioTo7, audioTo10, everything = 0, 1, 2
	var let atomic.Int32
	origin := liveAudioVideoOrigin(t, func() string { return "<Label>Main</Label>" }, func(rep string, n int) bool {
		switch let.Load() {
		case audioTo7:
			return rep == "v0" || n == 3 || n > 7
		case audioTo10:
			return rep == "v0" || n == 3
		}
		return false
	})
	const id = "ahead"
	f := newFixture(t, withStoredChannel(id, ch.Config{SourceURL: origin.URL + "/manifest.mpd", Enabled: true}))
	listed := func() map[string][]uint64 {
		t.Helper()
		code, body := f.get("/v1/channels/" + id + "/manifest.mpd")
		if code != http.StatusOK {
			t.Fatalf("manifest: %d", code)
		}
		return listedBySet(t, body)
	}

	for _, n := range []int{1, 2, 4, 5, 6, 7} {
		f.waitServed(fmt.Sprintf("/v1/channels/%s/segments/p0/a0/%09d.m4s", id, n))
	}
	if got, want := listed(), map[string][]uint64{"video": nil, "audio": {1, 2}}; !reflect.DeepEqual(got, want) {
		t.Errorf("with audio 1, 2 and 4 to 7 stored and no video, the manifest lists %v, want %v", got, want)
	}

	// Audio 4 to 10 is fourteen seconds: the video is waited for no longer.
	let.Store(audioTo10)
	waitFor(t, "the manifest to list the audio alone, from segment 4", func() bool {
		return reflect.DeepEqual(listed(), map[string][]uint64{"audio": {4, 5, 6, 7, 8, 9, 10}})
	})

	let.Store(everything)
	all := []uint64{1, 2, 3, 4, 5, 6, 7, 8, 9, 10}
	waitFor(t, "the manifest to list every segment of both tracks", func() bool {
		return reflect.DeepEqual(listed(), map[string][]uint64{"video": all, "audio": all})
	})
	video := setTracks{Reps: [][]string{nil}}
	audio := setTracks{Labels: []string{"|Main"}, Reps: [][]string{nil}}
	if got, want := f.waitServedSets(id, "p0", 2), []setTracks{video, audio}; !reflect.DeepEqual(got, want) {
		t.Errorf("with every segment delivered the manifest lists %+v, want %+v", got, want)
	}
}

// A VOD whose stored video has a hole plays only up to it, and its status
// says where: the DASH manifest's end it names is the end of the segments the
// served manifest lists. A VOD with no hole says nothing of the kind.
func TestVODStatusSaysWhereAStoredHoleEndsPlayback(t *testing.T) {
	segment := func(id string, n int) string { return fmt.Sprintf("/v1/channels/%s/segments/p0/v0/%09d.m4s", id, n) }
	playbackLines := func(f *fixture, id string) []string {
		var out []string
		for _, w := range f.status(id).VODWarnings {
			if strings.Contains(w, "into the VOD") {
				out = append(out, w)
			}
		}
		return out
	}
	toVOD := func(t *testing.T, id string, missing func(n int) bool, stored ...int) *fixture {
		origin, _ := holeOrigin(t, missing)
		f := newFixture(t, withConfig(func(c *config.Config) {
			c.Origin = config.OriginConfig{PollInterval: 100 * time.Millisecond}
		}))
		f.createChannel(id, ch.Config{SourceURL: origin.URL + "/manifest.mpd", Enabled: true})
		for _, n := range stored {
			f.waitServed(segment(id, n))
		}
		if w := f.admin(http.MethodPost, "/admin/api/channels/"+id+"/transition-to-vod", nil); w.Code != http.StatusAccepted {
			t.Fatalf("transition: %d %s", w.Code, w.Body)
		}
		f.waitVODReady(id)
		return f
	}

	t.Run("hole", func(t *testing.T) {
		f := toVOD(t, "hole", func(n int) bool { return n >= 4 && n <= 6 }, 1, 2, 3, 7, 8, 9)
		code, mpd := f.get("/v1/channels/hole/manifest.mpd")
		if code != http.StatusOK {
			t.Fatalf("manifest: %d", code)
		}
		_, segs := listedSegments(t, mpd)
		if len(segs) != 3 {
			t.Fatalf("manifest lists %d segments, want 3 (the run before the hole)", len(segs))
		}
		// The end of the last listed segment, from where the first starts.
		end := time.Duration(float64(segs[len(segs)-1].start+holeSegDur-segs[0].start) / 90000 * float64(time.Second))
		want := fmt.Sprintf(`DASH manifest ends %s into the VOD, in period "p0"`, end)
		lines := playbackLines(f, "hole")
		if len(lines) == 0 || !strings.HasPrefix(lines[0], want) {
			t.Fatalf("vod_warnings = %q, want a first line starting %q", f.status("hole").VODWarnings, want)
		}
		if !strings.Contains(lines[0], "not served") {
			t.Errorf("line %q does not say what is not served", lines[0])
		}

		// The HLS playlist's line ends where the playlist served does: the
		// sum of its EXTINF durations.
		code, pl := f.get("/v1/channels/hole/media/v0.m3u8")
		if code != http.StatusOK {
			t.Fatalf("media playlist: %d", code)
		}
		var sec float64
		for _, m := range regexp.MustCompile(`#EXTINF:([0-9.]+),`).FindAllStringSubmatch(string(pl), -1) {
			d, _ := strconv.ParseFloat(m[1], 64)
			sec += d
		}
		wantHLS := fmt.Sprintf(`HLS playlist of v0 ends %s into the VOD, in period "p0"`, time.Duration(sec*float64(time.Second)).Round(time.Millisecond))
		if !slices.ContainsFunc(lines, func(l string) bool { return strings.HasPrefix(l, wantHLS) }) {
			t.Errorf("vod_warnings = %q, want a line starting %q (served playlist:\n%s)", lines, wantHLS, pl)
		}

		// A gateway that restarts with the VOD says the same: the line is
		// recomputed from what was stored, not kept from before.
		f = f.reboot()
		f.waitMode("hole", ch.ModeVOD.String())
		if after := playbackLines(f, "hole"); !slices.Equal(after, lines) {
			t.Errorf("after a restart vod_warnings has %q, want %q", after, lines)
		}
	})

	t.Run("no hole", func(t *testing.T) {
		f := toVOD(t, "whole", func(n int) bool { return false }, 1, 2, 3, 4, 5, 6, 7, 8, 9)
		if lines := playbackLines(f, "whole"); len(lines) != 0 {
			t.Errorf("a VOD with no hole reports %q", lines)
		}
	})
}
