package channel

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	gocfg "github.com/a840817a/sluice/internal/config"
	"github.com/a840817a/sluice/internal/dashingest"
	"github.com/a840817a/sluice/internal/hlsingest"
	"github.com/a840817a/sluice/internal/index"
	imdp "github.com/a840817a/sluice/internal/mpd"
	"github.com/a840817a/sluice/internal/progress"
)

// fakeSource is a Source whose answers a test sets directly.
type fakeSource struct {
	finished    atomic.Bool
	wasLive     bool
	status      *SourceStatus
	persistMeta bool
	warnings    []string
	// checkpointCtx records the context Checkpoint was called with.
	checkpointCtx context.Context
}

func (f *fakeSource) Run(ctx context.Context) error { <-ctx.Done(); return ctx.Err() }
func (f *fakeSource) FinishedAsset() bool           { return f.finished.Load() }
func (f *fakeSource) WasLive() bool                 { return f.wasLive }
func (f *fakeSource) Status() *SourceStatus         { return f.status }
func (f *fakeSource) PersistsSegmentMeta() bool     { return f.persistMeta }
func (f *fakeSource) Checkpoint(ctx context.Context, _ index.Snapshot) []string {
	f.checkpointCtx = ctx
	return f.warnings
}

// The DASH adapter answers from the last MPD the watcher parsed, and says
// the origin was live once any MPD it parsed was dynamic.
func TestDASHSourceAnswersFromTheMPD(t *testing.T) {
	for _, tc := range []struct {
		name         string
		mpdTypes     []imdp.PresentationType
		wantFinished bool
		wantWasLive  bool
		wantStatus   *SourceStatus
	}{
		{"before the first fetch", nil, false, false, nil},
		{"live", []imdp.PresentationType{imdp.PresentationDynamic}, false, true, &SourceStatus{OriginType: "dynamic"}},
		{"finished asset", []imdp.PresentationType{imdp.PresentationStatic}, true, false, &SourceStatus{OriginType: "static"}},
		{"a live stream that ended", []imdp.PresentationType{imdp.PresentationDynamic, imdp.PresentationStatic}, true, true, &SourceStatus{OriginType: "static"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := dashingest.NewWatcher(gocfg.Config{}, "c", nil, index.NewChannelIndex(index.PublishImmediately, index.Retention{}), nil)
			for _, mpdType := range tc.mpdTypes {
				w.Description().Accept(nil, &imdp.ParsedMPD{Type: mpdType}, nil, time.Now())
			}
			s := dashSource{w}
			if got := s.FinishedAsset(); got != tc.wantFinished {
				t.Errorf("FinishedAsset = %v, want %v", got, tc.wantFinished)
			}
			if got := s.WasLive(); got != tc.wantWasLive {
				t.Errorf("WasLive = %v, want %v", got, tc.wantWasLive)
			}
			if got := s.Status(); (got == nil) != (tc.wantStatus == nil) || got != nil && *got != *tc.wantStatus {
				t.Errorf("Status = %+v, want %+v", got, tc.wantStatus)
			}
			if s.PersistsSegmentMeta() {
				t.Error("DASH reports sidecar records; fMP4 carries its own timing")
			}
			if w := s.Checkpoint(context.Background(), index.Snapshot{}); w != nil {
				t.Errorf("DASH checkpoint = %v, want nothing to do", w)
			}
		})
	}
}

// Before discovery an HLS source knows nothing about the origin, but its
// segments always carry sidecar records.
func TestHLSSourceBeforeDiscovery(t *testing.T) {
	s := hlsSource{w: &hlsingest.Watcher{}}
	if s.FinishedAsset() || s.WasLive() || s.Status() != nil {
		t.Errorf("FinishedAsset = %v, WasLive = %v, Status = %+v before discovery; want false, false, nil",
			s.FinishedAsset(), s.WasLive(), s.Status())
	}
	if !s.PersistsSegmentMeta() {
		t.Error("HLS does not report sidecar records; MPEG-TS timing lives there")
	}
}

// A live channel is promoted to static ingesting as soon as its source says
// the origin is a finished asset — unless a restore suppressed auto-VOD.
func TestAwaitStaticOriginAsksTheSource(t *testing.T) {
	for _, tc := range []struct {
		name       string
		suppressed bool
		want       ChannelMode
	}{
		{"promotes", false, ModeStaticIngesting},
		{"suppressed stays live", true, ModeLive},
	} {
		t.Run(tc.name, func(t *testing.T) {
			src := &fakeSource{}
			src.finished.Store(true)
			rt := completeRuntime(t, "c", Config{}, withSource(src), withProgress(progress.New()))
			rt.modes.begin(ModeLive, tc.suppressed, 0)
			ctx, cancel := context.WithTimeout(context.Background(), 3*staticOriginPollInterval)
			defer cancel()

			(&Manager{}).awaitStaticOrigin(ctx, rt)

			if got := rt.Mode(); got != tc.want {
				t.Errorf("mode = %s, want %s", got, tc.want)
			}
		})
	}
}

func TestStatusReportsTheSourceStatus(t *testing.T) {
	want := &SourceStatus{EndedTargets: 2, PollTargets: 3}
	rt := completeRuntime(t, "c", Config{}, withSource(&fakeSource{status: want}))
	if got := buildStatus(rt).Source; got != want {
		t.Errorf("status source = %+v, want %+v", got, want)
	}
	rt.Source = &fakeSource{}
	if got := buildStatus(rt).Source; got != nil {
		t.Errorf("status source of a source that knows nothing = %+v, want nil", got)
	}
}

// The VOD transition records the source's checkpoint warnings and bounds the
// checkpoint, which may be waiting on a key server.
func TestVODTransitionCheckpointsTheSource(t *testing.T) {
	m, rt, _ := claimedRuntime(t)
	src := &fakeSource{warnings: []string{"checkpoint HLS keys: unreachable"}}
	rt.Source = src

	if got := newVODTransition(m, rt).Run(context.Background()); got != vodCompleted {
		t.Fatalf("outcome = %v, want completed", got)
	}
	if w := rt.vod.warnings(); !slices.Contains(w, "checkpoint HLS keys: unreachable") {
		t.Errorf("VOD warnings = %v, want the source's checkpoint warning", w)
	}
	if src.checkpointCtx == nil {
		t.Fatal("the source was never checkpointed")
	}
	if deadline, ok := src.checkpointCtx.Deadline(); !ok || time.Until(deadline) > keyCheckpointTimeout {
		t.Errorf("checkpoint context deadline = %v (set %v), want within %v", deadline, ok, keyCheckpointTimeout)
	}
}

// checkpointWaitSource is a Source whose checkpoint waits for its context to
// end, as one stuck on an unreachable key server does.
type checkpointWaitSource struct {
	fakeSource
	entered chan struct{}
	// endedBy is how the wait ended: the context's error, or nil if it gave up.
	endedBy error
}

func (c *checkpointWaitSource) Checkpoint(ctx context.Context, _ index.Snapshot) []string {
	close(c.entered)
	select {
	case <-ctx.Done():
		c.endedBy = ctx.Err()
	case <-time.After(2 * time.Second):
	}
	return nil
}

// Stopping the channel ends a source checkpoint already under way: the
// checkpoint runs on the runtime's lifecycle context, so Stop does not wait out
// an unreachable key server.
func TestVODTransitionSourceCheckpointEndsWhenTheChannelStops(t *testing.T) {
	m, rt, _ := claimedRuntime(t)
	src := &checkpointWaitSource{entered: make(chan struct{})}
	rt.Source = src

	result := make(chan vodOutcome, 1)
	go func() { result <- newVODTransition(m, rt).Run(context.Background()) }()
	<-src.entered
	rt.cancel()

	select {
	case got := <-result:
		if got != vodCompleted {
			t.Errorf("outcome = %v, want completed: a cancelled checkpoint is only a warning", got)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the transition did not return")
	}
	if !errors.Is(src.endedBy, context.Canceled) {
		t.Errorf("checkpoint ended by %v, want the cancelled lifecycle context", src.endedBy)
	}
}

// The status lists periods in timeline order — a DASH source's in its MPD's
// order, not the index's map order — so an operator reads them as they play.
func TestStatusListsPeriodsInTimelineOrder(t *testing.T) {
	ci := index.NewChannelIndex(index.PublishImmediately, index.Retention{})
	for _, id := range []string{"b", "c", "a"} {
		ci.Period(id)
	}
	w := dashingest.NewWatcher(gocfg.Config{}, "c", nil, ci, nil)
	w.Description().Accept(nil, &imdp.ParsedMPD{Periods: []*imdp.ParsedPeriod{{ID: "c"}, {ID: "a"}, {ID: "b"}}}, nil, time.Now())
	rt := completeRuntime(t, "c", Config{}, withIndex(ci), withWatcher(w))

	for i := 0; i < 10; i++ { // map order varies run to run
		var got []string
		for _, p := range buildStatus(rt).Periods {
			got = append(got, p.PeriodID)
		}
		if !slices.Equal(got, []string{"c", "a", "b"}) {
			t.Fatalf("status periods = %v, want the MPD's order [c a b]", got)
		}
	}
}

// flippingSource reads a finished origin on its first Run and returns, as a
// DASH watcher does on a static MPD. Every later Run reads a live origin and
// stays in it.
type flippingSource struct {
	fakeSource
	runs      atomic.Int32
	firstDone chan struct{}
	secondRun chan struct{}
}

func (f *flippingSource) Run(ctx context.Context) error {
	switch f.runs.Add(1) {
	case 1:
		f.finished.Store(true)
		close(f.firstDone)
		return nil
	case 2:
		f.finished.Store(false)
		close(f.secondRun)
	}
	<-ctx.Done()
	return ctx.Err()
}

// A channel restored to live whose origin is still a finished asset waits and
// reads the origin again. What the source says about the origin during that
// wait is what the run that returned read: a segment of that asset stored
// meanwhile lifts the suppression, and must not promote the channel on it. If
// the origin is live when it is read again, the channel is still live.
func TestOriginLiveAgainAfterAFinishedReadStaysLive(t *testing.T) {
	src := &flippingSource{firstDone: make(chan struct{}), secondRun: make(chan struct{})}
	rt := completeRuntime(t, "c", Config{}, withSource(src), withProgress(progress.New()))
	rt.modes.begin(ModeLive, true, 0)
	ctx, cancel := context.WithCancel(context.Background())
	m := &Manager{}
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); m.superviseSource(ctx, rt) }()
	go func() { defer wg.Done(); m.awaitStaticOrigin(ctx, rt) }()
	defer func() { cancel(); wg.Wait() }()

	<-src.firstDone
	// The supervisor has found auto-VOD suppressed and is waiting to read the
	// origin again by the time this segment is stored.
	time.Sleep(100 * time.Millisecond)
	rt.Progress.AddStored(1, 1)

	select {
	case <-src.secondRun:
	case <-time.After(10 * time.Second):
		t.Fatal("the source was not run again")
	}
	if got := rt.Mode(); got != ModeLive {
		t.Errorf("mode = %s once the origin is live again, want %s", got, ModeLive)
	}
}

// An HLS source says its origin was live when the playlist it polls did not
// end on its first poll, and says it was not for a finished asset. A channel
// that is static ingesting asks, to list as the live manifest did.
func TestHLSSourceSaysWhetherItsOriginWasLive(t *testing.T) {
	live := http.NewServeMux()
	live.HandleFunc("/master.m3u8", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "#EXTM3U\n#EXT-X-VERSION:3\n"+
			"#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS=\"avc1.4d401e\"\n"+
			"media/v0.m3u8\n")
	})
	live.HandleFunc("/media/v0.m3u8", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n"+
			"#EXTINF:4.000,\nseg0.ts\n#EXTINF:4.000,\nseg1.ts\n")
	})
	live.HandleFunc("/media/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp2t")
		w.Write(tsSegmentBytes(0))
	})
	liveOrigin := httptest.NewServer(live)
	t.Cleanup(liveOrigin.Close)

	for _, tc := range []struct {
		name    string
		origin  string
		wasLive bool
	}{
		{"a playlist without EXT-X-ENDLIST", liveOrigin.URL, true},
		{"a finished asset", startEndedHLSOrigin(t, 3).URL, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m, store, _ := managerWithStore(t)
			cfg := Config{SourceURL: tc.origin + "/master.m3u8", SourceType: SourceHLS, Enabled: true}
			if err := store.Put("ch", cfg); err != nil {
				t.Fatal(err)
			}
			rt, err := m.startForTest(context.Background(), "ch", cfg)
			if err != nil {
				t.Fatal(err)
			}
			src, ok := rt.Source.(hlsSource)
			if !ok {
				t.Fatalf("the channel's source is a %T, want an hlsSource", rt.Source)
			}
			// Either answer is only known once the playlist has been polled,
			// and until then WasLive can say true of a finished asset too. A
			// stored segment says it has been.
			eventuallyUsage(t, "a stored segment", func() bool { return rt.Progress.Snapshot().SegmentsStored > 0 })
			if got := src.WasLive(); got != tc.wasLive {
				t.Errorf("WasLive = %v, want %v", got, tc.wasLive)
			}
			if got := src.FinishedAsset(); got == tc.wasLive {
				t.Errorf("FinishedAsset = %v, want the opposite of WasLive", got)
			}
		})
	}
}
