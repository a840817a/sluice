package httpapi

import (
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	ch "github.com/a840817a/sluice/internal/channel"
	"github.com/a840817a/sluice/internal/metrics/metricstest"
	"github.com/go-chi/chi/v5"
)

// routePatterns are the patterns the router was built with.
func routePatterns(t *testing.T, f *fixture) map[string]bool {
	t.Helper()
	routes, ok := f.router.(chi.Routes)
	if !ok {
		t.Fatalf("the router is a %T", f.router)
	}
	out := map[string]bool{unmatchedRoute: true}
	if err := chi.Walk(routes, func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		out[route] = true
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return out
}

// requestsByRoute sums sluice_http_requests_total over method and code.
func requestsByRoute(series map[string]float64) map[string]float64 {
	out := map[string]float64{}
	for k, v := range series {
		if strings.HasPrefix(k, "sluice_http_requests_total{") {
			route, _ := metricstest.Label(k, "route")
			out[route] += v
		}
	}
	return out
}

// Requests are counted by the pattern of the route that served them, never by
// their path, and what no route serves is one value.
func TestHTTPRequestsAreLabelledByRoutePattern(t *testing.T) {
	f := newFixture(t)
	patterns := routePatterns(t, f)
	before := f.scrape()

	f.get("/healthz")
	f.get("/v1/channels/some-channel/manifest.mpd")
	f.get("/v1/channels/other-channel/segments/0/v0/1.m4s")
	f.get("/admin/api/channels") // no credentials: 401
	f.admin(http.MethodGet, "/admin/api/channels/some-channel/status", nil)
	f.admin(http.MethodGet, "/admin/api/channels/another-channel/status", nil)

	after := f.scrape()
	got, was := requestsByRoute(after), requestsByRoute(before)
	for route := range got {
		if !patterns[route] {
			t.Errorf("route label %q is not a route pattern or %q", route, unmatchedRoute)
		}
		if strings.Contains(route, "some-channel") || strings.Contains(route, "other-channel") {
			t.Errorf("route label %q holds a channel id", route)
		}
	}
	want := map[string]float64{
		"/healthz":                              1,
		"/v1/channels/{channelID}/manifest.mpd": 1,
		"/v1/channels/{channelID}/segments/{periodID}/{repID}/{segFile}": 1,
		"/admin/api/channels":                    1,
		"/admin/api/channels/{channelID}/status": 2,
	}
	for route, n := range want {
		if got[route]-was[route] != n {
			t.Errorf("route %q counted %v requests, want %v", route, got[route]-was[route], n)
		}
	}
	// The 401 is a code of the admin route, and the status route's code is 404
	// (no such channel) for both of its two requests, not what the paths said.
	for k, n := range map[string]float64{
		metricstest.Key("sluice_http_requests_total", "code=401", "method=GET", "route=/admin/api/channels"):                    1,
		metricstest.Key("sluice_http_requests_total", "code=404", "method=GET", "route=/admin/api/channels/{channelID}/status"): 2,
	} {
		if after[k]-before[k] != n {
			t.Errorf("%s grew by %v, want %v", k, after[k]-before[k], n)
		}
	}
	if after[metricstest.Key("sluice_http_request_duration_seconds_count", "method=GET", "route=/healthz")] < 1 {
		t.Error("no duration was observed for /healthz")
	}
}

// However many paths nobody serves are asked for, they are one route value,
// and a method that is not an HTTP one is one method value.
func TestUnmatchedRequestsAreOneRouteValue(t *testing.T) {
	f := newFixture(t)
	routes := routePatterns(t, f)
	before := requestsByRoute(f.scrape())
	rng := rand.New(rand.NewPCG(1, 2))
	letters := "abcdefghijklmnopqrstuvwxyz0123456789"
	random := func(n int) string {
		b := make([]byte, n)
		for i := range b {
			b[i] = letters[rng.IntN(len(letters))]
		}
		return string(b)
	}
	const n = 200
	for i := 0; i < n; i++ {
		path := "/" + random(1+rng.IntN(8)) + "/" + random(1+rng.IntN(8))
		if i%3 == 0 {
			path = "/v1/channels/" + random(6) + "/" + random(5)
		}
		if i%5 == 0 {
			path = "/player-nope/" + random(6)
		}
		if code, _ := f.get(path); code != http.StatusNotFound {
			t.Fatalf("GET %s = %d, want 404", path, code)
		}
	}
	// The router answers these 405 without matching a route, so they are
	// unmatched too.
	methods := []string{"FOO", "BREW", "x" + random(10)}
	for _, m := range methods {
		f.do(httptest.NewRequest(m, "/healthz", nil))
	}
	series := f.scrape()
	after := requestsByRoute(series)
	for route := range after {
		if !routes[route] {
			t.Errorf("route label %q is not a route pattern", route)
		}
	}
	// The player route is a pattern with a placeholder: "/player-nope/x" is
	// not one of them, so every request above counted as unmatched.
	if got := after[unmatchedRoute] - before[unmatchedRoute]; got != n+float64(len(methods)) {
		t.Errorf("unmatched counted %v requests, want %d", got, n+len(methods))
	}
	seen := map[string]bool{}
	for k := range series {
		if strings.HasPrefix(k, "sluice_http_requests_total{") {
			m, _ := metricstest.Label(k, "method")
			seen[m] = true
		}
	}
	for m := range seen {
		switch m {
		case "GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE", otherMethod:
		default:
			t.Errorf("method label %q is not an HTTP method or %q", m, otherMethod)
		}
	}
	if !seen[otherMethod] {
		t.Error("requests with unusual methods were not counted as " + otherMethod)
	}
}

// The wrapper that counts a response must not change what streams out of it:
// a Range request to a segment is still answered 206 with the bytes asked
// for, over a real connection.
func TestRangeRequestsStillWorkThroughTheMetricsWrapper(t *testing.T) {
	origin := startMovingHLSOrigin(t, 3, 0, false, nil)
	f := newFixture(t)
	f.createChannel("rng", ch.Config{SourceType: ch.SourceHLS, SourceURL: origin.srv.URL + "/master.m3u8", Enabled: true})
	pl := f.waitPlaylist("/v1/channels/rng/media/v0.m3u8", 1)
	segURL := ""
	for _, line := range strings.Split(pl, "\n") {
		if strings.Contains(line, "/segments/") {
			segURL = strings.TrimSpace(line)
			break
		}
	}
	if segURL == "" {
		t.Fatalf("the playlist lists no segment:\n%s", pl)
	}
	path := strings.TrimPrefix(segURL, "http://gw.test")

	srv := httptest.NewServer(f.router)
	t.Cleanup(srv.Close)
	full, err := http.Get(srv.URL + path)
	if err != nil {
		t.Fatal(err)
	}
	all, _ := io.ReadAll(full.Body)
	full.Body.Close()
	if full.StatusCode != http.StatusOK || len(all) < 400 {
		t.Fatalf("segment = %d, %d bytes", full.StatusCode, len(all))
	}

	req, _ := http.NewRequest(http.MethodGet, srv.URL+path, nil)
	req.Header.Set("Range", "bytes=188-375")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	got, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusPartialContent {
		t.Fatalf("Range request = %d, want 206", resp.StatusCode)
	}
	if want := fmt.Sprintf("bytes 188-375/%d", len(all)); resp.Header.Get("Content-Range") != want {
		t.Errorf("Content-Range = %q, want %q", resp.Header.Get("Content-Range"), want)
	}
	if string(got) != string(all[188:376]) {
		t.Error("the ranged bytes are not the segment's bytes 188 to 375")
	}
	series := f.scrape()
	k := metricstest.Key("sluice_http_requests_total", "code=206", "method=GET", "route=/v1/channels/{channelID}/segments/{periodID}/{repID}/{segFile}")
	if series[k] != 1 {
		t.Errorf("%s = %v, want 1", k, series[k])
	}
}
