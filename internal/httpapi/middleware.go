package httpapi

import (
	"log/slog"
	"net/http"
	"runtime/debug"
	"strconv"
	"time"

	"github.com/a840817a/sluice/internal/metrics"
	"github.com/go-chi/chi/v5"
)

// responseWriter wraps http.ResponseWriter to capture the status code.
type responseWriter struct {
	http.ResponseWriter
	status int
}

func (rw *responseWriter) WriteHeader(code int) {
	rw.status = code
	rw.ResponseWriter.WriteHeader(code)
}

// Unwrap lets http.ResponseController reach the underlying writer's
// deadlines and flushing.
func (rw *responseWriter) Unwrap() http.ResponseWriter { return rw.ResponseWriter }

// unmatchedRoute is the route label of a request that matched no route.
const unmatchedRoute = "unmatched"

// otherMethod is the method label of a request whose method is not one of
// the standard ones, so a client cannot make up label values.
const otherMethod = "OTHER"

// routeLabel is the route pattern the router matched r with, which names the
// handler and not what the client asked for.
func routeLabel(r *http.Request) string {
	if rctx := chi.RouteContext(r.Context()); rctx != nil {
		if p := rctx.RoutePattern(); p != "" {
			return p
		}
	}
	return unmatchedRoute
}

func methodLabel(m string) string {
	switch m {
	case http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut, http.MethodPatch,
		http.MethodDelete, http.MethodOptions, http.MethodConnect, http.MethodTrace:
		return m
	}
	return otherMethod
}

// loggingMiddleware logs every request with method, path, status, and latency,
// and counts it by the route that served it.
func loggingMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		rw := &responseWriter{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(rw, r)
		latency := time.Since(start)
		route, method := routeLabel(r), methodLabel(r.Method)
		metrics.HTTPRequests.WithLabelValues(route, method, strconv.Itoa(rw.status)).Inc()
		metrics.HTTPRequestDuration.WithLabelValues(route, method).Observe(latency.Seconds())
		slog.Info("http",
			"method", r.Method,
			"path", r.URL.Path,
			"status", rw.status,
			"latency", latency.String(),
			"remote", r.RemoteAddr,
		)
	})
}

// corsMiddleware adds CORS headers so browsers (e.g. Shaka Player) can fetch
// manifests, segments, and init files from any origin.
func corsMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Custom-Data, X-Playready-Custom-Data")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// useBaseMiddleware gives r the middlewares every route has. Logging is the
// outer one: recovery answers a panicking handler with 500 inside it, so
// that request is logged and counted as a 500 like any other. Compression is
// the inner one, so what recovery answers is not compressed into a body the
// handler had begun.
func useBaseMiddleware(r chi.Router) {
	r.Use(loggingMiddleware)
	r.Use(recoveryMiddleware)
	r.Use(compressMiddleware)
}

// recoveryMiddleware catches a handler's panic, logs it with the request and
// the stack, and answers 500. A handler that had already sent its status
// cannot take it back: the client keeps that status, with the error text
// after whatever body it was sent, while the request is logged and counted
// as the 500 it became.
func recoveryMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if rec := recover(); rec != nil {
				slog.Error("panic in handler",
					"recover", rec,
					"method", r.Method,
					"path", r.URL.Path,
					"stack", string(debug.Stack()),
				)
				http.Error(w, "internal server error", http.StatusInternalServerError)
			}
		}()
		next.ServeHTTP(w, r)
	})
}
