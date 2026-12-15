package httpapi

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	ch "github.com/a840817a/sluice/internal/channel"
	"github.com/a840817a/sluice/internal/config"
)

// imageOrigin is a DASH origin whose MPD holds thumbnail AdaptationSets
// (when images is set) and records every path asked of it. It answers every
// tile, init and index with a real answer, so that fetching one would show
// as a request.
type imageOrigin struct {
	srv    *httptest.Server
	images bool
	mu     sync.Mutex
	hits   map[string]int
}

func (o *imageOrigin) requested() []string {
	o.mu.Lock()
	defer o.mu.Unlock()
	var out []string
	for k := range o.hits {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func (o *imageOrigin) count(name string) int {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.hits[name]
}

// imageRequests lists what the origin was asked for that belongs to a
// thumbnail set: its tiles, its init and its SegmentBase file.
func (o *imageOrigin) imageRequests() []string {
	var out []string
	for _, k := range o.requested() {
		if strings.HasPrefix(k, "thumb") || strings.HasPrefix(k, "sheet") {
			out = append(out, k)
		}
	}
	return out
}

const imageSetsXML = `
    <AdaptationSet id="7" contentType="image" mimeType="image/jpeg">
      <Representation id="thumbs" bandwidth="12000" width="1600" height="900">
        <EssentialProperty schemeIdUri="http://dashif.org/guidelines/thumbnail_tile" value="5x5"/>
        <SegmentTemplate timescale="1" duration="%d" startNumber="1" media="thumb-$Number$.jpg" initialization="thumb-init.mp4"/>
      </Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="image/png">
      <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"/>
      <Representation id="sheet" bandwidth="1000">
        <BaseURL>sheet.png</BaseURL>
        <SegmentBase indexRange="100-199"><Initialization range="0-99"/></SegmentBase>
      </Representation>
    </AdaptationSet>`

func startImageOrigin(t *testing.T, live, images bool) *imageOrigin {
	o := &imageOrigin{images: images, hits: map[string]int{}}
	ast := time.Now().Add(-time.Minute).UTC().Format(time.RFC3339)
	tiles := func(d int) string {
		if !images {
			return ""
		}
		return fmt.Sprintf(imageSetsXML, d)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/manifest.mpd", func(w http.ResponseWriter, r *http.Request) {
		if live {
			fmt.Fprintf(w, `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic" availabilityStartTime="%s" minimumUpdatePeriod="PT1S" timeShiftBufferDepth="PT60S" minBufferTime="PT2S">
  <Period id="p0" start="PT0S">
    <AdaptationSet mimeType="audio/mp4">
      <SegmentTemplate timescale="90000" startNumber="1" initialization="init.mp4" media="$Number$.m4s">
        <SegmentTimeline><S t="0" d="180000" r="9"/></SegmentTimeline>
      </SegmentTemplate>
      <Representation id="v0" bandwidth="128000" codecs="mp4a.40.2"/>
    </AdaptationSet>%s
  </Period>
</MPD>`, ast, tiles(20))
			o.mu.Lock()
			o.hits["MPD"]++
			o.mu.Unlock()
			return
		}
		fmt.Fprintf(w, `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" minBufferTime="PT2S" profiles="urn:mpeg:dash:profile:isoff-main:2011" mediaPresentationDuration="PT12S">
  <Period start="PT0S" duration="PT12S" id="0">
    <AdaptationSet mimeType="video/mp4" segmentAlignment="true">
      <Representation id="v0" width="1280" height="720" bandwidth="2000000" codecs="avc1.4d401f">
        <SegmentTemplate media="v0_$Number%%09d$.m4s" initialization="v0_init.mp4" timescale="90000" duration="360000" startNumber="1"/>
      </Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" lang="en" segmentAlignment="true">
      <Representation id="a0" bandwidth="128000" codecs="mp4a.40.2">
        <SegmentTemplate media="a0_$Number%%09d$.m4s" initialization="a0_init.mp4" timescale="90000" duration="360000" startNumber="1"/>
      </Representation>
    </AdaptationSet>%s
  </Period>
</MPD>`, tiles(4))
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		name := strings.TrimPrefix(r.URL.Path, "/")
		o.mu.Lock()
		o.hits[name]++
		o.mu.Unlock()
		switch {
		case strings.HasPrefix(name, "thumb"), strings.HasPrefix(name, "sheet"):
			w.Write(append([]byte{0xff, 0xd8, 0xff, 0xe0}, make([]byte, 3000)...))
		case name == "init.mp4":
			w.Write(fmp4Init(90000))
		case strings.HasSuffix(name, "_init.mp4"):
			w.Write(fmp4Init(dashTimescale))
		case strings.HasSuffix(name, ".m4s") && strings.Contains(name, "_"):
			var rep string
			var n int
			fmt.Sscanf(name, "%2s_%09d.m4s", &rep, &n)
			w.Write(fmp4Segment(uint64(n-1) * dashSegDur))
		case strings.HasSuffix(name, ".m4s"):
			var n int
			if _, err := fmt.Sscanf(name, "%d.m4s", &n); err != nil || n < 1 || n > 10 {
				http.NotFound(w, r)
				return
			}
			w.Write(restartSegment(uint64(n-1)*180000, 'S'))
		default:
			http.NotFound(w, r)
		}
	})
	o.srv = httptest.NewServer(mux)
	t.Cleanup(o.srv.Close)
	return o
}

func imageFixture(t *testing.T, o *imageOrigin, id string) *fixture {
	t.Helper()
	return newFixture(t,
		withConfig(func(c *config.Config) { c.Worker = config.WorkerConfig{FetchWorkers: 2, MaxRetriesStatic: 2} }),
		withStoredChannel(id, ch.Config{SourceURL: o.srv.URL + "/manifest.mpd", Enabled: true}))
}

// localMPD reads the local.mpd of the channel.
func localMPD(t *testing.T, f *fixture) string {
	t.Helper()
	var out string
	filepath.Walk(f.DataDir, func(p string, i os.FileInfo, err error) error {
		if err == nil && filepath.Base(p) == "local.mpd" {
			b, _ := os.ReadFile(p)
			out = string(b)
		}
		return nil
	})
	if out == "" {
		t.Fatal("the channel has no local.mpd")
	}
	return out
}

var mediaURL = regexp.MustCompile(`(?:media|initialization)="[^"]*"`)

// A static source's thumbnails (after its audio here: a set before it would
// move the audio to another position, which names its directory) are not
// asked for (no tile, no init, no
// SegmentBase file), do not count as a failed or expected segment, and the
// VOD offers what a source without them offers: the same manifest, the same
// local.mpd, no warning.
func TestStaticSourceImageSetsAreLeftOut(t *testing.T) {
	with := startImageOrigin(t, false, true)
	without := startImageOrigin(t, false, false)
	fw := imageFixture(t, with, "img")
	fo := imageFixture(t, without, "img")
	fw.waitVODReady("img")
	fo.waitVODReady("img")

	if got := with.imageRequests(); len(got) != 0 {
		t.Errorf("the origin was asked for %v, want nothing of the image sets", got)
	}
	st, base := fw.status("img"), fo.status("img")
	p := st.Progress
	if p.SegmentsFailed != 0 || p.SegmentsDropped != 0 || p.SegmentsStored != 6 || p.TotalSegments != 6 {
		t.Errorf("stored %d of %d, failed %d, dropped %d; want 6 of 6, none failed or dropped",
			p.SegmentsStored, p.TotalSegments, p.SegmentsFailed, p.SegmentsDropped)
	}
	if p.LastSegmentError != nil {
		t.Errorf("last segment error = %+v, want none", p.LastSegmentError)
	}
	if len(st.VODWarnings) != 0 || len(base.VODWarnings) != 0 {
		t.Errorf("VOD warnings = %q (without the set: %q), want none", st.VODWarnings, base.VODWarnings)
	}
	for _, path := range []string{"manifest.mpd", "master.m3u8"} {
		code, a := fw.get("/v1/channels/img/" + path)
		_, b := fo.get("/v1/channels/img/" + path)
		if code != http.StatusOK || string(a) != string(b) {
			t.Errorf("%s: %d\n%s\nwant what the source without the sets gives:\n%s", path, code, a, b)
		}
	}
	if a, b := localMPD(t, fw), localMPD(t, fo); a != b {
		t.Errorf("local.mpd:\n%s\nwant what the source without the sets gives:\n%s", a, b)
	}
}

// A live source's thumbnails are not asked for either, however many MPD
// polls pass; the live manifest does not name them and its segment URLs are
// the ones the source without them gets; the VOD it ends as has no warning.
func TestLiveSourceImageSetsAreLeftOut(t *testing.T) {
	with := startImageOrigin(t, true, true)
	without := startImageOrigin(t, true, false)
	fw := imageFixture(t, with, "img")
	fo := imageFixture(t, without, "img")
	fw.waitSegments("img", 10)
	fo.waitSegments("img", 10)
	polls := with.count("MPD")
	waitFor(t, "three more polls of the MPD with the image sets", func() bool { return with.count("MPD") >= polls+3 })

	if got := with.imageRequests(); len(got) != 0 {
		t.Errorf("the origin was asked for %v, want nothing of the image sets", got)
	}
	if p := fw.status("img").Progress; p.SegmentsFailed != 0 || p.SegmentsDropped != 0 || p.LastSegmentError != nil {
		t.Errorf("failed %d, dropped %d, last error %+v; want none", p.SegmentsFailed, p.SegmentsDropped, p.LastSegmentError)
	}
	_, a := fw.get("/v1/channels/img/manifest.mpd")
	_, b := fo.get("/v1/channels/img/manifest.mpd")
	if strings.Contains(string(a), "image") || strings.Contains(string(a), "thumb") {
		t.Errorf("the live manifest names an image set:\n%s", a)
	}
	if got, want := mediaURL.FindAllString(string(a), -1), mediaURL.FindAllString(string(b), -1); !slices.Equal(got, want) || len(got) == 0 {
		t.Errorf("segment URLs = %v, want those of the source without the sets, %v", got, want)
	}

	for _, f := range []*fixture{fw, fo} {
		if w := f.admin(http.MethodPost, "/admin/api/channels/img/transition-to-vod", nil); w.Code != http.StatusAccepted {
			t.Fatalf("transition: %d %s", w.Code, w.Body)
		}
		f.waitVODReady("img")
	}
	if w := fw.status("img").VODWarnings; len(w) != 0 {
		t.Errorf("VOD warnings = %q, want none", w)
	}
	_, a = fw.get("/v1/channels/img/manifest.mpd")
	if strings.Contains(string(a), "image") || strings.Contains(string(a), "thumb") {
		t.Errorf("the VOD manifest names an image set:\n%s", a)
	}
	if l := localMPD(t, fw); strings.Contains(l, "image") || strings.Contains(l, "thumb") {
		t.Errorf("local.mpd names an image set:\n%s", l)
	}
	if got := with.imageRequests(); len(got) != 0 {
		t.Errorf("after the VOD the origin was asked for %v, want nothing of the image sets", got)
	}
}
