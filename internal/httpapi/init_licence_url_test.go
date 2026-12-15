package httpapi

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	ch "github.com/a840817a/sluice/internal/channel"
	"github.com/a840817a/sluice/internal/config"
	"github.com/a840817a/sluice/internal/mp4box"
)

// playReadyPSSH is a version 0 pssh box that holds playReadyObject(laURL).
func playReadyPSSH(t *testing.T, laURL string) []byte {
	t.Helper()
	object, err := base64.StdEncoding.DecodeString(playReadyObject(laURL))
	if err != nil {
		t.Fatal(err)
	}
	system := []byte{0x9a, 0x04, 0xf0, 0x79, 0x98, 0x40, 0x42, 0x86, 0xab, 0x92, 0xe6, 0x5b, 0xe0, 0x88, 0x5f, 0x95}
	return mp4box.Make("pssh", make([]byte, 4), system, binary.BigEndian.AppendUint32(nil, uint32(len(object))), object)
}

// withPSSH adds pssh as the last box of init's moov.
func withPSSH(t *testing.T, init, pssh []byte) []byte {
	t.Helper()
	top, err := mp4box.Parse(init, 0, len(init))
	if err != nil {
		t.Fatal(err)
	}
	moov, ok := mp4box.Child(top, "moov")
	if !ok {
		t.Fatal("init has no moov")
	}
	return bytes.Join([][]byte{init[:moov.Start], mp4box.Make("moov", init[moov.Body:moov.End], pssh), init[moov.End:]}, nil)
}

// A player that asks by the pssh (dash.js compares the manifest's with the
// init segment's) sees one and the same box in both, with the gateway's
// licence proxy in it. The stored init keeps the origin's bytes, and a cached
// init does not outlive a change of the base URL or of the PlayReady switch.
func TestInitSegmentNamesTheLicenceProxyTheManifestNames(t *testing.T) {
	const licenseServer = "https://license.example/rightsmanager.asmx"
	originPSSH := playReadyPSSH(t, licenseServer)
	o := startCENCOrigin(t, "cenc", func(mpd string) string {
		audio := strings.Index(mpd, "<!-- Audio -->")
		at := audio + strings.Index(mpd[audio:], "<SegmentTemplate")
		return mpd[:at] + `<ContentProtection schemeIdUri="urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95"><cenc:pssh>` +
			base64.StdEncoding.EncodeToString(originPSSH) + `</cenc:pssh></ContentProtection>` + mpd[at:]
	})
	audio := cencReps[1]
	originInit := withPSSH(t, o.fixture(t, "cenc", audio, "init.mp4"), originPSSH)
	o.extra.Store("a/init.mp4", originInit)

	f := newFixture(t)
	cfg := cencChannelConfig(o, cencVideoKey) // the audio stays encrypted
	cfg.EnablePlayReady = ch.BoolPtr(true)
	f.createChannel("c", cfg)
	f.waitMode("c", ch.ModeVOD.String())

	const proxy = "http://gw.test/v1/channels/c/license/playready"
	servedPSSH := playReadyPSSH(t, proxy)
	want := withPSSH(t, o.fixture(t, "cenc", audio, "init.mp4"), servedPSSH)

	get := func(header, value string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, initURL(audio), nil)
		if header != "" {
			req.Header.Set(header, value)
		}
		return f.do(req)
	}
	res := get("", "")
	if res.Code != http.StatusOK || !bytes.Equal(res.Body.Bytes(), want) {
		t.Fatalf("init: %d with %d bytes, want 200 with the origin's %d and the gateway's licence URL", res.Code, res.Body.Len(), len(originInit))
	}
	if ct, cc := res.Header().Get("Content-Type"), res.Header().Get("Cache-Control"); ct != "video/mp4" || cc != "public, max-age=3600" {
		t.Errorf("init headers: Content-Type %q, Cache-Control %q", ct, cc)
	}

	_, mpd := f.get("/v1/channels/c/manifest.mpd")
	m := regexp.MustCompile(`9a04f079-9840-4286-ab92-e65be0885f95"[^>]*><cenc:pssh>([^<]+)</`).FindSubmatch(mpd)
	if m == nil {
		t.Fatalf("manifest has no PlayReady pssh:\n%s", mpd)
	}
	if got, err := base64.StdEncoding.DecodeString(string(m[1])); err != nil || !bytes.Equal(got, servedPSSH) {
		t.Errorf("the manifest's pssh is not the init's: %q, %v", got, err)
	}

	path := f.mgr.Get("c").InitPath("", "a")
	if stored, err := os.ReadFile(path); err != nil || !bytes.Equal(stored, originInit) {
		t.Errorf("the stored init %s is not the origin's: %v", filepath.Base(path), err)
	}

	etag := res.Header().Get("ETag")
	if code := get("If-None-Match", etag).Code; etag == "" || code != http.StatusNotModified {
		t.Errorf("revalidation with ETag %q: %d, want 304", etag, code)
	}
	// A copy from before the rewrite knows only the stored file's time.
	if code := get("If-Modified-Since", "Fri, 01 Jan 2100 00:00:00 GMT").Code; code != http.StatusOK {
		t.Errorf("revalidation by time: %d, want 200", code)
	}
	if code := get("Range", "bytes=0-7").Code; code != http.StatusPartialContent {
		t.Errorf("range: %d, want 206", code)
	}

	// The gateway moves to another base URL: the cached init is out of date.
	f.mgr.StopAll()
	f = newFixture(t, withDataDir(f.DataDir), withConfig(func(c *config.Config) { c.Server.BaseURL = "http://other.test" }))
	f.waitMode("c", ch.ModeVOD.String())
	moved := withPSSH(t, o.fixture(t, "cenc", audio, "init.mp4"), playReadyPSSH(t, "http://other.test/v1/channels/c/license/playready"))
	if res := get("If-None-Match", etag); res.Code != http.StatusOK || !bytes.Equal(res.Body.Bytes(), moved) {
		t.Errorf("after a change of base URL: %d with %d bytes, want 200 with the new licence URL", res.Code, res.Body.Len())
	}

	cfg.EnablePlayReady = ch.BoolPtr(false)
	if w := f.admin(http.MethodPut, "/admin/api/channels/c", cfg); w.Code != http.StatusOK {
		t.Fatalf("switch PlayReady off: %d %s", w.Code, w.Body)
	}
	f.waitMode("c", ch.ModeVOD.String())
	res = get("If-None-Match", etag)
	if res.Code != http.StatusOK || !bytes.Equal(res.Body.Bytes(), originInit) {
		t.Errorf("with PlayReady off: %d with %d bytes, want 200 with the origin's %d", res.Code, res.Body.Len(), len(originInit))
	}
}
