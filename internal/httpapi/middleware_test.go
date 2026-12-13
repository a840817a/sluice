package httpapi

import (
	"bytes"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"

	"github.com/a840817a/sluice/internal/metrics/metricstest"
	"github.com/go-chi/chi/v5"
	"github.com/prometheus/client_golang/prometheus"
)

// A handler that panics is answered 500, and the request is logged and
// counted as a 500 on its route like any other. The panic's own log line
// names the request and carries the stack.
func TestAPanickingHandlerIsLoggedAndCountedAs500(t *testing.T) {
	var logs bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })

	r := chi.NewRouter()
	useBaseMiddleware(r)
	r.Get("/boom/{id}", func(http.ResponseWriter, *http.Request) { panic("kaboom") })

	requests := metricstest.Key("sluice_http_requests_total", "code=500", "method=GET", "route=/boom/{id}")
	durations := metricstest.Key("sluice_http_request_duration_seconds_count", "method=GET", "route=/boom/{id}")
	before := metricstest.Gather(t, prometheus.DefaultGatherer)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/boom/7", nil))
	after := metricstest.Gather(t, prometheus.DefaultGatherer)

	if rec.Code != http.StatusInternalServerError {
		t.Errorf("a panicking handler answered %d, want 500", rec.Code)
	}
	if n := after[requests] - before[requests]; n != 1 {
		t.Errorf("%s grew by %v, want 1", requests, n)
	}
	if n := after[durations] - before[durations]; n != 1 {
		t.Errorf("%s grew by %v, want 1", durations, n)
	}

	var request, panicked string
	for _, line := range strings.Split(logs.String(), "\n") {
		switch {
		case strings.Contains(line, "msg=http "):
			request = line
		case strings.Contains(line, `msg="panic in handler"`):
			panicked = line
		}
	}
	if !regexp.MustCompile(`method=GET path=/boom/7 status=500 `).MatchString(request) {
		t.Errorf("the request's log line is %q, want one for GET /boom/7 with status 500", request)
	}
	for _, want := range []string{"level=ERROR", "recover=kaboom", "method=GET", "path=/boom/7", "TestAPanickingHandlerIsLoggedAndCountedAs500"} {
		if !strings.Contains(panicked, want) {
			t.Errorf("the panic's log line lacks %q:\n%s", want, panicked)
		}
	}
}
