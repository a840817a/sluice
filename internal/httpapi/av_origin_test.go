package httpapi

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// avOrigin is a live DASH origin of one video and one audio Representation.
// It lists segments up to head.
type avOrigin struct {
	srv  *httptest.Server
	head atomic.Int32
	// silentFrom, when not zero, is the first audio segment whose requests are
	// left unanswered.
	silentFrom atomic.Int32
}

func startAVOrigin(t *testing.T, head int32) *avOrigin {
	t.Helper()
	const videoDur, audioDur = 180000, 180450 // at 90 kHz
	o := &avOrigin{}
	o.head.Store(head)
	release := make(chan struct{})
	start := time.Now().Add(-time.Hour).UTC().Format(time.RFC3339)
	mux := http.NewServeMux()
	mux.HandleFunc("/manifest.mpd", func(w http.ResponseWriter, r *http.Request) {
		head := int(o.head.Load())
		list := func(prefix string) string {
			var b strings.Builder
			for n := 1; n <= head; n++ {
				fmt.Fprintf(&b, `<SegmentURL media="%s%d.m4s"/>`, prefix, n)
			}
			return b.String()
		}
		w.Header().Set("Content-Type", "application/dash+xml")
		fmt.Fprintf(w, `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic" availabilityStartTime="%s" minimumUpdatePeriod="PT1S" timeShiftBufferDepth="PT60S" minBufferTime="PT2S">
  <Period id="p0" start="PT0S">
    <AdaptationSet mimeType="video/mp4">
      <Representation id="v0" bandwidth="1000000" codecs="avc1.4d401f" width="1280" height="720">
        <SegmentList timescale="90000" duration="%d"><Initialization sourceURL="init.mp4"/>%s</SegmentList>
      </Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" lang="en">
      <Representation id="a0" bandwidth="128000" codecs="mp4a.40.2">
        <SegmentList timescale="90000" duration="%d"><Initialization sourceURL="init.mp4"/>%s</SegmentList>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`, start, videoDur, list("v"), audioDur, list("a"))
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/init.mp4" {
			_, _ = w.Write(fmp4Init(90000))
			return
		}
		var kind byte
		var n int
		if _, err := fmt.Sscanf(r.URL.Path, "/%c%d.m4s", &kind, &n); err != nil || n < 1 || n > int(o.head.Load()) {
			http.NotFound(w, r)
			return
		}
		dur := uint64(videoDur)
		if kind == 'a' {
			dur = audioDur
			if from := int(o.silentFrom.Load()); from > 0 && n >= from {
				select {
				case <-release:
				case <-r.Context().Done():
				}
				return
			}
		}
		_, _ = w.Write(fmp4Segment(uint64(n-1) * dur))
	})
	o.srv = httptest.NewServer(mux)
	t.Cleanup(func() {
		close(release)
		o.srv.Close()
	})
	return o
}
