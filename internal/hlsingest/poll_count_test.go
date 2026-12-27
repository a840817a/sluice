package hlsingest

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/a840817a/sluice/internal/config"
	"github.com/a840817a/sluice/internal/index"
	"github.com/a840817a/sluice/internal/progress"
	"github.com/a840817a/sluice/internal/queue"
)

func waitForPolls(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// Each media playlist reload is one poll: ok where it clears the source error,
// an error where it sets it, whether the reload failed or the playlist uses a
// key method the gateway cannot carry. The master playlist is not a poll.
func TestPlaylistReloadsAreCounted(t *testing.T) {
	var mode atomic.Int32 // 0 healthy, 1 server error, 2 unsupported key
	masterFetches := atomic.Int32{}
	mux := http.NewServeMux()
	mux.HandleFunc("/master.m3u8", func(w http.ResponseWriter, r *http.Request) {
		masterFetches.Add(1)
		w.Write([]byte("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1280000\na.m3u8\n"))
	})
	mux.HandleFunc("/a.m3u8", func(w http.ResponseWriter, r *http.Request) {
		switch mode.Load() {
		case 1:
			http.Error(w, "boom", http.StatusInternalServerError)
		case 2:
			w.Write([]byte("#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"k\"\n#EXTINF:1.0,\na0.ts\n"))
		default:
			w.Write([]byte("#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.0,\na0.ts\n"))
		}
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	w := NewWatcher(config.Config{Store: config.StoreConfig{DataDir: t.TempDir()}},
		"ch1", srv.URL+"/master.m3u8", nil, "",
		index.NewChannelIndex(index.PublishImmediately, index.Retention{}), queue.NewBroker(64))
	prog := progress.New()
	w.SetProgress(prog)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { _ = w.Run(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done })

	waitForPolls(t, "two ok polls", func() bool { return prog.Snapshot().PollsOK >= 2 })
	if s := prog.Snapshot(); s.PollsFailed != 0 || s.LastPollOK.IsZero() {
		t.Fatalf("healthy polls: failed=%d lastOK=%v", s.PollsFailed, s.LastPollOK)
	}
	if n := masterFetches.Load(); n != 1 {
		t.Errorf("the master playlist was fetched %d times; discovery fetches it once", n)
	}

	for _, m := range []int32{1, 2} {
		mode.Store(m)
		failedBefore := prog.Snapshot().PollsFailed
		waitForPolls(t, "failed polls", func() bool { return prog.Snapshot().PollsFailed >= failedBefore+2 })
		if prog.Snapshot().SourceError == nil {
			t.Errorf("mode %d: polls fail and the source error is not set", m)
		}
	}

	mode.Store(0)
	okBefore := prog.Snapshot().PollsOK
	waitForPolls(t, "an ok poll", func() bool { return prog.Snapshot().PollsOK > okBefore })
	if prog.Snapshot().SourceError != nil {
		t.Error("a poll succeeded and the source error is still set")
	}
}

// A source whose discovery fails is a failed poll.
func TestFailedDiscoveryIsAFailedPoll(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "down", http.StatusInternalServerError)
	}))
	t.Cleanup(srv.Close)
	w := NewWatcher(config.Config{Store: config.StoreConfig{DataDir: t.TempDir()}},
		"ch1", srv.URL+"/master.m3u8", nil, "",
		index.NewChannelIndex(index.PublishImmediately, index.Retention{}), queue.NewBroker(64))
	prog := progress.New()
	w.SetProgress(prog)
	if err := w.Run(context.Background()); err == nil {
		t.Fatal("Run succeeded against a failing origin")
	}
	if s := prog.Snapshot(); s.PollsFailed != 1 || s.PollsOK != 0 || s.SourceError == nil {
		t.Errorf("failed=%d ok=%d sourceError=%v", s.PollsFailed, s.PollsOK, s.SourceError)
	}
}
