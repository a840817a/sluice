package httpapi

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/a840817a/sluice/internal/config"
)

// The server NewGateway composes holds the configured address, the router
// and a limit on reading a request, on a response and on an idle connection.
// The test expects 30 s for the limit on a response: the value
// docs/agents/settled-gateway.md gives for a response that is not a stored
// media file.
func TestGatewayHTTPServerHoldsItsTimeLimits(t *testing.T) {
	const addr = "127.0.0.1:18099"
	f := newFixture(t, withConfig(func(c *config.Config) { c.Server.Addr = addr }))
	srv := f.server
	if srv.Addr != addr {
		t.Errorf("Addr = %q, want %q", srv.Addr, addr)
	}
	w := httptest.NewRecorder()
	srv.Handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if w.Code != http.StatusOK {
		t.Errorf("GET /healthz through the server's handler: %d, want 200", w.Code)
	}
	if srv.ReadTimeout <= 0 {
		t.Errorf("ReadTimeout = %v: reading a request has no limit", srv.ReadTimeout)
	}
	if srv.WriteTimeout != 30*time.Second {
		t.Errorf("WriteTimeout = %v, want the 30 s of docs/agents/settled-gateway.md", srv.WriteTimeout)
	}
	if srv.IdleTimeout <= 0 {
		t.Errorf("IdleTimeout = %v: an idle connection has no limit", srv.IdleTimeout)
	}
}

// deadlineRecorder records the write deadlines a handler sets through
// http.ResponseController.
type deadlineRecorder struct {
	*httptest.ResponseRecorder
	deadlines []time.Time
}

func (d *deadlineRecorder) SetWriteDeadline(at time.Time) error {
	d.deadlines = append(d.deadlines, at)
	return nil
}

// A stored segment asked through the router gets, for each write, a deadline
// that lies the server's WriteTimeout after the time of the write.
func TestStoredSegmentWriteDeadlineIsTheServersLimit(t *testing.T) {
	f := newExportFixture(t)
	limit := f.server.WriteTimeout
	if limit <= 0 {
		t.Fatalf("WriteTimeout = %v", limit)
	}
	w := &deadlineRecorder{ResponseRecorder: httptest.NewRecorder()}
	before := time.Now()
	f.router.ServeHTTP(w, httptest.NewRequest(http.MethodGet, segmentURL(cencReps[0], 2), nil))
	after := time.Now()
	if w.Code != http.StatusOK || w.Body.Len() == 0 {
		t.Fatalf("status %d, %d bytes", w.Code, w.Body.Len())
	}
	if len(w.deadlines) == 0 {
		t.Fatal("no write deadline was set")
	}
	for _, at := range w.deadlines {
		if at.Before(before.Add(limit)) || at.After(after.Add(limit)) {
			t.Errorf("deadline %v after the request began, want %v after a write", at.Sub(before), limit)
		}
	}
}
