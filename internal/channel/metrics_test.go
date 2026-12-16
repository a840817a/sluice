package channel

import (
	"fmt"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/a840817a/sluice/internal/dashdecrypt"
	"github.com/a840817a/sluice/internal/export"
	"github.com/a840817a/sluice/internal/metrics"
	"github.com/a840817a/sluice/internal/metrics/metricstest"
	"github.com/a840817a/sluice/internal/progress"
	"github.com/a840817a/sluice/internal/queue"
	"github.com/prometheus/client_golang/prometheus"
)

// scrape gathers what m reads from its channels.
func scrape(t *testing.T, m *Manager) map[string]float64 {
	t.Helper()
	return metricstest.Gather(t, m.MetricsGatherer())
}

// register makes rt the runtime of id for m, as start does.
func register(t *testing.T, m *Manager, id string, cfg Config, rt *channelRuntime) {
	t.Helper()
	if err := m.store.Put(id, cfg); err != nil {
		t.Fatal(err)
	}
	if rt != nil {
		m.mu.Lock()
		m.runtimes[id] = rt
		m.mu.Unlock()
	}
}

var key = metricstest.Key

// Every configured channel has one state series at 1 and the rest at 0, and
// the one at 1 is what the status API says the channel is.
func TestChannelStateAgreesWithTheStatusAPI(t *testing.T) {
	m := newTestManager(t, configForTest(t))
	cases := []struct {
		id      string
		enabled bool
		mode    *ChannelMode // nil: no runtime
		want    string
	}{
		{"live", true, ptr(ModeLive), "live"},
		{"static", true, ptr(ModeStaticIngesting), "static_ingesting"},
		{"trans", true, ptr(ModeTransitioning), "transitioning"},
		{"vod", true, ptr(ModeVOD), "vod"},
		{"failed", true, ptr(ModeVODFailed), "vod_failed"},
		{"stopped", false, nil, "stopped"},
		{"down", true, nil, "not_running"},
	}
	for _, c := range cases {
		cfg := Config{SourceURL: "http://127.0.0.1:1/x.mpd", Enabled: c.enabled}
		var rt *channelRuntime
		if c.mode != nil {
			rt = completeRuntime(t, c.id, cfg)
			rt.modes.begin(*c.mode, false, 0)
		}
		register(t, m, c.id, cfg, rt)
	}

	series := scrape(t, m)
	for _, c := range cases {
		info, _ := m.Channel(c.id)
		if st := info.Status; st.Running != (c.mode != nil) || st.Stopped != !c.enabled || (st.Mode != "") != st.Running ||
			(st.Running && st.Mode != c.want) {
			t.Fatalf("%s: the status API says running=%v stopped=%v mode=%q, the case says %q",
				c.id, st.Running, st.Stopped, st.Mode, c.want)
		}
		ones := 0
		for _, s := range States() {
			v, ok := series[key("sluice_channel_state", "channel="+c.id, "state="+s)]
			if !ok {
				t.Errorf("%s: no series for state %s", c.id, s)
			}
			if v == 1 {
				ones++
				if s != c.want {
					t.Errorf("%s: state %s is 1, want %s", c.id, s, c.want)
				}
			} else if v != 0 {
				t.Errorf("%s: state %s = %v", c.id, s, v)
			}
		}
		if ones != 1 {
			t.Errorf("%s: %d states are 1, want exactly one", c.id, ones)
		}
	}
}

func ptr[T any](v T) *T { return &v }

// A channel that is not running has its state and nothing a runtime
// reports; one that is running has the rest.
func TestChannelsWithoutARuntimeHaveOnlyAState(t *testing.T) {
	m := newTestManager(t, configForTest(t))
	register(t, m, "off", Config{SourceURL: "http://127.0.0.1:1/x.mpd"}, nil)
	for _, s := range scrapeKeys(t, m, "off") {
		if !strings.HasPrefix(s, "sluice_channel_state{") {
			t.Errorf("a channel that is not running has series %s", s)
		}
	}
	rt := completeRuntime(t, "on", Config{SourceURL: "http://127.0.0.1:1/x.mpd", Enabled: true})
	register(t, m, "on", Config{SourceURL: "http://127.0.0.1:1/x.mpd", Enabled: true}, rt)
	got := strings.Join(scrapeKeys(t, m, "on"), "\n")
	for _, name := range []string{
		"sluice_channel_source_error", "sluice_source_polls_total", "sluice_segments_dropped_total",
		"sluice_segments_stored_total", "sluice_segment_bytes_stored_total",
	} {
		if !strings.Contains(got, name+"{") {
			t.Errorf("a running channel has no %s", name)
		}
	}
	// Nothing yet to say about these, so no series rather than a false 0.
	for _, name := range []string{
		"sluice_source_last_success_timestamp_seconds", "sluice_channel_last_segment_timestamp_seconds",
		"sluice_withheld_segments",
	} {
		if strings.Contains(got, name+"{") {
			t.Errorf("a channel with nothing to report has %s", name)
		}
	}
}

func scrapeKeys(t *testing.T, m *Manager, id string) []string {
	t.Helper()
	return metricstest.Channel(scrape(t, m), id)
}

// The runtime series are the numbers the status API reports for the channel.
func TestRuntimeSeriesEqualTheProgressStatus(t *testing.T) {
	m := newTestManager(t, configForTest(t))
	cfg := Config{SourceURL: "http://127.0.0.1:1/x.mpd", Enabled: true}
	prog := progress.New()
	prog.AddStored(7, 7000)
	prog.RecordPoll(true)
	prog.RecordPoll(true)
	prog.RecordPoll(false)
	prog.SetSourceError("manifest", "boom")
	broker := queue.NewBroker(1)
	for i := range 3 {
		broker.Push(&queue.SegmentTask{ChannelID: "ch", RepID: "v", SegNo: uint64(i), URL: fmt.Sprint(i)})
	}
	if broker.Dropped() == 0 {
		t.Fatal("the broker dropped nothing")
	}
	rt := completeRuntime(t, "ch", cfg, withProgress(prog), withBroker(broker))
	register(t, m, "ch", cfg, rt)

	p := buildStatus(rt).Progress
	series := scrape(t, m)
	want := map[string]float64{
		key("sluice_segments_stored_total", "channel=ch"):                  float64(p.SegmentsStored),
		key("sluice_segment_bytes_stored_total", "channel=ch"):             float64(p.BytesStored),
		key("sluice_segments_dropped_total", "channel=ch"):                 float64(p.SegmentsDropped),
		key("sluice_channel_source_error", "channel=ch"):                   1,
		key("sluice_source_polls_total", "channel=ch", "result=ok"):        2,
		key("sluice_source_polls_total", "channel=ch", "result=error"):     1,
		key("sluice_channel_last_segment_timestamp_seconds", "channel=ch"): float64(p.LastSegmentAt.UnixNano()) / 1e9,
	}
	if want[key("sluice_segments_stored_total", "channel=ch")] != 7 || want[key("sluice_segments_dropped_total", "channel=ch")] == 0 {
		t.Fatalf("the status API says %+v", p)
	}
	for k, v := range want {
		if got, ok := series[k]; !ok || got != v {
			t.Errorf("%s = %v (present %v), want %v", k, got, ok, v)
		}
	}
	if last := series[key("sluice_source_last_success_timestamp_seconds", "channel=ch")]; time.Since(time.Unix(int64(last), 0)) > time.Minute || last == 0 {
		t.Errorf("last success = %v, want about now", last)
	}

	// The error clears with the next successful poll.
	prog.ClearSourceError()
	if got := scrape(t, m)[key("sluice_channel_source_error", "channel=ch")]; got != 0 {
		t.Errorf("source_error = %v after the error cleared", got)
	}
}

func TestExportsActiveHasBothStates(t *testing.T) {
	m := newTestManager(t, configForTest(t))
	series := scrape(t, m)
	for _, s := range metrics.ExportActiveStates {
		if v, ok := series[key("sluice_exports_active", "state="+s)]; !ok || v != 0 {
			t.Errorf("exports_active %s = %v (present %v), want 0", s, v, ok)
		}
	}
}

// A channel with a withheld record reports it; one without has no such
// series.
func TestWithheldSeriesExistForChannelsWithARecord(t *testing.T) {
	m := newTestManager(t, configForTest(t))
	cfg := Config{SourceURL: "http://127.0.0.1:1/x.mpd", Enabled: true}
	reg, err := dashdecrypt.Open(t.TempDir(), "dec", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	withRecord := completeRuntime(t, "dec", cfg)
	withRecord.decrypt = reg
	register(t, m, "dec", cfg, withRecord)
	register(t, m, "plain", cfg, completeRuntime(t, "plain", cfg))

	series := scrape(t, m)
	for _, k := range []string{
		key("sluice_withheld_segments", "channel=dec"),
		key("sluice_withheld_segments_dropped_total", "channel=dec"),
	} {
		if v, ok := series[k]; !ok || v != 0 {
			t.Errorf("%s = %v (present %v), want 0", k, v, ok)
		}
	}
	for _, k := range metricstest.Channel(series, "plain") {
		if strings.HasPrefix(k, "sluice_withheld") {
			t.Errorf("a channel without a record has %s", k)
		}
	}
}

// The Exports a manager has queued and running are reported under their own
// states, and fall to zero as they end.
func TestExportsActiveReportsQueuedAndRunning(t *testing.T) {
	m, _, _ := bigVOD(t, 20)
	g := newGate()
	m.exports.WrapWriter = g.wrap
	t.Cleanup(g.open)
	first, err := m.StartExport("c", fullSel)
	if err != nil {
		t.Fatal(err)
	}
	second, err := m.StartExport("c", fullSel)
	if err != nil {
		t.Fatal(err)
	}
	third, err := m.StartExport("c", fullSel)
	if err != nil {
		t.Fatal(err)
	}
	<-g.started
	series := scrape(t, m)
	for state, want := range map[string]float64{"queued": 2, "running": 1} {
		if got := series[key("sluice_exports_active", "state="+state)]; got != want {
			t.Errorf("exports_active %s = %v, want %v", state, got, want)
		}
	}
	g.open()
	waitJob(t, m, first.ID, export.StateCompleted)
	waitJob(t, m, second.ID, export.StateCompleted)
	waitJob(t, m, third.ID, export.StateCompleted)
	series = scrape(t, m)
	for _, state := range metrics.ExportActiveStates {
		if got := series[key("sluice_exports_active", "state="+state)]; got != 0 {
			t.Errorf("exports_active %s = %v after both ended, want 0", state, got)
		}
	}
}

type fakeWithheld struct {
	held    int
	dropped uint64
}

func (f fakeWithheld) WithheldCounts() (int, uint64) { return f.held, f.dropped }

// The gauge is the number of segments the record holds and the counter the
// number it dropped over its cap, whichever way round the two differ.
func TestWithheldSeriesCarryHeldAndCapDroppedCounts(t *testing.T) {
	out := make(chan prometheus.Metric, 2)
	collectWithheld(out, "dec", fakeWithheld{held: 4, dropped: 7})
	close(out)
	reg := prometheus.NewPedanticRegistry()
	if err := reg.Register(replay{metrics.WithheldSegmentsDesc, metrics.WithheldDroppedDesc, out}); err != nil {
		t.Fatal(err)
	}
	series := metricstest.Gather(t, reg)
	if got := series[key("sluice_withheld_segments", "channel=dec")]; got != 4 {
		t.Errorf("sluice_withheld_segments = %v, want the 4 held", got)
	}
	if got := series[key("sluice_withheld_segments_dropped_total", "channel=dec")]; got != 7 {
		t.Errorf("sluice_withheld_segments_dropped_total = %v, want the 7 dropped", got)
	}
}

// replay is a collector of metrics already made.
type replay struct {
	a, b *prometheus.Desc
	ch   chan prometheus.Metric
}

func (r replay) Describe(out chan<- *prometheus.Desc) { out <- r.a; out <- r.b }
func (r replay) Collect(out chan<- prometheus.Metric) {
	for m := range r.ch {
		out <- m
	}
}

// Every ChannelMode is one of States: a mode added without its state in the
// list would have a series for every state at 0.
func TestStatesListEveryMode(t *testing.T) {
	states := States()
	seen := map[string]bool{}
	for _, s := range states {
		if seen[s] {
			t.Errorf("state %q is listed twice", s)
		}
		seen[s] = true
	}
	for _, s := range []string{stateStopped, stateNotRunning} {
		if !seen[s] {
			t.Errorf("state %q is not listed", s)
		}
	}
	// A mode with no String case reads "live", the first mode's name.
	for n := ChannelMode(0); n < 16; n++ {
		if s := n.String(); (n == ModeLive || s != "live") && !seen[s] {
			t.Errorf("mode %d (%s) is not in States %v", n, s, states)
		}
	}
}

// A reader never sees a stop half done. StopChannel writes Enabled false and
// removes the runtime under the manager's write lock; a status or a scrape
// that read the store first and the runtimes later could see the old Enabled
// and the new, empty runtimes: not running and not stopped either, which is a
// failed start, and the state series not_running. The loop runs the two
// steps of a stop and of a start as StopChannel and start do, and readers of
// the one channel, of all of them and of the metrics check every answer.
func TestAStopIsNeverSeenHalfDone(t *testing.T) {
	m := newTestManager(t, configForTest(t))
	cfg := Config{SourceURL: "http://127.0.0.1:1/x.mpd", Enabled: true}
	rt := completeRuntime(t, "c", cfg)
	register(t, m, "c", cfg, rt)

	var done atomic.Bool
	var reads, bad, scrapes, badScrapes atomic.Int64
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for !done.Load() {
			scrapes.Add(1)
			if scrape(t, m)[key("sluice_channel_state", "channel=c", "state="+stateNotRunning)] != 0 {
				badScrapes.Add(1)
			}
		}
	}()
	for i := range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for !done.Load() {
				reads.Add(1)
				var running, stopped bool
				if i%2 == 0 {
					info, _ := m.Channel("c")
					running, stopped = info.Status.Running, info.Status.Stopped
				} else {
					info := m.Channels()["c"]
					running, stopped = info.Status.Running, info.Status.Stopped
				}
				if !running && !stopped {
					bad.Add(1)
				}
			}
		}()
	}
	set := func(enabled bool) {
		m.mu.Lock()
		defer m.mu.Unlock()
		if _, err := m.store.Update("c", func(c *Config) { c.Enabled = enabled }); err != nil {
			t.Error(err)
		}
		if enabled {
			m.runtimes["c"] = rt
		} else {
			delete(m.runtimes, "c")
		}
	}
	for end := time.Now().Add(1500 * time.Millisecond); time.Now().Before(end); {
		set(false)
		runtime.Gosched()
		set(true)
		runtime.Gosched()
	}
	done.Store(true)
	wg.Wait()
	if bad.Load() > 0 {
		t.Errorf("%d of %d status reads saw a channel neither running nor stopped", bad.Load(), reads.Load())
	}
	if badScrapes.Load() > 0 {
		t.Errorf("%d of %d scrapes saw the channel %s", badScrapes.Load(), scrapes.Load(), stateNotRunning)
	}
	t.Logf("%d reads, %d scrapes", reads.Load(), scrapes.Load())
}
