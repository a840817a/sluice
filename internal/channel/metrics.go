package channel

import (
	"time"

	"github.com/a840817a/sluice/internal/metrics"
	"github.com/prometheus/client_golang/prometheus"
)

// MetricsGatherer returns the metrics read from the manager's channels at
// scrape time, for the metrics endpoint to serve next to the default
// registry's. Each is made from the same state the status API reports, so a
// scrape cannot disagree with the admin page, and a series exists only while
// what it describes does.
func (m *Manager) MetricsGatherer() prometheus.Gatherer { return m.metrics }

// channelCollector collects the per-channel metrics and the Export counts of
// a Manager when scraped. It holds the Manager's collect method as a function
// rather than the Manager, so that the Manager is not part of a type that is
// converted to an interface, which makes every exported method of it count as
// reachable to the deadcode tool.
type channelCollector struct {
	collect func(chan<- prometheus.Metric)
}

func (channelCollector) Describe(ch chan<- *prometheus.Desc) {
	for _, d := range []*prometheus.Desc{
		metrics.ChannelStateDesc, metrics.SourceErrorDesc, metrics.SourcePollsDesc,
		metrics.SourceLastSuccessDesc, metrics.LastSegmentDesc,
		metrics.SegmentsDroppedDesc, metrics.SegmentsStoredDesc, metrics.SegmentBytesStoredDesc,
		metrics.WithheldSegmentsDesc, metrics.WithheldDroppedDesc, metrics.ExportsActiveDesc,
	} {
		ch <- d
	}
}

// channelState is the sluice_channel_state value of a channel with
// configuration cfg and runtime rt, which is nil when it has none.
func channelState(cfg Config, rt *channelRuntime) string {
	switch {
	case rt != nil:
		return rt.Mode().String()
	case !cfg.Enabled:
		return "stopped"
	}
	return "not_running"
}

func (c channelCollector) Collect(out chan<- prometheus.Metric) { c.collect(out) }

func (m *Manager) collectMetrics(out chan<- prometheus.Metric) {
	// The same order as Channels: the stored configurations first, then the
	// runtimes, so a channel being started or deleted is seen in one state
	// or the other and never in neither.
	stored := m.store.List()
	m.mu.RLock()
	running := make(map[string]*channelRuntime, len(m.runtimes))
	for id, rt := range m.runtimes {
		running[id] = rt
	}
	m.mu.RUnlock()

	gauge := func(d *prometheus.Desc, v float64, labels ...string) {
		out <- prometheus.MustNewConstMetric(d, prometheus.GaugeValue, v, labels...)
	}
	counter := func(d *prometheus.Desc, v float64, labels ...string) {
		out <- prometheus.MustNewConstMetric(d, prometheus.CounterValue, v, labels...)
	}
	for id, cfg := range stored {
		rt := running[id]
		state := channelState(cfg, rt)
		for _, s := range metrics.ChannelStates {
			v := 0.0
			if s == state {
				v = 1
			}
			gauge(metrics.ChannelStateDesc, v, id, s)
		}
		if rt == nil {
			continue
		}
		snap := rt.Progress.Snapshot()
		srcErr := 0.0
		if snap.SourceError != nil {
			srcErr = 1
		}
		gauge(metrics.SourceErrorDesc, srcErr, id)
		counter(metrics.SourcePollsDesc, float64(snap.PollsOK), id, "ok")
		counter(metrics.SourcePollsDesc, float64(snap.PollsFailed), id, "error")
		if !snap.LastPollOK.IsZero() {
			gauge(metrics.SourceLastSuccessDesc, unixSeconds(snap.LastPollOK), id)
		}
		if !snap.LastSegmentAt.IsZero() {
			gauge(metrics.LastSegmentDesc, unixSeconds(snap.LastSegmentAt), id)
		}
		counter(metrics.SegmentsDroppedDesc, float64(rt.Broker.Dropped()), id)
		counter(metrics.SegmentsStoredDesc, float64(snap.SegmentsStored), id)
		counter(metrics.SegmentBytesStoredDesc, float64(snap.BytesStored), id)
		if rt.decrypt != nil {
			collectWithheld(out, id, rt.decrypt)
		}
	}
	queued, active := m.exports.ActiveCounts()
	gauge(metrics.ExportsActiveDesc, float64(queued), "queued")
	gauge(metrics.ExportsActiveDesc, float64(active), "running")
}

// withheldCounter is what a channel's withheld record reports; the collector
// reads it through this so a test can give it counts of its own.
type withheldCounter interface {
	WithheldCounts() (held int, capDropped uint64)
}

// collectWithheld emits the two withheld series of channel id.
func collectWithheld(out chan<- prometheus.Metric, id string, w withheldCounter) {
	held, dropped := w.WithheldCounts()
	out <- prometheus.MustNewConstMetric(metrics.WithheldSegmentsDesc, prometheus.GaugeValue, float64(held), id)
	out <- prometheus.MustNewConstMetric(metrics.WithheldDroppedDesc, prometheus.CounterValue, float64(dropped), id)
}

func unixSeconds(t time.Time) float64 { return float64(t.UnixNano()) / 1e9 }
