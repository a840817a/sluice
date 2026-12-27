//go:build unix

package httpapi

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"testing"
	"time"

	ch "github.com/a840817a/sluice/internal/channel"
	"github.com/a840817a/sluice/internal/config"
	"github.com/a840817a/sluice/internal/export"
)

// The set-up: a live DASH channel "live", a VOD channel "c" with one Export
// running (held by a stored segment turned into a named pipe) and one queued,
// and a login request whose body the server is waiting for.
//
// The assertions, on Gateway.Shutdown with a 2 s limit: the live origin gets
// requests for segments 4 to 6 before Shutdown returns; Shutdown returns
// context.DeadlineExceeded; on return both Exports are failed with
// gateway_restarted; in the second after that the live origin gets no listing
// request for its new head and no segment request.
func TestShutdownDrainsHTTPBeforeStoppingChannels(t *testing.T) {
	live := startLiveDASHOrigin(t, 3, 3)
	f := newFixture(t, withConfig(func(c *config.Config) {
		c.Origin = config.OriginConfig{PollInterval: 100 * time.Millisecond}
	}))
	f.createChannel("live", ch.Config{SourceURL: live.srv.URL + "/manifest.mpd", Enabled: true})
	waitFor(t, "live segments 1 to 3 to be requested", func() bool { return live.requests.Load() >= 3 })

	fifo, _, running, queued := holdAnExport(t, f)
	// The pipe is released when the queued Export is no longer active.
	releaseFIFOWhen(t, fifo, func() bool { return !f.exportJob(queued).Active() })
	// Cleanups run last in, first out: f.stop runs before the release above
	// is stopped.
	t.Cleanup(f.stop)
	f.waitExportsHeld(running, queued)
	_, draining, served := serveWithAnUnfinishedLogin(t, f)

	began := time.Now()
	done := f.shutdownWithin(2 * time.Second)
	<-draining
	var result *shutdownResult
	returned := func() bool {
		select {
		case r := <-done:
			result = &r
		default:
		}
		return result != nil
	}
	live.head.Store(6)
	waitFor(t, "live segments 4 to 6 to be requested", func() bool { return returned() || live.requests.Load() >= 6 })
	if result != nil {
		t.Fatalf("Shutdown returned with %d of 6 live segments requested: ingest did not go on during the drain", live.requests.Load())
	}
	waitFor(t, "the queued export to end", func() bool { return !f.exportJob(queued).Active() })
	drained := time.Since(began)
	waitFor(t, "Shutdown to return", returned)
	t.Logf("drain %v (until the queued export ended), Shutdown %v", drained, result.took)

	if !errors.Is(result.err, context.DeadlineExceeded) {
		t.Errorf("Shutdown = %v, want the drain's context.DeadlineExceeded", result.err)
	}
	for name, id := range map[string]string{"running": running, "queued": queued} {
		if j := f.exportJob(id); j.State != export.StateFailed || j.Error == nil || j.Error.Code != export.CodeGatewayRestarted {
			t.Errorf("%s export = %s %+v, want failed gateway_restarted", name, j.State, j.Error)
		}
	}
	// The origin's head moves to 9: the assertion is on the requests it gets
	// in the second that follows.
	requested := live.requests.Load()
	live.head.Store(9)
	stays(t, "the live origin seeing no request", time.Second, func() bool {
		return live.listed(9) == 0 && live.requests.Load() == requested
	})
	if err := <-served; !errors.Is(err, http.ErrServerClosed) {
		t.Errorf("Serve = %v", err)
	}
}

// The set-up is that of the test above without the live channel. The pipe is
// fed the stored segment once the drain has begun, and the login request's
// connection is closed once both Exports have ended.
//
// The assertions, on Gateway.Shutdown with a 30 s limit: both Exports end
// while Shutdown has not returned, both are completed, and Shutdown returns
// nil.
func TestShutdownLetsAnExportFinishDuringTheDrain(t *testing.T) {
	f := newFixture(t)
	fifo, segment, running, queued := holdAnExport(t, f)
	conn, draining, served := serveWithAnUnfinishedLogin(t, f)
	accepted := time.Now()
	// The second condition is for a Shutdown that stops the channels before
	// the drain: StopAll fails the queued Export and then waits for the
	// running one.
	feedFIFOWhen(t, fifo, segment, func() bool {
		select {
		case <-draining:
			return true
		default:
			return f.exportJob(queued).State == export.StateFailed
		}
	})
	// Cleanups run last in, first out: f.stop runs before the feeding above
	// is stopped.
	t.Cleanup(f.stop)
	f.waitExportsHeld(running, queued)

	done := f.shutdownWithin(30 * time.Second)
	waitFor(t, "both exports to end", func() bool {
		return !f.exportJob(running).Active() && !f.exportJob(queued).Active()
	})
	t.Logf("both exports ended %v after the login request was accepted", time.Since(accepted))
	select {
	case r := <-done:
		t.Fatalf("Shutdown returned %v while the login request was open", r.err)
	default:
	}
	for name, id := range map[string]string{"running": running, "queued": queued} {
		if j := f.exportJob(id); j.State != export.StateCompleted || j.Error != nil {
			t.Errorf("%s export = %s %+v, want completed", name, j.State, j.Error)
		}
	}
	conn.Close()
	var result shutdownResult
	waitFor(t, "Shutdown to return", func() bool {
		select {
		case result = <-done:
			return true
		default:
			return false
		}
	})
	if result.err != nil {
		t.Errorf("Shutdown = %v, want nil", result.err)
	}
	if err := <-served; !errors.Is(err, http.ErrServerClosed) {
		t.Errorf("Serve = %v", err)
	}
}

// holdAnExport brings a VOD channel "c" up on f, turns one of its stored video
// segments into a named pipe, and starts two Exports of it. It returns the
// pipe's path, the segment's bytes and the two Export IDs.
func holdAnExport(t *testing.T, f *fixture) (fifo string, segment []byte, running, queued string) {
	t.Helper()
	origin := startCENCOrigin(t, "clear", nil)
	f.createChannel("c", ch.Config{SourceURL: origin.srv.URL + "/manifest.mpd", Enabled: true})
	f.waitMode("c", ch.ModeVOD.String())
	matches, _ := filepath.Glob(filepath.Join(f.DataDir, "c", "periods", "*", "video_*", "v", "2.m4s"))
	if len(matches) != 1 {
		t.Fatalf("stored segment 2 of v: %v", matches)
	}
	fifo = matches[0]
	segment, err := os.ReadFile(fifo)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(fifo); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		t.Skipf("no named pipes here: %v", err)
	}
	start := func() export.Job {
		t.Helper()
		w := f.admin(http.MethodPost, "/admin/api/channels/c/exports", fullSelection)
		if w.Code != http.StatusAccepted {
			t.Fatalf("create export = %d %s", w.Code, w.Body)
		}
		return decode[export.Job](t, w)
	}
	return fifo, segment, start().ID, start().ID
}

func (f *fixture) exportJob(id string) export.Job {
	j, _ := f.mgr.Exports().Get(id)
	return j
}

// waitExportsHeld waits for Export running to be running, and fails the test
// unless Export queued is then queued.
func (f *fixture) waitExportsHeld(running, queued string) {
	f.t.Helper()
	waitFor(f.t, "the first export to run", func() bool { return f.exportJob(running).State == export.StateRunning })
	if j := f.exportJob(queued); j.State != export.StateQueued {
		f.t.Fatalf("second export is %s, want queued", j.State)
	}
}

// serveWithAnUnfinishedLogin serves f's HTTP server on a loopback port, sends
// the headers of a login request and less of its body than they declare, and
// returns once the server reports the connection active. draining is closed
// when Shutdown of the server begins; served carries what Serve returned.
func serveWithAnUnfinishedLogin(t *testing.T, f *fixture) (conn net.Conn, draining <-chan struct{}, served <-chan error) {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	active := make(chan struct{}, 1)
	f.server.ConnState = func(_ net.Conn, s http.ConnState) {
		if s == http.StateActive {
			active <- struct{}{}
		}
	}
	begun := make(chan struct{})
	// The server runs this on each Shutdown call, and cleanup calls it again.
	f.server.RegisterOnShutdown(sync.OnceFunc(func() { close(begun) }))
	result := make(chan error, 1)
	go func() { result <- f.server.Serve(l) }()
	conn, err = net.Dial("tcp", l.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	if _, err := io.WriteString(conn, "POST /admin/login HTTP/1.1\r\nHost: gw.test\r\n"+
		"Content-Type: application/x-www-form-urlencoded\r\nContent-Length: 100\r\n\r\nusername="); err != nil {
		t.Fatal(err)
	}
	<-active
	return conn, begun, result
}
