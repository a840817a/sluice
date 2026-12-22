package httpapi

import (
	"compress/gzip"
	"io"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"sync"
)

// compressible lists the media types worth compressing: the pages and their
// scripts, the manifests and playlists, and JSON. Media is compressed
// already, and a live playlist that lists a day of segments is most of what a
// viewer on a slow link fetches besides it.
var compressible = map[string]bool{
	"text/html":                     true,
	"text/css":                      true,
	"text/javascript":               true,
	"application/javascript":        true,
	"application/json":              true,
	"application/dash+xml":          true,
	"application/vnd.apple.mpegurl": true,
}

// gzipWriters keeps compressors for reuse: a new one allocates about a
// megabyte, and a player asks for its playlist every few seconds.
var gzipWriters = sync.Pool{New: func() any { return gzip.NewWriter(io.Discard) }}

// compressMiddleware sends a complete response of a compressible type with
// gzip to a client that accepts it. A request for a byte range is left
// alone: a range counts bytes of what is stored.
func compressMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Range") != "" {
			next.ServeHTTP(w, r)
			return
		}
		cw := &compressWriter{ResponseWriter: w, accepted: acceptsGzip(r)}
		defer cw.close()
		next.ServeHTTP(cw, r)
	})
}

// acceptsGzip reports whether the request's Accept-Encoding names gzip
// without refusing it.
func acceptsGzip(r *http.Request) bool {
	for _, part := range strings.Split(r.Header.Get("Accept-Encoding"), ",") {
		coding, params, _ := strings.Cut(strings.TrimSpace(part), ";")
		if !strings.EqualFold(strings.TrimSpace(coding), "gzip") {
			continue
		}
		q, isQ := strings.CutPrefix(strings.ReplaceAll(params, " ", ""), "q=")
		if !isQ {
			return true
		}
		weight, err := strconv.ParseFloat(q, 64)
		return err != nil || weight > 0
	}
	return false
}

// compressWriter decides when the status is written, from the headers the
// handler has set by then.
type compressWriter struct {
	http.ResponseWriter
	accepted    bool
	wroteHeader bool
	gz          *gzip.Writer // set while the body is being compressed
}

// Unwrap lets http.ResponseController reach the underlying writer's
// deadlines.
func (cw *compressWriter) Unwrap() http.ResponseWriter { return cw.ResponseWriter }

func (cw *compressWriter) WriteHeader(code int) {
	if cw.wroteHeader {
		cw.ResponseWriter.WriteHeader(code)
		return
	}
	cw.wroteHeader = true
	h := cw.Header()
	mediaType, _, _ := mime.ParseMediaType(h.Get("Content-Type"))
	if code == http.StatusOK && compressible[mediaType] && h.Get("Content-Encoding") == "" {
		// What a cache keeps for this URL depends on what the client accepts.
		h.Add("Vary", "Accept-Encoding")
		if cw.accepted {
			h.Set("Content-Encoding", "gzip")
			h.Del("Content-Length")
			h.Del("Accept-Ranges")
			// The compressed bytes are not the bytes the validator was made
			// for; a weak one still says they carry the same content.
			if etag := h.Get("ETag"); etag != "" && !strings.HasPrefix(etag, "W/") {
				h.Set("ETag", "W/"+etag)
			}
			cw.gz = gzipWriters.Get().(*gzip.Writer)
			cw.gz.Reset(cw.ResponseWriter)
		}
	}
	cw.ResponseWriter.WriteHeader(code)
}

func (cw *compressWriter) Write(b []byte) (int, error) {
	if !cw.wroteHeader {
		cw.WriteHeader(http.StatusOK)
	}
	if cw.gz != nil {
		return cw.gz.Write(b)
	}
	return cw.ResponseWriter.Write(b)
}

// close ends the compressed body and gives the compressor back.
func (cw *compressWriter) close() {
	if cw.gz == nil {
		return
	}
	cw.gz.Close()
	gzipWriters.Put(cw.gz)
	cw.gz = nil
}
