package httpapi

import (
	"bytes"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

// The server's WriteTimeout limits a whole response, so a viewer on a link
// slower than the stream is cut off in the middle of a segment and asks for
// it again from its start. These tests serve a body much larger than the
// loopback socket buffers to a client that takes it steadily but slowly, from
// a server whose WriteTimeout is a fraction of that time.

const (
	slowWriteTimeout = 300 * time.Millisecond
	slowBodySize     = 60 << 20
	slowStep         = 1 << 20
	slowPause        = 25 * time.Millisecond // 60 steps: about a second and a half
	slowIdle         = time.Second           // longer than a step, shorter than the download
)

// serveSlowly serves h from a real http.Server with a short WriteTimeout and
// returns its address.
func serveSlowly(t *testing.T, h http.Handler) string {
	t.Helper()
	srv := &http.Server{Handler: h, WriteTimeout: slowWriteTimeout}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go srv.Serve(ln)
	t.Cleanup(func() { srv.Close() })
	return ln.Addr().String()
}

// download reads the body of GET url one step at a time, pausing after each
// step, and returns how much arrived, its last bytes and the error that ended
// it. pauseAfter and hold, when set, make it stop reading for hold once
// pauseAfter bytes have arrived.
func download(t *testing.T, url string, pauseAfter int, hold time.Duration) (n int, tail []byte, err error) {
	t.Helper()
	resp, err := http.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status %d", resp.StatusCode)
	}
	buf := make([]byte, slowStep)
	if pauseAfter > 0 {
		buf = buf[:pauseAfter]
	}
	held := pauseAfter == 0
	for {
		k, rerr := io.ReadFull(resp.Body, buf)
		n += k
		if k > 0 {
			tail = append(tail[:0], buf[max(0, k-8):k]...)
		}
		if rerr != nil {
			if errors.Is(rerr, io.EOF) || errors.Is(rerr, io.ErrUnexpectedEOF) {
				if n == slowBodySize {
					return n, tail, nil
				}
				return n, tail, io.ErrUnexpectedEOF
			}
			return n, tail, rerr
		}
		if !held {
			held = true
			time.Sleep(hold)
			buf = buf[:slowStep]
			continue
		}
		time.Sleep(slowPause)
	}
}

// writeInChunks writes size zero bytes in 32 KiB pieces, as ServeContent does,
// and returns the error that stopped it.
func writeInChunks(w http.ResponseWriter, size int) error {
	chunk := make([]byte, 32<<10)
	for sent := 0; sent < size; sent += len(chunk) {
		if _, err := w.Write(chunk); err != nil {
			return err
		}
	}
	return nil
}

func bigBodyHandler(wrap func(http.ResponseWriter) http.ResponseWriter, done chan<- error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", strconv.Itoa(slowBodySize))
		err := writeInChunks(wrap(w), slowBodySize)
		if done != nil {
			done <- err
		}
	}
}

// A client that keeps taking data is served to the end, however long that
// takes; without whileTaken the same download is cut by the server's limit,
// which shows the setup outlasts it.
func TestWhileTakenServesASlowClientToTheEnd(t *testing.T) {
	t.Run("with whileTaken", func(t *testing.T) {
		addr := serveSlowly(t, bigBodyHandler(func(w http.ResponseWriter) http.ResponseWriter {
			return whileTaken(w, slowIdle)
		}, nil))
		start := time.Now()
		n, _, err := download(t, "http://"+addr+"/", 0, 0)
		if err != nil || n != slowBodySize {
			t.Fatalf("received %d of %d bytes: %v", n, slowBodySize, err)
		}
		if took := time.Since(start); took <= slowIdle {
			t.Fatalf("the download took %v, which does not outlast the %v idle limit", took, slowIdle)
		}
	})
	t.Run("without it", func(t *testing.T) {
		addr := serveSlowly(t, bigBodyHandler(func(w http.ResponseWriter) http.ResponseWriter { return w }, nil))
		n, _, err := download(t, "http://"+addr+"/", 0, 0)
		if err == nil || n >= slowBodySize {
			t.Fatalf("received %d of %d bytes, err %v: the server's limit did not cut the download", n, slowBodySize, err)
		}
	})
}

// A client that stops taking data is still given up: one write that waits
// longer than the idle limit ends the connection.
func TestWhileTakenGivesUpAClientThatStopsReading(t *testing.T) {
	done := make(chan error, 1)
	addr := serveSlowly(t, bigBodyHandler(func(w http.ResponseWriter) http.ResponseWriter {
		return whileTaken(w, 300*time.Millisecond)
	}, done))
	n, _, err := download(t, "http://"+addr+"/", 64<<10, 2*time.Second)
	if err == nil || n >= slowBodySize {
		t.Fatalf("received %d of %d bytes, err %v: the client that stopped was served on", n, slowBodySize, err)
	}
	select {
	case werr := <-done:
		if werr == nil {
			t.Fatal("the handler's write did not fail on a client that stopped reading")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the handler never returned")
	}
}

// http.ResponseController must still reach the connection through the
// wrapper, or the logging middleware's neighbours could not move deadlines.
func TestWhileTakenWriterUnwraps(t *testing.T) {
	got := make(chan error, 1)
	addr := serveSlowly(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got <- http.NewResponseController(whileTaken(w, time.Second)).SetWriteDeadline(time.Now().Add(time.Hour))
		w.WriteHeader(http.StatusNoContent)
	}))
	resp, err := http.Get("http://" + addr + "/")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if err := <-got; err != nil {
		t.Fatalf("SetWriteDeadline through whileTaken: %v", err)
	}
}

// A stored segment, requested through the real router from a server whose
// WriteTimeout is a fraction of the download, arrives complete; the same file
// from a route that does not use whileTaken is cut.
func TestStoredSegmentOutlivesWriteTimeout(t *testing.T) {
	f := newExportFixture(t)
	video := cencReps[0]
	matches, _ := filepath.Glob(filepath.Join(f.DataDir, "c", "periods", "*", "video_*", video.id, "2.m4s"))
	if len(matches) != 1 {
		t.Fatalf("stored segment 2 of %s: %v", video.id, matches)
	}
	if err := os.Remove(matches[0]); err != nil {
		t.Fatal(err)
	}
	file, err := os.Create(matches[0])
	if err != nil {
		t.Fatal(err)
	}
	if err := file.Truncate(slowBodySize); err != nil {
		t.Fatal(err)
	}
	end := []byte("SEG-END!")
	if _, err := file.WriteAt(end, slowBodySize-int64(len(end))); err != nil {
		t.Fatal(err)
	}
	file.Close()

	mux := http.NewServeMux()
	mux.Handle("/v1/", f.router)
	mux.HandleFunc("/plain", func(w http.ResponseWriter, r *http.Request) {
		g, err := os.Open(matches[0])
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		defer g.Close()
		http.ServeContent(w, r, "2.m4s", time.Time{}, g)
	})
	addr := serveSlowly(t, mux)

	t.Run("through the router", func(t *testing.T) {
		n, tail, err := download(t, "http://"+addr+segmentURL(video, 2), 0, 0)
		if err != nil || n != slowBodySize || !bytes.Equal(tail, end) {
			t.Fatalf("received %d of %d bytes, tail %q: %v", n, slowBodySize, tail, err)
		}
	})
	t.Run("without whileTaken", func(t *testing.T) {
		n, _, err := download(t, "http://"+addr+"/plain", 0, 0)
		if err == nil || n >= slowBodySize {
			t.Fatalf("received %d of %d bytes, err %v: the server's limit did not cut the download", n, slowBodySize, err)
		}
	})
}
