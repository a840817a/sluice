package httpapi

import (
	"net/http"
	"time"
)

// The time limits of the gateway's HTTP server.
const (
	// requestReadLimit is the server's ReadTimeout.
	requestReadLimit = 15 * time.Second
	// responseLimit is the server's WriteTimeout. serveFile passes the same
	// constant to whileTaken, whose writer sets the write deadline that far
	// ahead at each Write. handleExportFile sets the zero write deadline
	// before it serves an export's file.
	responseLimit = 30 * time.Second
	// keepAliveLimit is the server's IdleTimeout.
	keepAliveLimit = 60 * time.Second
)

// newHTTPServer returns a server for addr and handler with the three limits
// above.
func newHTTPServer(addr string, handler http.Handler) *http.Server {
	return &http.Server{
		Addr:         addr,
		Handler:      handler,
		ReadTimeout:  requestReadLimit,
		WriteTimeout: responseLimit,
		IdleTimeout:  keepAliveLimit,
	}
}
