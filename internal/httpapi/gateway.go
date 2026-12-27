package httpapi

import (
	"context"
	"fmt"
	"net/http"
	"path/filepath"

	ch "github.com/a840817a/sluice/internal/channel"
	"github.com/a840817a/sluice/internal/config"
	"github.com/a840817a/sluice/internal/store"
)

// GatewayOptions carries what the caller of NewGateway supplies beyond the
// config.
type GatewayOptions struct {
	// UI is the embedded web UI the router serves; main passes the real
	// handlers, and a nil member degrades to a "not loaded" placeholder.
	UI UI
	// OnVODReady, if set, is installed with Manager.SetOnVODReady before any
	// channel starts.
	OnVODReady func(channelID string)
}

// Gateway is the fully composed gateway: manager, channel store and the
// router that serves them, with every cross-component callback already wired.
//
// It exists so that composition is testable. main() adds only what a test
// cannot meaningfully assert on — flag parsing, logging, TLS selection,
// ListenAndServe and the wait for a signal before Shutdown — so anything that
// can silently go missing lives here instead.
type Gateway struct {
	Manager *ch.Manager
	Store   *ch.Store
	// HTTPServer is newHTTPServer(cfg.Server.Addr, router): the address, the
	// router as its Handler and the time limits of timelimits.go. main calls
	// its ListenAndServe or ListenAndServeTLS; Gateway.Shutdown calls its
	// Shutdown.
	HTTPServer *http.Server

	// cancel cancels the context NewGateway gave to Manager.Boot and
	// NewAdminServer.
	cancel context.CancelFunc
}

// NewGateway builds the gateway from cfg: it opens the channel store, wires the
// manager to it, starts every enabled stored channel, and builds the router
// with opts.UI.
//
// The channels started here and the admin server get a context that
// NewGateway makes and Shutdown cancels.
func NewGateway(cfg config.Config, opts GatewayOptions) (*Gateway, error) {
	// --- Data and export directories ---
	//
	// Before anything opens it. A data directory the process cannot write is a
	// deployment mistake that nothing downstream reports in time: the channel
	// store only reads at startup, /healthz never touches the directory, and a
	// container therefore reaches "healthy" and fails on the first segment
	// write instead — with an error that names a path deep inside the store
	// rather than the mount that caused it. Refusing here trades a running but
	// useless gateway for a startup failure that says what is wrong.
	if err := store.CheckDirs(cfg.Store.DataDir, cfg.Store.ExportDir); err != nil {
		return nil, err
	}

	// --- Channel store (channels.json) ---
	storePath := filepath.Join(cfg.Store.DataDir, "channels.json")
	chStore, err := ch.NewStore(storePath)
	if err != nil {
		return nil, fmt.Errorf("channel store init: %w", err)
	}

	// --- Channel manager ---
	manager := ch.NewManager(cfg, chStore)
	if opts.OnVODReady != nil {
		manager.SetOnVODReady(opts.OnVODReady)
	}
	srv := NewServer(cfg, manager)
	ctx, cancel := context.WithCancel(context.Background())
	manager.Boot(ctx)

	// --- HTTP routing ---
	adminSrv := NewAdminServer(ctx, manager)
	handler := NewRouter(cfg, srv, adminSrv, opts.UI)

	return &Gateway{
		Manager:    manager,
		Store:      chStore,
		HTTPServer: newHTTPServer(cfg.Server.Addr, handler),
		cancel:     cancel,
	}, nil
}

// Shutdown calls, in this order, HTTPServer.Shutdown with ctx,
// Manager.StopAll, and the cancel of the context NewGateway made. It returns
// the error of HTTPServer.Shutdown.
func (g *Gateway) Shutdown(ctx context.Context) error {
	err := g.HTTPServer.Shutdown(ctx)
	g.Manager.StopAll()
	g.cancel()
	return err
}
