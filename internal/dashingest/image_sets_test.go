package dashingest

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/a840817a/sluice/internal/config"
	"github.com/a840817a/sluice/internal/index"
	"github.com/a840817a/sluice/internal/queue"
)

// imageSetMPD is a static MPD with a video set and, between it and an audio
// set, the thumbnail set images names (empty for none).
func imageSetMPD(images string) string {
	return `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT12S" minBufferTime="PT2S">
  <Period id="p0">
    <AdaptationSet mimeType="video/mp4">
      <Representation id="v0" bandwidth="1000" codecs="avc1.64001f">
        <SegmentTemplate timescale="1" duration="4" startNumber="1" media="v0-$Number$.m4s" initialization="v0-init.mp4"/>
      </Representation>
    </AdaptationSet>` + images + `
    <AdaptationSet mimeType="audio/mp4">
      <Representation id="a0" bandwidth="1000" codecs="mp4a.40.2">
        <SegmentTemplate timescale="1" duration="4" startNumber="1" media="a0-$Number$.m4s" initialization="a0-init.mp4"/>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`
}

const (
	tileSet = `
    <AdaptationSet contentType="image" mimeType="image/jpeg">
      <Representation id="thumbs" bandwidth="1000" width="1600" height="900">
        <SegmentTemplate timescale="1" duration="4" startNumber="1" media="thumb-$Number$.jpg"/>
      </Representation>
    </AdaptationSet>`
	indexedTileSet = `
    <AdaptationSet mimeType="image/png">
      <Representation id="sheet" bandwidth="1000">
        <BaseURL>sheet.png</BaseURL>
        <SegmentBase indexRange="100-199"><Initialization range="0-99"/></SegmentBase>
      </Representation>
    </AdaptationSet>`
)

// A static source's thumbnail sets plan no task, ask for no index and add
// nothing to the segment count the download bar divides by; the other
// sets' tasks are what they are without the image set.
func TestPlanLeavesOutImageSets(t *testing.T) {
	const mpdURL = "https://origin.example.com/manifest.mpd"
	plain := planMPD(planInput{mpd: parseMPD(t, imageSetMPD("")), mpdURL: mpdURL, channelID: "ch", now: planNow})
	if plain.total != 6 {
		t.Fatalf("the source without an image set plans %d segments, want 6", plain.total)
	}
	for name, images := range map[string]string{"SegmentTemplate": tileSet, "SegmentBase": indexedTileSet, "both": tileSet + indexedTileSet} {
		t.Run(name, func(t *testing.T) {
			p := parseMPD(t, imageSetMPD(images))
			got := planMPD(planInput{mpd: p, mpdURL: mpdURL, channelID: "ch", now: planNow})
			if got.total != plain.total {
				t.Errorf("total = %d, want %d", got.total, plain.total)
			}
			if !slices.Equal(urls(got), urls(plain)) {
				t.Errorf("tasks = %v, want those of the source without the set, %v", urls(got), urls(plain))
			}
			if fs := segmentBaseFetches(p, mpdURL, "ch"); len(fs) != 0 {
				t.Errorf("index fetches = %+v, want none", fs)
			}
		})
	}
}

// urls lists the URL of each task of pl, with its init, in plan order.
func urls(pl plan) []string {
	var out []string
	for _, tk := range pl.tasks {
		out = append(out, tk.RepID+" "+tk.URL+" "+tk.InitURL)
	}
	return out
}

type logBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *logBuf) Write(p []byte) (int, error) { l.mu.Lock(); defer l.mu.Unlock(); return l.b.Write(p) }
func (l *logBuf) String() string              { l.mu.Lock(); defer l.mu.Unlock(); return l.b.String() }

// Run says once, when the channel starts, that its source has image sets,
// and not at all for a source without any; a static source reads its MPD only
// once, and a dynamic one's later polls do not repeat the line.
func TestRunLogsImageSetsOnce(t *testing.T) {
	for name, tc := range map[string]struct {
		images string
		want   int
	}{"image sets": {tileSet + indexedTileSet, 1}, "none": {"", 0}} {
		t.Run(name, func(t *testing.T) {
			buf := &logBuf{}
			old := slog.Default()
			slog.SetDefault(slog.New(slog.NewTextHandler(buf, nil)))
			t.Cleanup(func() { slog.SetDefault(old) })

			mpdText := strings.Replace(imageSetMPD(tc.images), `type="static"`, `type="dynamic" availabilityStartTime="2026-01-01T00:00:00Z" minimumUpdatePeriod="PT0.05S"`, 1)
			polls := make(chan struct{}, 100)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				polls <- struct{}{}
				_, _ = w.Write([]byte(mpdText))
			}))
			t.Cleanup(srv.Close)

			cfg := config.Config{
				Origin: config.OriginConfig{SourceURL: srv.URL + "/manifest.mpd"},
				Store:  config.StoreConfig{DataDir: t.TempDir()},
			}
			ci := index.NewChannelIndex(index.PublishImmediately, index.Retention{})
			w := NewWatcher(cfg, "ch", nil, ci, queue.NewBroker(0))
			ctx, cancel := context.WithCancel(context.Background())
			done := make(chan struct{})
			go func() { _ = w.Run(ctx); close(done) }()
			for i := 0; i < 4; i++ { // the first read and three polls
				<-polls
			}
			cancel()
			<-done
			if n := strings.Count(buf.String(), "image AdaptationSets"); n != tc.want {
				t.Errorf("%d log lines about image sets, want %d:\n%s", n, tc.want, buf)
			}
		})
	}
}
