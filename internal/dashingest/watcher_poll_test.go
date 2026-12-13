package dashingest

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/a840817a/sluice/internal/progress"
)

// waitFor polls cond until it holds.
func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// Each manifest poll is counted once, as ok where it clears the source error
// and as an error where it sets it, and an ok poll stamps the time.
func TestManifestPollsAreCounted(t *testing.T) {
	var failing atomic.Bool
	mux := http.NewServeMux()
	mux.HandleFunc("/manifest.mpd", func(w http.ResponseWriter, r *http.Request) {
		if failing.Load() {
			http.Error(w, "down", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/dash+xml")
		fmt.Fprint(w, endOfStreamMPD("dynamic"))
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	w := newEndOfStreamWatcher(t, srv.URL+"/manifest.mpd")
	prog := progress.New()
	w.SetProgress(prog)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { _ = w.Run(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done })

	waitFor(t, "two ok polls", func() bool { return prog.Snapshot().PollsOK >= 2 })
	if s := prog.Snapshot(); s.PollsFailed != 0 || s.LastPollOK.IsZero() {
		t.Fatalf("after healthy polls: failed=%d lastOK=%v", s.PollsFailed, s.LastPollOK)
	}

	failing.Store(true)
	waitFor(t, "two failed polls", func() bool { return prog.Snapshot().PollsFailed >= 2 })
	if prog.Snapshot().SourceError == nil {
		t.Error("polls fail and the source error is not set")
	}
	frozen := prog.Snapshot().LastPollOK

	failing.Store(false)
	before := prog.Snapshot().PollsOK
	waitFor(t, "an ok poll", func() bool { return prog.Snapshot().PollsOK > before })
	s := prog.Snapshot()
	if s.SourceError != nil {
		t.Error("a poll succeeded and the source error is still set")
	}
	if !s.LastPollOK.After(frozen) {
		t.Errorf("last ok poll %v did not move past %v", s.LastPollOK, frozen)
	}
}

// The first fetch of the manifest is a poll too.
func TestInitialManifestFailureIsAFailedPoll(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "down", http.StatusInternalServerError)
	}))
	t.Cleanup(srv.Close)
	w := newEndOfStreamWatcher(t, srv.URL+"/manifest.mpd")
	prog := progress.New()
	w.SetProgress(prog)
	if err := w.Run(context.Background()); err == nil {
		t.Fatal("Run succeeded against a failing origin")
	}
	if s := prog.Snapshot(); s.PollsFailed != 1 || s.PollsOK != 0 || s.SourceError == nil {
		t.Errorf("failed=%d ok=%d sourceError=%v, want one failed poll and a source error", s.PollsFailed, s.PollsOK, s.SourceError)
	}
}
