package httpapi

import (
	"bytes"
	"compress/gzip"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	ch "github.com/a840817a/sluice/internal/channel"
	"github.com/go-chi/chi/v5"
)

// gunzip decodes body, and fails the test when it is not one whole gzip
// stream.
func gunzip(t *testing.T, body []byte) []byte {
	t.Helper()
	zr, err := gzip.NewReader(bytes.NewReader(body))
	if err != nil {
		t.Fatalf("the body is not gzip: %v", err)
	}
	out, err := io.ReadAll(zr)
	if err != nil {
		t.Fatalf("the gzip stream is broken: %v", err)
	}
	return out
}

// serveThroughCompress runs h behind compressMiddleware. A non-empty
// acceptEncoding is sent as Accept-Encoding; headers are further request
// headers as name, value pairs.
func serveThroughCompress(h http.HandlerFunc, acceptEncoding string, headers ...string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, "/x", nil)
	if acceptEncoding != "" {
		req.Header.Set("Accept-Encoding", acceptEncoding)
	}
	for i := 0; i+1 < len(headers); i += 2 {
		req.Header.Set(headers[i], headers[i+1])
	}
	rec := httptest.NewRecorder()
	compressMiddleware(h).ServeHTTP(rec, req)
	return rec
}

// replies is a handler that answers with contentType and body.
func replies(contentType string, body []byte) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", contentType)
		w.Write(body)
	}
}

var compressibleTypes = []string{
	"text/html", "text/css", "text/javascript", "application/javascript",
	"application/json", "application/dash+xml", "application/vnd.apple.mpegurl",
}

var sampleBody = []byte(strings.Repeat("#EXTINF:4.000000,\nseg.m4s\n", 200))

// Every type the gateway lists is compressed for a client that accepts gzip,
// with or without parameters on the Content-Type, and the body decodes to
// what the handler wrote.
func TestCompressibleTypesAreSentGzipped(t *testing.T) {
	for _, typ := range compressibleTypes {
		for _, ct := range []string{typ, typ + "; charset=utf-8"} {
			rec := serveThroughCompress(replies(ct, sampleBody), "gzip")
			if rec.Code != http.StatusOK {
				t.Errorf("%s: status %d", ct, rec.Code)
			}
			if got := rec.Header().Get("Content-Encoding"); got != "gzip" {
				t.Errorf("%s: Content-Encoding %q, want gzip", ct, got)
			}
			if got := rec.Header().Get("Vary"); got != "Accept-Encoding" {
				t.Errorf("%s: Vary %q, want Accept-Encoding", ct, got)
			}
			if got := rec.Header().Get("Content-Type"); got != ct {
				t.Errorf("%s: Content-Type became %q", ct, got)
			}
			if rec.Body.Len() >= len(sampleBody) {
				t.Errorf("%s: %d bytes sent for %d, the body was not compressed", ct, rec.Body.Len(), len(sampleBody))
			}
			if got := gunzip(t, rec.Body.Bytes()); !bytes.Equal(got, sampleBody) {
				t.Errorf("%s: the body decodes to %d bytes that differ from the %d written", ct, len(got), len(sampleBody))
			}
		}
	}
}

// How a handler writes does not matter: Write alone answers 200, chunks end
// up in one stream, and an explicit empty 200 is a valid empty stream.
func TestCompressionFollowsHowTheHandlerWrites(t *testing.T) {
	chunked := func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		for i := 0; i < 30; i++ {
			fmt.Fprintf(w, "chunk-%d;", i)
		}
	}
	var want strings.Builder
	for i := 0; i < 30; i++ {
		fmt.Fprintf(&want, "chunk-%d;", i)
	}
	empty := func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		w.WriteHeader(http.StatusOK)
	}
	writeOnly := replies("text/css", []byte("body{}"))
	for _, c := range []struct {
		name string
		h    http.HandlerFunc
		want string
	}{
		{"Write without WriteHeader", writeOnly, "body{}"},
		{"several chunks", chunked, want.String()},
		{"empty body", empty, ""},
	} {
		rec := serveThroughCompress(c.h, "gzip")
		if rec.Code != http.StatusOK || rec.Header().Get("Content-Encoding") != "gzip" {
			t.Errorf("%s: status %d, Content-Encoding %q", c.name, rec.Code, rec.Header().Get("Content-Encoding"))
			continue
		}
		if got := gunzip(t, rec.Body.Bytes()); string(got) != c.want {
			t.Errorf("%s: decoded %q, want %q", c.name, got, c.want)
		}
	}
}

// What is not compressed goes through byte for byte, without a
// Content-Encoding.
func TestOtherResponsesAreNotCompressed(t *testing.T) {
	body := []byte(strings.Repeat("0123456789", 100))
	status := func(code int, ct string) http.HandlerFunc {
		return func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", ct)
			w.WriteHeader(code)
			w.Write(body)
		}
	}
	encoded := func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Encoding", "br")
		w.Write(body)
	}
	for _, c := range []struct {
		name   string
		h      http.HandlerFunc
		accept string
		extra  []string
		code   int
	}{
		{"video/mp4", replies("video/mp4", body), "gzip", nil, 200},
		{"video/mp2t", replies("video/mp2t", body), "gzip", nil, 200},
		{"octet-stream", replies("application/octet-stream", body), "gzip", nil, 200},
		{"text/plain", replies("text/plain", body), "gzip", nil, 200},
		{"no Content-Type is not guessed", func(w http.ResponseWriter, _ *http.Request) { w.Header()["Content-Type"] = nil; w.Write(body) }, "gzip", nil, 200},
		{"404", status(404, "application/json"), "gzip", nil, 404},
		{"206", status(206, "application/json"), "gzip", nil, 206},
		{"304", status(304, "application/json"), "gzip", nil, 304},
		{"500", status(500, "text/html"), "gzip", nil, 500},
		{"already encoded", encoded, "gzip", nil, 200},
		{"Range request", replies("application/json", body), "gzip", []string{"Range", "bytes=0-9"}, 200},
		{"no Accept-Encoding", replies("application/json", body), "", nil, 200},
		{"identity", replies("application/json", body), "identity", nil, 200},
		{"gzip;q=0", replies("application/json", body), "gzip;q=0", nil, 200},
		{"deflate only", replies("application/json", body), "deflate, br", nil, 200},
	} {
		rec := serveThroughCompress(c.h, c.accept, c.extra...)
		if rec.Code != c.code {
			t.Errorf("%s: status %d, want %d", c.name, rec.Code, c.code)
		}
		enc := rec.Header().Get("Content-Encoding")
		if enc == "gzip" {
			t.Errorf("%s: was compressed", c.name)
		}
		if c.name == "already encoded" && enc != "br" {
			t.Errorf("%s: Content-Encoding %q, want the handler's br", c.name, enc)
		}
		if c.name != "already encoded" && enc != "" {
			t.Errorf("%s: Content-Encoding %q, want none", c.name, enc)
		}
		if c.code != http.StatusNotModified && !bytes.Equal(rec.Body.Bytes(), body) {
			t.Errorf("%s: the body changed (%d bytes, want %d)", c.name, rec.Body.Len(), len(body))
		}
	}
}

// Vary says the answer depends on Accept-Encoding for every response that
// could be compressed, also for a client that cannot take gzip, and for
// nothing else. A request for a range is passed on untouched, Vary included.
func TestVaryNamesAcceptEncodingOnCompressibleAnswers(t *testing.T) {
	for _, accept := range []string{"", "identity", "gzip;q=0", "gzip"} {
		rec := serveThroughCompress(replies("application/json", []byte("{}")), accept)
		if got := rec.Header().Get("Vary"); got != "Accept-Encoding" {
			t.Errorf("Accept-Encoding %q: Vary %q on a compressible 200, want Accept-Encoding", accept, got)
		}
	}
	for name, h := range map[string]http.HandlerFunc{
		"video/mp4": replies("video/mp4", []byte("x")),
		"404": func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusNotFound)
		},
		"already encoded": func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Content-Encoding", "br")
		},
	} {
		if got := serveThroughCompress(h, "gzip").Header().Get("Vary"); got != "" {
			t.Errorf("%s: Vary %q, want none", name, got)
		}
	}
	rec := serveThroughCompress(replies("application/json", []byte("{}")), "gzip", "Range", "bytes=0-0")
	if got := rec.Header().Get("Vary"); got != "" {
		t.Errorf("a Range request got Vary %q, want none", got)
	}
	// A Vary the handler set stays.
	rec = serveThroughCompress(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Vary", "Origin")
		w.Write([]byte("{}"))
	}, "gzip")
	if got := rec.Header().Values("Vary"); strings.Join(got, ",") != "Origin,Accept-Encoding" {
		t.Errorf("Vary lines %q, want Origin and Accept-Encoding", got)
	}
}

// A compressed body is not the stored bytes: its length and ranges go, and
// a strong validator turns weak. An answer left as it is keeps all of them.
func TestCompressedAnswerDropsStoredByteHeadersAndWeakensTheETag(t *testing.T) {
	withHeaders := func(etag string) http.HandlerFunc {
		return func(w http.ResponseWriter, _ *http.Request) {
			h := w.Header()
			h.Set("Content-Type", "application/dash+xml")
			h.Set("Content-Length", "4")
			h.Set("Accept-Ranges", "bytes")
			if etag != "" {
				h.Set("ETag", etag)
			}
			w.Write([]byte("<a/>"))
		}
	}
	for _, c := range []struct{ in, want string }{
		{`"abc"`, `W/"abc"`},
		{`W/"abc"`, `W/"abc"`},
		{"", ""},
	} {
		rec := serveThroughCompress(withHeaders(c.in), "gzip")
		if got := rec.Header().Get("ETag"); got != c.want {
			t.Errorf("ETag %q became %q, want %q", c.in, got, c.want)
		}
		if got := rec.Header().Get("Content-Length"); got != "" {
			t.Errorf("Content-Length %q kept on a compressed answer", got)
		}
		if got := rec.Header().Get("Accept-Ranges"); got != "" {
			t.Errorf("Accept-Ranges %q kept on a compressed answer", got)
		}
	}
	// Not compressed: the client refuses gzip, or the type is media.
	for name, rec := range map[string]*httptest.ResponseRecorder{
		"no gzip": serveThroughCompress(withHeaders(`"abc"`), "identity"),
		"media": serveThroughCompress(func(w http.ResponseWriter, _ *http.Request) {
			h := w.Header()
			h.Set("Content-Type", "video/mp4")
			h.Set("Content-Length", "4")
			h.Set("Accept-Ranges", "bytes")
			h.Set("ETag", `"abc"`)
			w.Write([]byte("<a/>"))
		}, "gzip"),
	} {
		h := rec.Header()
		if h.Get("ETag") != `"abc"` || h.Get("Content-Length") != "4" || h.Get("Accept-Ranges") != "bytes" {
			t.Errorf("%s: ETag %q, Content-Length %q, Accept-Ranges %q, want them as the handler set them",
				name, h.Get("ETag"), h.Get("Content-Length"), h.Get("Accept-Ranges"))
		}
	}
}

func TestAcceptsGzip(t *testing.T) {
	for _, c := range []struct {
		header string
		want   bool
	}{
		{"", false},
		{"identity", false},
		{"deflate, br", false},
		{"gzip", true},
		{"GZIP", true},
		{"Gzip", true},
		{"gzip, deflate, br", true},
		{"br, gzip", true},
		{"br;q=1.0, gzip;q=0.8", true},
		{"gzip;q=0.5", true},
		{"gzip; q=0.5", true},
		{"gzip;q=1", true},
		{"gzip ;q=0.5", true},
		{"gzip ;q=0", false},
		{"br,  gzip ;q=0.3 , deflate", true},
		{"gzip;q=0", false},
		{"gzip;q=0.0", false},
		{"gzip; q=0", false},
		{"GZIP;q=0", false},
		{"br, gzip;q=0", false},
		{"gzip;q=0, br", false},
		{"x-gzip", false},
		{"gzipped", false},
	} {
		r := httptest.NewRequest(http.MethodGet, "/", nil)
		if c.header != "" {
			r.Header.Set("Accept-Encoding", c.header)
		}
		if got := acceptsGzip(r); got != c.want {
			t.Errorf("Accept-Encoding %q: acceptsGzip %v, want %v", c.header, got, c.want)
		}
	}
}

// A client holds the weak ETag after a compressed answer, and asks with it
// again: http.ServeContent, as the static file server uses it, answers 304
// with no body, and still sends the whole file compressed when asked afresh.
func TestRevalidationWithTheWeakETagGets304(t *testing.T) {
	content := []byte(strings.Repeat("body { color: red }\n", 100))
	h := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/css; charset=utf-8")
		w.Header().Set("ETag", `"v1"`)
		http.ServeContent(w, r, "a.css", time.Time{}, bytes.NewReader(content))
	}

	first := serveThroughCompress(h, "gzip")
	etag := first.Header().Get("ETag")
	if first.Code != http.StatusOK || etag != `W/"v1"` || first.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("first answer: %d, ETag %q, Content-Encoding %q", first.Code, etag, first.Header().Get("Content-Encoding"))
	}
	if !bytes.Equal(gunzip(t, first.Body.Bytes()), content) {
		t.Fatal("the first answer does not decode to the file")
	}

	again := serveThroughCompress(h, "gzip", "If-None-Match", etag)
	if again.Code != http.StatusNotModified || again.Body.Len() != 0 {
		t.Errorf("revalidation with %s: %d with %d body bytes, want 304 with none", etag, again.Code, again.Body.Len())
	}
	if again.Header().Get("Content-Encoding") != "" {
		t.Errorf("a 304 carries Content-Encoding %q", again.Header().Get("Content-Encoding"))
	}
	// A different validator gets the file.
	other := serveThroughCompress(h, "gzip", "If-None-Match", `W/"v0"`)
	if other.Code != http.StatusOK || !bytes.Equal(gunzip(t, other.Body.Bytes()), content) {
		t.Errorf("a stale validator: %d, want 200 with the file", other.Code)
	}
}

// The gateway's own routes: playlists and the admin API are compressed and
// decode to what an uncompressed request gets, media and ranges are not
// touched, /metrics is compressed once, and a panic still answers 500.
func TestRouterCompressesPlaylistsAndAPIButNotMedia(t *testing.T) {
	origin := startHLSOrigin(t, 3)
	f := newFixture(t)
	f.createChannel("hls1", hlsChannelConfig(origin.URL))
	f.waitPlaylist("/v1/channels/hls1/media/v0.m3u8", 3)
	cenc := startCENCOrigin(t, "cenc", nil)
	f.createChannel("c", cencChannelConfig(cenc, cencVideoKey))
	f.waitMode("c", ch.ModeVOD.String())

	getWith := func(path string, admin bool, headers ...string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		if admin {
			req.SetBasicAuth(testAdminUser, testAdminPass)
		}
		for i := 0; i+1 < len(headers); i += 2 {
			req.Header.Set(headers[i], headers[i+1])
		}
		return f.do(req)
	}

	numbers := regexp.MustCompile(`[0-9][0-9.eE+:TZ-]*`)
	for _, c := range []struct {
		path  string
		admin bool
	}{
		{"/v1/channels/hls1/media/v0.m3u8", false},
		{"/v1/channels/hls1/master.m3u8", false},
		{"/v1/channels/c/manifest.mpd", false},
		{"/admin/api/channels", true},
		{"/admin/api/channels/hls1/status", true},
	} {
		plain := getWith(c.path, c.admin)
		if plain.Code != http.StatusOK || plain.Header().Get("Content-Encoding") != "" {
			t.Errorf("%s without Accept-Encoding: %d, Content-Encoding %q", c.path, plain.Code, plain.Header().Get("Content-Encoding"))
			continue
		}
		if plain.Header().Get("Vary") != "Accept-Encoding" {
			t.Errorf("%s: Vary %q on the uncompressed answer, want Accept-Encoding", c.path, plain.Header().Get("Vary"))
		}
		zipped := getWith(c.path, c.admin, "Accept-Encoding", "gzip")
		if zipped.Code != http.StatusOK || zipped.Header().Get("Content-Encoding") != "gzip" {
			t.Errorf("%s with gzip: %d, Content-Encoding %q, want 200 gzip", c.path, zipped.Code, zipped.Header().Get("Content-Encoding"))
			continue
		}
		// A channel's status carries counters, rates and times that move
		// between two requests: compare the answers with their numbers
		// blanked.
		steady := func(b []byte) []byte {
			if !c.admin {
				return b
			}
			return numbers.ReplaceAll(b, []byte("0"))
		}
		if got := steady(gunzip(t, zipped.Body.Bytes())); !bytes.Equal(got, steady(plain.Body.Bytes())) {
			t.Errorf("%s: the compressed answer decodes to different bytes than the plain one:\n%s\nvs\n%s", c.path, got, plain.Body)
		}
	}

	// A segment is media: not compressed, and a range is honoured.
	const seg = "/v1/channels/hls1/segments/0/v0/0.ts"
	full := getWith(seg, false, "Accept-Encoding", "gzip")
	if full.Code != http.StatusOK || full.Header().Get("Content-Encoding") != "" || full.Header().Get("Vary") != "" ||
		!bytes.Equal(full.Body.Bytes(), tsSegment(0)) {
		t.Errorf("segment: %d, Content-Encoding %q, Vary %q, %d bytes", full.Code, full.Header().Get("Content-Encoding"), full.Header().Get("Vary"), full.Body.Len())
	}
	init := initURL(cencReps[1])
	plainInit := getWith(init, false, "Accept-Encoding", "gzip")
	if plainInit.Code != http.StatusOK || plainInit.Header().Get("Content-Encoding") != "" || plainInit.Body.Len() < 16 {
		t.Fatalf("init: %d, Content-Encoding %q, %d bytes", plainInit.Code, plainInit.Header().Get("Content-Encoding"), plainInit.Body.Len())
	}
	part := getWith(init, false, "Accept-Encoding", "gzip", "Range", "bytes=0-7")
	if part.Code != http.StatusPartialContent || part.Header().Get("Content-Encoding") != "" ||
		!bytes.Equal(part.Body.Bytes(), plainInit.Body.Bytes()[:8]) {
		t.Errorf("init range: %d, Content-Encoding %q, %d bytes, want 206 with the first 8", part.Code, part.Header().Get("Content-Encoding"), part.Body.Len())
	}
	// A range of a playlist is passed through as it is.
	rp := getWith("/v1/channels/hls1/media/v0.m3u8", false, "Accept-Encoding", "gzip", "Range", "bytes=0-6")
	if rp.Header().Get("Content-Encoding") != "" || (rp.Code == http.StatusPartialContent && rp.Body.String() != "#EXTM3U") {
		t.Errorf("playlist range: %d, Content-Encoding %q, body %q", rp.Code, rp.Header().Get("Content-Encoding"), rp.Body)
	}

	// /metrics compresses by itself: one gzip layer, and plain text inside.
	m := getWith("/metrics", false, "Accept-Encoding", "gzip")
	if m.Code != http.StatusOK || m.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("/metrics: %d, Content-Encoding %q", m.Code, m.Header().Get("Content-Encoding"))
	}
	text := gunzip(t, m.Body.Bytes())
	if !bytes.Contains(text, []byte("# HELP ")) {
		t.Errorf("/metrics decodes once to %.80q, want the Prometheus text", text)
	}
	if bytes.HasPrefix(text, []byte{0x1f, 0x8b}) {
		t.Error("/metrics was compressed twice")
	}
}

// A handler that panics behind recovery and compression (the base middleware's order) is still answered 500,
// also from a client that takes gzip and a type that would be compressed.
func TestPanicBehindBaseMiddlewareIsStill500WithCompression(t *testing.T) {
	// useBaseMiddleware's own chain, less the logging that counts requests
	// in the process-wide registry other tests read absolute values from.
	r := chi.NewRouter()
	r.Use(recoveryMiddleware)
	r.Use(compressMiddleware)
	r.Get("/boom", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		panic("kaboom")
	})
	r.Get("/ok", replies("application/json", []byte(`{"ok":true}`)))
	for i := 0; i < 3; i++ {
		req := httptest.NewRequest(http.MethodGet, "/boom", nil)
		req.Header.Set("Accept-Encoding", "gzip")
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		if rec.Code != http.StatusInternalServerError || rec.Header().Get("Content-Encoding") != "" {
			t.Errorf("panic: %d, Content-Encoding %q, want 500 uncompressed", rec.Code, rec.Header().Get("Content-Encoding"))
		}
	}
	// The pool and the writers survive it.
	req := httptest.NewRequest(http.MethodGet, "/ok", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if got := gunzip(t, rec.Body.Bytes()); string(got) != `{"ok":true}` {
		t.Errorf("after a panic: %q", got)
	}
}

// The wrapper does not hide the connection: a handler can still move its
// write deadline, compressed or not (a long download relies on this).
func TestWriteDeadlineReachesTheConnectionThroughTheCompressor(t *testing.T) {
	errs := make(chan error, 2)
	h := func(ct string) http.HandlerFunc {
		return func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", ct)
			errs <- http.NewResponseController(w).SetWriteDeadline(time.Now().Add(time.Minute))
			w.Write([]byte(`{"a":1}`))
		}
	}
	mux := http.NewServeMux()
	mux.Handle("/json", h("application/json"))
	mux.Handle("/mp4", h("video/mp4"))
	srv := httptest.NewServer(compressMiddleware(mux))
	t.Cleanup(srv.Close)
	client := &http.Client{Transport: &http.Transport{DisableCompression: true}}

	for _, c := range []struct{ path, encoding string }{{"/json", "gzip"}, {"/mp4", ""}} {
		req, _ := http.NewRequest(http.MethodGet, srv.URL+c.path, nil)
		req.Header.Set("Accept-Encoding", "gzip")
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(res.Body)
		res.Body.Close()
		if err := <-errs; err != nil {
			t.Errorf("%s: SetWriteDeadline: %v", c.path, err)
		}
		if got := res.Header.Get("Content-Encoding"); got != c.encoding {
			t.Errorf("%s: Content-Encoding %q, want %q", c.path, got, c.encoding)
		}
		if c.encoding == "gzip" {
			body = gunzip(t, body)
		}
		if string(body) != `{"a":1}` {
			t.Errorf("%s: body %q", c.path, body)
		}
	}
}

// The compressors are pooled and reused by many requests at once; every
// answer still decodes to its own body.
func TestConcurrentCompressedRequestsDecodeCorrectly(t *testing.T) {
	h := compressMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Write([]byte(r.URL.Query().Get("body")))
	}))
	var wg sync.WaitGroup
	for g := 0; g < 50; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 20; i++ {
				want := strings.Repeat(fmt.Sprintf("g%d-i%d,", g, i), 50+g*i)
				req := httptest.NewRequest(http.MethodGet, "/x?body="+url.QueryEscape(want), nil)
				req.Header.Set("Accept-Encoding", "gzip")
				rec := httptest.NewRecorder()
				h.ServeHTTP(rec, req)
				zr, err := gzip.NewReader(rec.Body)
				if err != nil {
					t.Errorf("g%d i%d: %v", g, i, err)
					return
				}
				got, err := io.ReadAll(zr)
				if err != nil || string(got) != want {
					t.Errorf("g%d i%d: decoded %d bytes (%v), want %d", g, i, len(got), err, len(want))
					return
				}
			}
		}()
	}
	wg.Wait()
}
