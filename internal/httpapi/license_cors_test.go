package httpapi

import (
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	ch "github.com/a840817a/sluice/internal/channel"
)

// A licence server that answers CORS itself does not double the gateway's
// three CORS headers: a browser refuses an answer that names two origins.
// Its other headers, Access-Control-Expose-Headers among them, are passed on.
func TestLicenseAnswerCarriesTheGatewaysCORSHeadersOnce(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "https://player.example")
		w.Header().Set("Access-Control-Allow-Methods", "POST")
		w.Header().Set("Access-Control-Allow-Headers", "X-Upstream")
		w.Header().Set("Access-Control-Expose-Headers", "X-License-Reason")
		w.Header().Set("X-License-Reason", "granted")
		_, _ = w.Write([]byte("licence"))
	}))
	t.Cleanup(upstream.Close)

	f := newFixture(t)
	f.createChannel("lic", ch.Config{
		SourceURL:           "http://127.0.0.1:1/live.mpd",
		PlayReadyLicenseURL: upstream.URL,
		EnablePlayReady:     ch.BoolPtr(true),
		Enabled:             true,
	})
	w := f.do(httptest.NewRequest(http.MethodPost, "/v1/channels/lic/license/playready", strings.NewReader("challenge")))
	if w.Code != http.StatusOK || w.Body.String() != "licence" {
		t.Fatalf("licence answer: %d %q", w.Code, w.Body.String())
	}
	for name, want := range map[string][]string{
		"Access-Control-Allow-Origin":   {"*"},
		"Access-Control-Allow-Methods":  {"GET, POST, OPTIONS"},
		"Access-Control-Allow-Headers":  {"Content-Type, Authorization, X-Custom-Data, X-Playready-Custom-Data"},
		"Access-Control-Expose-Headers": {"X-License-Reason"},
		"X-License-Reason":              {"granted"},
	} {
		if got := w.Header().Values(name); !slices.Equal(got, want) {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}
}
