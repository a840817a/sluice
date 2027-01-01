package httpapi

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	ch "github.com/a840817a/sluice/internal/channel"
	"github.com/a840817a/sluice/internal/config"
	"github.com/a840817a/sluice/internal/index"
	"github.com/a840817a/sluice/internal/index/indextest"
	"github.com/a840817a/sluice/internal/mp4box"
	"github.com/a840817a/sluice/internal/store"
)

// The handlers serve published media, and an init of published media before
// one of media that is stored but not published.
func TestMediaHandlersHonorIndexPublicationRules(t *testing.T) {
	// A VOD channel restored from disk. Its audio starts at 2s, so the rebuild
	// commits the video before that and PublishStored leaves it committed:
	// segment 1 of v, and all of AdaptationSet 2, which holds early and a
	// second w, with an init other than that of the w in AdaptationSet 0.
	dataDir := t.TempDir()
	storeRep := func(mediaType, asID, repID string, init []byte, startSec map[uint64]uint64) map[uint64][]byte {
		t.Helper()
		loc := store.RepLocation{DataDir: dataDir, ChannelID: "v", PeriodID: "0", MediaType: mediaType, ASID: asID, RepID: repID}
		if err := store.Write(loc.InitPath(), init); err != nil {
			t.Fatal(err)
		}
		segs := map[uint64][]byte{}
		for n, sec := range startSec {
			segs[n] = fmp4Segment(sec * cmafTimescale)
			if _, err := loc.WriteSegment(n, store.ExtFMP4, segs[n]); err != nil {
				t.Fatal(err)
			}
		}
		return segs
	}
	// An init is told from another by a box appended to it.
	init := func(name string) []byte {
		return append(fmp4Init(cmafTimescale), mp4box.Make("free", []byte(name))...)
	}
	stored := storeRep("video", "0", "v", init("v"), map[uint64]uint64{1: 0, 2: 2, 3: 4})
	storeRep("video", "0", "w", init("published"), map[uint64]uint64{2: 2, 3: 4})
	storeRep("audio", "1", "a", init("audio"), map[uint64]uint64{2: 2, 3: 4})
	storeRep("video", "2", "early", init("early"), map[uint64]uint64{1: 0, 2: 1})
	storeRep("video", "2", "w", init("pending"), map[uint64]uint64{1: 0})

	// Beside it a live channel that keeps only a 5s window, so a later
	// segment can push an earlier one out of it.
	f := newFixture(t, withDataDir(dataDir), withConfig(func(c *config.Config) { c.Window.Depth = 5 * time.Second }),
		withStoredChannel("v", ch.Config{SourceURL: "http://127.0.0.1:0/a.mpd", Enabled: true, IsVOD: true}))
	f.createChannel("c", ch.Config{SourceURL: "http://127.0.0.1:0/a.mpd", History: "window"})

	for _, want := range []struct {
		asID, repID          string
		published, committed int
	}{{"0", "v", 2, 1}, {"0", "w", 2, 0}, {"2", "early", 0, 2}, {"2", "w", 0, 1}} {
		rep := f.servingIndex("v").FindRep("0", want.asID, want.repID)
		if rep == nil {
			t.Fatalf("AdaptationSet %s: %s is not in the restored index", want.asID, want.repID)
		}
		if p, c, _ := rep.StatusCounts(); p != want.published || c != want.committed {
			t.Fatalf("AdaptationSet %s: %s has %d published, %d committed, want %d and %d",
				want.asID, want.repID, p, c, want.published, want.committed)
		}
	}
	if code, body := f.get("/v1/channels/v/init/0/early.mp4"); code != http.StatusOK || !bytes.Equal(body, init("early")) {
		t.Fatalf("committed init: %d %q", code, body)
	}
	for _, path := range []string{"early/1", "v/1", "w/1"} {
		if code, _ := f.get("/v1/channels/v/segments/0/" + path + ".m4s"); code != http.StatusNotFound {
			t.Fatalf("committed media %s status=%d", path, code)
		}
	}
	// The index walks a map of AdaptationSets from a start that varies
	// between calls, so ask 300 times.
	for range 300 {
		if code, body := f.get("/v1/channels/v/init/0/w.mp4"); code != http.StatusOK || !bytes.Equal(body, init("published")) {
			t.Fatalf("published init: %d %q", code, body)
		}
	}
	// The requested extension does not select the stored format.
	rec := f.do(httptest.NewRequest(http.MethodGet, "/v1/channels/v/segments/0/v/2.ts", nil))
	if rec.Code != http.StatusOK || !bytes.Equal(rec.Body.Bytes(), stored[2]) || rec.Header().Get("Content-Type") != "video/mp4" {
		t.Fatalf("published media: %d %q %s", rec.Code, rec.Body.String(), rec.Header().Get("Content-Type"))
	}

	write := func(name, body string) string {
		t.Helper()
		p := filepath.Join(t.TempDir(), name)
		if err := os.WriteFile(p, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	video := index.RepRef{PeriodID: "0", ASID: "0", RepID: "v", MediaType: index.MediaVideo}
	audio := index.RepRef{PeriodID: "0", ASID: "1", RepID: "a", MediaType: index.MediaAudio}
	live := f.servingIndex("c")
	indextest.Publish(t, live,
		indextest.Seg{Ref: video, State: index.SegmentState{SegNo: 2, Path: write("2.ts", "published-media"), EndPTS: 10, Timescale: 1}},
		indextest.Seg{Ref: audio, State: index.SegmentState{SegNo: 2, EndPTS: 10, Timescale: 1}},
	)
	if code, _ := f.get("/v1/channels/c/segments/0/v/2.ts"); code != http.StatusOK {
		t.Fatalf("live media status=%d", code)
	}
	rec = f.do(httptest.NewRequest(http.MethodGet, "/v1/channels/c/segments/0/v/2.m4s", nil))
	if rec.Code != http.StatusOK || rec.Body.String() != "published-media" || rec.Header().Get("Content-Type") != "video/mp2t" {
		t.Fatalf("live media: %d %q %s", rec.Code, rec.Body.String(), rec.Header().Get("Content-Type"))
	}
	// Segment 3 moves the live edge to 20s, and segment 2, which ends at 10s,
	// leaves the 5s window.
	indextest.Publish(t, live,
		indextest.Seg{Ref: video, State: index.SegmentState{SegNo: 3, Path: write("3.ts", "later-media"), EndPTS: 20, Timescale: 1}},
		indextest.Seg{Ref: audio, State: index.SegmentState{SegNo: 3, EndPTS: 20, Timescale: 1}},
	)
	if code, _ := f.get("/v1/channels/c/segments/0/v/2.ts"); code != http.StatusNotFound {
		t.Fatalf("expired media status=%d", code)
	}
}
