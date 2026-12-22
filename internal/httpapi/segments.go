package httpapi

// Serving stored media: segments, init sections, and the index lookups that
// resolve a request path to a file this gateway has actually published.

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/a840817a/sluice/internal/gwurl"
	"github.com/a840817a/sluice/internal/pathseg"
	"github.com/a840817a/sluice/internal/store"
	"github.com/go-chi/chi/v5"
)

// handleSegment serves a media segment from disk.
// It first looks up the Published path in the index; only segments that have
// passed the A/V barrier are served. Unknown segment numbers return 404.
//
// GET /v1/channels/{channelID}/segments/{periodID}/{repID}/{segFile}
func (s *Server) handleSegment(w http.ResponseWriter, r *http.Request) {
	channelID := chi.URLParam(r, "channelID")
	segFile := chi.URLParam(r, "segFile") // e.g. "000000001.m4s"
	periodID, ok := pathseg.Decode(chi.URLParam(r, "periodID"))
	repID, repOK := gwurl.ParseRepSegment(chi.URLParam(r, "repID"))
	if !ok || !repOK {
		http.NotFound(w, r)
		return
	}

	rt := s.manager.Get(channelID)
	if rt == nil {
		http.NotFound(w, r)
		return
	}

	// Parse segment number from filename.
	segNo, ok := parseSegNo(segFile)
	if !ok {
		http.NotFound(w, r)
		return
	}

	// Look up Published path in the index (VOD mode uses full-history index).
	if path := rt.SegmentPath(periodID, repID, segNo); path != "" {
		serveFile(w, r, path, segmentContentType(path))
		return
	}
	http.NotFound(w, r)
}

// handleInit serves the init segment for a representation.
// The init path is taken from any Published (or Committed) segment in the index.
// A PlayReady channel's init names the gateway's licence proxy, as its manifest
// does; the stored file keeps the origin's URL.
//
// GET /v1/channels/{channelID}/init/{periodID}/{repID}.mp4
func (s *Server) handleInit(w http.ResponseWriter, r *http.Request) {
	channelID := chi.URLParam(r, "channelID")
	periodID, ok := pathseg.Decode(chi.URLParam(r, "periodID"))
	repSeg, isMP4 := strings.CutSuffix(chi.URLParam(r, "initFile"), ".mp4")
	repID, repOK := gwurl.ParseRepSegment(repSeg)
	if !ok || !isMP4 || !repOK {
		http.NotFound(w, r)
		return
	}

	rt := s.manager.Get(channelID)
	if rt == nil {
		http.NotFound(w, r)
		return
	}

	path := rt.InitPath(periodID, repID)
	if path == "" {
		http.NotFound(w, r)
		return
	}
	if rt.Config().PlayReadyEnabled() {
		stored, err := os.ReadFile(path)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		served := s.presentations.PlayReadyInit(channelID, stored)
		// The file's time does not change when the licence URL or the switch
		// does, so a cached copy is checked by content instead.
		w.Header().Set("ETag", fmt.Sprintf(`"%x"`, sha256.Sum256(served)))
		w.Header().Set("Content-Type", "video/mp4")
		w.Header().Set("Cache-Control", mediaCacheControl)
		http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(served))
		return
	}
	serveFile(w, r, path, "video/mp4")
}

// mediaCacheControl lets players and caches keep a stored file for an hour.
const mediaCacheControl = "public, max-age=3600"

func serveFile(w http.ResponseWriter, r *http.Request, path, contentType string) {
	f, err := os.Open(path)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()

	stat, err := f.Stat()
	if err != nil {
		http.Error(w, "stat error", http.StatusInternalServerError)
		return
	}

	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cache-Control", mediaCacheControl)
	http.ServeContent(whileTaken(w, clientIdleLimit), r, stat.Name(), stat.ModTime(), f)
}

// clientIdleLimit is how long a client may leave a write of a stored file
// waiting before the gateway gives the connection up.
const clientIdleLimit = 30 * time.Second

// whileTaken returns w with the server's limit on a whole response replaced
// by the same limit on each write. A segment is a few megabytes, and on a
// link slower than the stream a viewer needs more than the server's limit to
// take one: cut off there, it is asked for again from its start and never
// arrives. ServeContent writes 32 KiB at a time, so a client is given up
// when it takes less than that in idle, which is when it has stopped
// reading.
func whileTaken(w http.ResponseWriter, idle time.Duration) http.ResponseWriter {
	return &takenWriter{ResponseWriter: w, rc: http.NewResponseController(w), idle: idle}
}

type takenWriter struct {
	http.ResponseWriter
	rc   *http.ResponseController
	idle time.Duration
}

func (t *takenWriter) Write(b []byte) (int, error) {
	// A writer without deadlines has no limit to move.
	_ = t.rc.SetWriteDeadline(time.Now().Add(t.idle))
	return t.ResponseWriter.Write(b)
}

// Unwrap lets http.ResponseController reach the underlying writer.
func (t *takenWriter) Unwrap() http.ResponseWriter { return t.ResponseWriter }

// parseSegNo parses the segment number from a filename like "000000001.m4s"
// or "000000001.ts".
func parseSegNo(segFile string) (uint64, bool) {
	n, _, ok := store.ParseSegmentFile(segFile)
	return n, ok
}

// segmentContentType picks the media type from the extension of the file that
// was actually resolved on disk, rather than from the requested name, so the
// stored format is always what determines the header.
func segmentContentType(path string) string {
	return store.FormatOfPath(path).ContentType()
}
