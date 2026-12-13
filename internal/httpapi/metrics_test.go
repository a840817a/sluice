package httpapi

import (
	"net/http"
	"strings"
	"testing"

	ch "github.com/a840817a/sluice/internal/channel"
	"github.com/a840817a/sluice/internal/metrics"
	"github.com/a840817a/sluice/internal/metrics/metricstest"
)

// scrape reads /metrics through the router, as a Prometheus server does.
func (f *fixture) scrape() map[string]float64 {
	f.t.Helper()
	code, body := f.get("/metrics")
	if code != http.StatusOK {
		f.t.Fatalf("GET /metrics = %d", code)
	}
	return metricstest.Parse(f.t, string(body))
}

func (f *fixture) channelAction(id, action string) {
	f.t.Helper()
	if w := f.admin(http.MethodPost, "/admin/api/channels/"+id+"/"+action, nil); w.Code != http.StatusOK {
		f.t.Fatalf("%s %s = %d %s", action, id, w.Code, w.Body)
	}
}

// addedChannelMetrics are the families this gateway added with a channel
// label; the series of a deleted channel are gone from every one of them.
var addedChannelMetrics = []string{
	"sluice_channel_state", "sluice_channel_source_error", "sluice_source_polls_total",
	"sluice_source_last_success_timestamp_seconds", "sluice_channel_last_segment_timestamp_seconds",
	"sluice_segments_dropped_total", "sluice_segments_stored_total", "sluice_segment_bytes_stored_total",
	"sluice_withheld_segments", "sluice_withheld_segments_dropped_total",
	"sluice_key_proxy_errors_total", "sluice_license_proxy_errors_total", "sluice_key_warm_errors_total",
}

// addedSeries lists the series of channel id among the added families.
func addedSeries(series map[string]float64, id string) []string {
	var out []string
	for _, k := range metricstest.Channel(series, id) {
		name, _, _ := strings.Cut(k, "{")
		for _, n := range addedChannelMetrics {
			if name == n {
				out = append(out, k)
			}
		}
	}
	return out
}

// runtimeFamilies are the families only a running channel has.
var runtimeFamilies = []string{
	"sluice_channel_source_error", "sluice_source_polls_total",
	"sluice_source_last_success_timestamp_seconds", "sluice_channel_last_segment_timestamp_seconds",
	"sluice_segments_dropped_total", "sluice_segments_stored_total", "sluice_segment_bytes_stored_total",
}

// stateOf is the state series at 1 of channel id, and how many are.
func stateOf(series map[string]float64, id string) (string, int) {
	state, n := "", 0
	for _, s := range metrics.ChannelStates {
		if series[metricstest.Key("sluice_channel_state", "channel="+id, "state="+s)] == 1 {
			state, n = s, n+1
		}
	}
	return state, n
}

// A channel's life as /metrics tells it: running, stopped, started again and
// deleted. The state series agree with the status API at every step, the
// runtime ones come and go with the runtime, and a deleted channel leaves no
// series behind in any added family.
func TestMetricsFollowAChannelsLifecycle(t *testing.T) {
	origin := startMovingHLSOrigin(t, 3, 0, false, nil)
	f := newFixture(t)
	const id, keep = "mlife", "mkeep"
	f.createChannel(id, ch.Config{SourceType: ch.SourceHLS, SourceURL: origin.srv.URL + "/master.m3u8", Enabled: true})

	// Running: live, polled, and every segment of the playlist stored.
	var st ch.ChannelStatus
	var series map[string]float64
	waitFor(t, "the channel to store its three segments and be polled", func() bool {
		st, series = f.status(id), f.scrape()
		return st.Progress != nil && st.Progress.SegmentsStored == 3 &&
			series[metricstest.Key("sluice_segments_stored_total", "channel="+id)] == 3 &&
			series[metricstest.Key("sluice_source_polls_total", "channel="+id, "result=ok")] >= 1
	})
	if state, n := stateOf(series, id); state != st.Mode || n != 1 || state != "live" {
		t.Errorf("state = %q (%d at 1), status API mode = %q, want live", state, n, st.Mode)
	}
	if got := series[metricstest.Key("sluice_segment_bytes_stored_total", "channel="+id)]; got != float64(st.Progress.BytesStored) || got == 0 {
		t.Errorf("bytes stored = %v, status API says %d", got, st.Progress.BytesStored)
	}
	if got := series[metricstest.Key("sluice_channel_source_error", "channel="+id)]; got != 0 {
		t.Errorf("source_error = %v on a healthy origin", got)
	}
	if got := series[metricstest.Key("sluice_channel_last_segment_timestamp_seconds", "channel="+id)]; got != float64(st.Progress.LastSegmentAt.UnixNano())/1e9 {
		t.Errorf("last segment timestamp = %v, status API says %v", got, st.Progress.LastSegmentAt)
	}
	if _, ok := series[metricstest.Key("sluice_source_last_success_timestamp_seconds", "channel="+id)]; !ok {
		t.Error("no last success timestamp after an ok poll")
	}

	// Stopped: the state stays, what belongs to the runtime goes.
	f.channelAction(id, "stop")
	series = f.scrape()
	if state, n := stateOf(series, id); state != "stopped" || n != 1 {
		t.Errorf("after stop: state = %q (%d at 1), want stopped", state, n)
	}
	for _, k := range addedSeries(series, id) {
		if name, _, _ := strings.Cut(k, "{"); name != "sluice_channel_state" {
			t.Errorf("a stopped channel still has %s", k)
		}
	}

	// Started again: a new runtime, new series, and no panic on the way.
	f.channelAction(id, "restart")
	waitFor(t, "the restarted channel to be polled", func() bool {
		series = f.scrape()
		state, _ := stateOf(series, id)
		return state == "live" && series[metricstest.Key("sluice_source_polls_total", "channel="+id, "result=ok")] >= 1
	})
	for _, name := range runtimeFamilies {
		found := false
		for _, k := range metricstest.Channel(series, id) {
			found = found || strings.HasPrefix(k, name+"{")
		}
		if !found && name != "sluice_source_last_success_timestamp_seconds" && name != "sluice_channel_last_segment_timestamp_seconds" {
			t.Errorf("a restarted channel has no %s", name)
		}
	}

	// Deleted: nothing left, including what was counted for it. Another
	// channel is running beside it and keeps every series it has.
	f.createChannel(keep, ch.Config{SourceType: ch.SourceHLS, SourceURL: origin.srv.URL + "/master.m3u8", Enabled: true})
	waitFor(t, "the other channel to store its segments", func() bool {
		return f.scrape()[metricstest.Key("sluice_segments_published_total", "channel="+keep, "media_type=video")] >= 1
	})
	for _, name := range []string{"sluice_segments_fetched_total", "sluice_segments_published_total"} {
		found := false
		for _, k := range metricstest.Channel(f.scrape(), id) {
			found = found || strings.HasPrefix(k, name+"{")
		}
		if !found {
			t.Errorf("channel %s has no %s before it is deleted", id, name)
		}
	}
	kept := metricstest.Channel(f.scrape(), keep)
	metrics.KeyProxyErrors.WithLabelValues(id).Inc()
	metrics.LicenseProxyErrors.WithLabelValues(id, "widevine").Inc()
	metrics.KeyWarmErrors.WithLabelValues(id).Inc()
	if left := addedSeries(f.scrape(), id); len(left) == 0 {
		t.Fatal("the series to be deleted do not exist")
	}
	if w := f.admin(http.MethodDelete, "/admin/api/channels/"+id, nil); w.Code != http.StatusNoContent && w.Code != http.StatusOK {
		t.Fatalf("delete = %d %s", w.Code, w.Body)
	}
	after := f.scrape()
	if left := metricstest.Channel(after, id); len(left) != 0 {
		t.Errorf("a deleted channel left series behind: %v", left)
	}
	for _, k := range kept {
		if _, ok := after[k]; !ok {
			t.Errorf("deleting channel %s removed the series %s of channel %s", id, k, keep)
		}
	}
}

// Another channel's series survive a delete.
func TestDeleteLeavesOtherChannelsSeries(t *testing.T) {
	f := newFixture(t)
	f.createChannel("keep", ch.Config{SourceURL: "http://127.0.0.1:1/x.mpd", Enabled: true})
	f.createChannel("drop", ch.Config{SourceURL: "http://127.0.0.1:1/x.mpd", Enabled: true})
	metrics.KeyProxyErrors.WithLabelValues("keep").Inc()
	if w := f.admin(http.MethodDelete, "/admin/api/channels/drop", nil); w.Code >= 300 {
		t.Fatalf("delete = %d", w.Code)
	}
	series := f.scrape()
	if got := series[metricstest.Key("sluice_key_proxy_errors_total", "channel=keep")]; got != 1 {
		t.Errorf("the other channel's key proxy errors = %v, want 1", got)
	}
	if state, _ := stateOf(series, "keep"); state == "" {
		t.Error("the other channel lost its state series")
	}
}
