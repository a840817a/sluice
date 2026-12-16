package httpapi

import (
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync/atomic"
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

// A viewer's request that fails once its channel has been deleted leaves no
// series behind: a new channel of the same ID would start with its count.
func TestAFailureAfterTheDeleteIsNotCounted(t *testing.T) {
	f := newFixture(t)
	arrived, release := make(chan struct{}, 8), make(chan struct{})
	var block atomic.Bool
	inner := startEncryptedOrigin(t, 3, true, nil)
	target, _ := url.Parse(inner.URL)
	mux := http.NewServeMux()
	mux.Handle("/", httputil.NewSingleHostReverseProxy(target))
	fail := func(w http.ResponseWriter, r *http.Request) {
		if block.Load() {
			arrived <- struct{}{}
			<-release
		}
		panic(http.ErrAbortHandler) // no answer: what asked has failed
	}
	mux.HandleFunc("/key.bin", fail)
	mux.HandleFunc("/license", fail)
	origin := httptest.NewServer(mux)
	t.Cleanup(origin.Close)

	f.createChannel("enc", encChannelConfig(origin.URL))
	f.waitPlaylist(encPlaylistPath, 3)
	f.createChannel("lic", ch.Config{
		SourceURL:          "http://127.0.0.1:1/live.mpd",
		WidevineLicenseURL: origin.URL + "/license",
		EnableWidevine:     ch.BoolPtr(true),
		Enabled:            true,
	})
	block.Store(true)

	requests := map[string]*http.Request{
		"enc": httptest.NewRequest(http.MethodGet, "/v1/channels/enc/key/"+hlskey.KeyID(origin.URL+"/key.bin"), nil),
		"lic": httptest.NewRequest(http.MethodPost, "/v1/channels/lic/license/widevine", strings.NewReader("challenge")),
	}
	codes := make(chan int, len(requests))
	for _, r := range requests {
		go func() { codes <- f.do(r).Code }()
		<-arrived
	}
	for id := range requests {
		if w := f.admin(http.MethodDelete, "/admin/api/channels/"+id, nil); w.Code >= 300 {
			t.Fatalf("delete %s = %d %s", id, w.Code, w.Body)
		}
	}
	close(release)
	for range requests {
		if code := <-codes; code != http.StatusBadGateway {
			t.Fatalf("a request whose server gave no answer = %d, want 502", code)
		}
	}
	for id := range requests {
		if left := metricstest.Channel(f.scrape(), id); len(left) != 0 {
			t.Errorf("the deleted channel %s has series: %v", id, left)
		}
	}
}
