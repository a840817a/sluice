package httpapi

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	ch "github.com/a840817a/sluice/internal/channel"
	"github.com/a840817a/sluice/internal/dashdecrypt"
)

// publicRouteExceptions are the routes with {channelID} outside /admin that
// may answer something other than a 404 for a channel that is not running
// (ADR-0018). Every other one must answer a channel that does not exist, one
// the operator stopped and one that failed to start with the same 404 and the
// same body, so a player or a probe cannot tell them apart.
var publicRouteExceptions = map[string]string{
	// The page has to load to tell the viewer the channel is gone; it reads
	// the health route for that.
	"GET /player/{channelID}": "serves the player page for any ID",
	// Health answers 200 with running false for every channel not running.
	"GET /v1/channels/{channelID}/health": "answers 200, running false",
}

// The values of the route parameters other than {channelID}. A route with a
// parameter that is not here fails the test, which says to add it.
var publicRouteParams = map[string]string{
	"playlist": "v0.m3u8", "keyID": "abc", "periodID": "0", "repID": "v0",
	"segFile": "000000001.m4s", "initFile": "v0.mp4",
}

var routeParam = regexp.MustCompile(`\{(\w+)\}`)

// Every public route that names a channel answers a missing channel, a
// stopped one and one that failed to start with the same 404 and the same
// body. The routes are the router's own, walked, so a public route added
// later without the rule fails here instead of being tested only if someone
// remembers it.
func TestPublicChannelRoutesAnswerAChannelNotRunningAlike(t *testing.T) {
	const missing, stopped, failed = "nope", "stopped", "failed"
	f := newFixture(t, withStoredChannel(stopped, ch.Config{SourceURL: "http://127.0.0.1:1/live.mpd"}))

	// A start that cannot work: an interrupted conversion that cannot be
	// recovered without losing a copy keeps a DASH decrypt channel down.
	for _, dir := range []string{
		filepath.Join(f.DataDir, failed, "periods", "p0", "audio_1", "a0"),
		filepath.Join(f.DataDir, failed, dashdecrypt.StagingDirName, "p0", "audio_1.old", "a0"),
	} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	w := f.admin(http.MethodPost, "/admin/api/channels", struct {
		ID string `json:"id"`
		ch.Config
	}{failed, dashDecryptChannel("10101010101010101010101010101010:00112233445566778899aabbccddeeff")})
	if w.Code != http.StatusInternalServerError {
		t.Fatalf("create: %d %s, want 500", w.Code, w.Body)
	}
	if st := f.status(failed); st.Running || st.Stopped {
		t.Fatalf("failed channel: running=%v stopped=%v, want neither", st.Running, st.Stopped)
	}
	if st := f.status(stopped); st.Running || !st.Stopped {
		t.Fatalf("stopped channel: running=%v stopped=%v, want stopped", st.Running, st.Stopped)
	}

	routes, ok := f.router.(chi.Routes)
	if !ok {
		t.Fatalf("the router is a %T", f.router)
	}
	checked := 0
	err := chi.Walk(routes, func(method, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		// OPTIONS is the CORS preflight, answered 204 for any ID before a
		// handler runs, so it says nothing of the channel.
		if method == http.MethodOptions || strings.HasPrefix(route, "/admin/") || !strings.Contains(route, "{channelID}") {
			return nil
		}
		if _, ok := publicRouteExceptions[method+" "+route]; ok {
			return nil
		}
		answer := func(id string) (int, string) {
			path := routeParam.ReplaceAllStringFunc(route, func(p string) string {
				name := p[1 : len(p)-1]
				if name == "channelID" {
					return id
				}
				v, ok := publicRouteParams[name]
				if !ok {
					t.Errorf("%s %s: no test value for {%s}", method, route, name)
				}
				return v
			})
			rec := f.do(httptest.NewRequest(method, path, nil))
			return rec.Code, rec.Body.String()
		}
		checked++
		wantCode, wantBody := answer(missing)
		if wantCode != http.StatusNotFound {
			t.Errorf("%s %s: a missing channel answers %d, want 404", method, route, wantCode)
		}
		for _, id := range []string{stopped, failed} {
			if code, body := answer(id); code != wantCode || body != wantBody {
				t.Errorf("%s %s: channel %q answers %d %q, a missing one %d %q", method, route, id, code, body, wantCode, wantBody)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	// The eight data routes: manifest, master, media playlist, key, segment,
	// init and the two licence POSTs. Fewer means the walk missed some.
	if checked < 8 {
		t.Errorf("%d public routes were checked, want at least 8", checked)
	}
}
