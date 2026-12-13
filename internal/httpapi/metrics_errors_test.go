package httpapi

import (
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"strings"
	"testing"

	ch "github.com/a840817a/sluice/internal/channel"
	"github.com/a840817a/sluice/internal/hlskey"
	"github.com/a840817a/sluice/internal/metrics/metricstest"
)

// A key server that fails is counted for the channel that asked: once as a
// failed key proxy request and as failed warms of the cache.
func TestKeyProxyAndWarmFailuresAreCounted(t *testing.T) {
	inner := startEncryptedOrigin(t, 3, true, nil)
	target, _ := url.Parse(inner.URL)
	proxy := httputil.NewSingleHostReverseProxy(target)
	mux := http.NewServeMux()
	mux.HandleFunc("/key.bin", func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "no key for you", http.StatusInternalServerError)
	})
	mux.Handle("/", proxy)
	origin := httptest.NewServer(mux)
	t.Cleanup(origin.Close)

	f := newFixture(t)
	f.createChannel("enc", encChannelConfig(origin.URL))
	f.waitPlaylist(encPlaylistPath, 3)

	keyPath := "/v1/channels/enc/key/" + hlskey.KeyID(origin.URL+"/key.bin")
	before := f.scrape()
	if code, _ := f.get(keyPath); code != http.StatusBadGateway {
		t.Fatalf("key request with the key server failing = %d, want 502", code)
	}
	after := f.scrape()
	k := metricstest.Key("sluice_key_proxy_errors_total", "channel=enc")
	if after[k]-before[k] != 1 {
		t.Errorf("key proxy errors grew by %v, want 1", after[k]-before[k])
	}
	if got := after[metricstest.Key("sluice_key_warm_errors_total", "channel=enc")]; got < 1 {
		t.Errorf("key warm errors = %v, want at least one failed warm", got)
	}
}

// A license server that cannot be reached is counted per DRM system.
func TestLicenseProxyFailuresAreCountedPerDRM(t *testing.T) {
	f := newFixture(t)
	f.createChannel("lic", ch.Config{
		SourceURL:           "http://127.0.0.1:1/live.mpd",
		PlayReadyLicenseURL: "http://127.0.0.1:1/pr",
		WidevineLicenseURL:  "http://127.0.0.1:1/wv",
		EnablePlayReady:     ch.BoolPtr(true),
		EnableWidevine:      ch.BoolPtr(true),
		Enabled:             true,
	})
	before := f.scrape()
	for _, drm := range []string{"playready", "widevine", "widevine"} {
		w := f.do(httptest.NewRequest(http.MethodPost, "/v1/channels/lic/license/"+drm, strings.NewReader("challenge")))
		if w.Code != http.StatusBadGateway {
			t.Fatalf("%s license with the server down = %d, want 502", drm, w.Code)
		}
	}
	after := f.scrape()
	for drm, want := range map[string]float64{"playready": 1, "widevine": 2} {
		k := metricstest.Key("sluice_license_proxy_errors_total", "channel=lic", "drm="+drm)
		if got := after[k] - before[k]; got != want {
			t.Errorf("%s errors grew by %v, want %v", drm, got, want)
		}
	}
}
