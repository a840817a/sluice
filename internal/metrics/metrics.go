// Package metrics provides Prometheus metrics for the DASH gateway.
package metrics

import (
	"strings"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"
)

// recorder registers on the default registry and remembers the name of every
// family it was given, so a test can list what the gateway exports even for
// a vector that has no series yet.
type recorder struct{ names []string }

func (r *recorder) Register(c prometheus.Collector) error {
	r.note(c)
	return prometheus.DefaultRegisterer.Register(c)
}

func (r *recorder) MustRegister(cs ...prometheus.Collector) {
	for _, c := range cs {
		r.note(c)
	}
	prometheus.DefaultRegisterer.MustRegister(cs...)
}

func (r *recorder) Unregister(c prometheus.Collector) bool {
	return prometheus.DefaultRegisterer.Unregister(c)
}

func (r *recorder) note(c prometheus.Collector) {
	descs := make(chan *prometheus.Desc)
	go func() { c.Describe(descs); close(descs) }()
	for d := range descs {
		r.names = append(r.names, descName(d))
	}
}

var registered = &recorder{}

// auto creates the metrics of this package: on the default registry, with
// their names recorded.
var auto = promauto.With(registered)

var (
	// SegmentsFetched counts completed segment fetches, labelled by channel and
	// result status ("ok", "error", "write_error").
	SegmentsFetched = auto.NewCounterVec(prometheus.CounterOpts{
		Name: "sluice_segments_fetched_total",
		Help: "Total number of segment fetch attempts, by channel and status.",
	}, []string{"channel", "status"})

	// SegmentsPublished counts segments that passed the A/V barrier and were
	// published, labelled by channel and media type.
	SegmentsPublished = auto.NewCounterVec(prometheus.CounterOpts{
		Name: "sluice_segments_published_total",
		Help: "Total number of segments published through the A/V barrier.",
	}, []string{"channel", "media_type"})

	// BrokerDepth tracks the current task queue depth per channel.
	BrokerDepth = auto.NewGaugeVec(prometheus.GaugeOpts{
		Name: "sluice_broker_queue_depth",
		Help: "Current number of tasks in the broker queue.",
	}, []string{"channel"})

	// SegmentWriteDuration measures disk write latency for media segments.
	SegmentWriteDuration = auto.NewHistogram(prometheus.HistogramOpts{
		Name:    "sluice_segment_write_duration_seconds",
		Help:    "Latency of atomic segment writes to disk.",
		Buckets: prometheus.DefBuckets,
	})

	// ChannelDiskBytes is the size of a configured channel's directory, as
	// the last walk and the segments written and removed since measured it.
	// kind is "data" for everything but the Exports, "exports" for them.
	ChannelDiskBytes = auto.NewGaugeVec(prometheus.GaugeOpts{
		Name: "sluice_channel_disk_bytes",
		Help: "Bytes a channel's directory holds on disk, by kind (data or exports).",
	}, []string{"channel", "kind"})

	// DataDirFreeBytes is what an unprivileged writer can still allocate on
	// the filesystem that holds data_dir. It keeps its last value while the
	// space is unknown.
	DataDirFreeBytes = auto.NewGauge(prometheus.GaugeOpts{
		Name: "sluice_data_dir_free_bytes",
		Help: "Bytes still available on the filesystem that holds the data directory.",
	})

	// DataDirTotalBytes is the size of the filesystem that holds data_dir.
	DataDirTotalBytes = auto.NewGauge(prometheus.GaugeOpts{
		Name: "sluice_data_dir_total_bytes",
		Help: "Size in bytes of the filesystem that holds the data directory.",
	})

	// DataDirLowSpaceState is where the data directory's free space stands
	// against the low-space levels: 0 ok, 1 warn, 2 ingest held.
	DataDirLowSpaceState = auto.NewGauge(prometheus.GaugeOpts{
		Name: "sluice_data_dir_low_space_state",
		Help: "Free-space state of the data directory: 0 ok, 1 below the warn level, 2 below the stop level (ingest held).",
	})

	// DataDirLowSpaceThresholdBytes holds the two levels, 0 for one that is
	// turned off.
	DataDirLowSpaceThresholdBytes = auto.NewGaugeVec(prometheus.GaugeOpts{
		Name: "sluice_data_dir_low_space_threshold_bytes",
		Help: "Free bytes below which the data directory is in the warn or stop state; 0 when that level is off.",
	}, []string{"level"})
)

// descName is the fully qualified name a Desc was made with; Desc exposes it
// only through String, which reads Desc{fqName: "name", help: ...}.
func descName(d *prometheus.Desc) string {
	_, rest, ok := strings.Cut(d.String(), `fqName: "`)
	if !ok {
		return ""
	}
	name, _, _ := strings.Cut(rest, `"`)
	return name
}

// The metrics below are kept by the code that does the work and are only
// ever added to; the gauges that mirror a running channel's state are read at
// scrape time instead (the descriptors further down).
var (
	// KeyProxyErrors counts the AES-128 key requests the gateway could not
	// answer because the key server failed.
	KeyProxyErrors = auto.NewCounterVec(prometheus.CounterOpts{
		Name: "sluice_key_proxy_errors_total",
		Help: "Key requests that failed because the key server could not be reached or refused.",
	}, []string{"channel"})

	// LicenseProxyErrors counts the license requests the gateway could not
	// forward. drm is "playready" or "widevine".
	LicenseProxyErrors = auto.NewCounterVec(prometheus.CounterOpts{
		Name: "sluice_license_proxy_errors_total",
		Help: "License requests that could not be forwarded to the license server, by DRM system.",
	}, []string{"channel", "drm"})

	// KeyWarmErrors counts the failures to fetch an HLS content key into the
	// cache while ingesting.
	KeyWarmErrors = auto.NewCounterVec(prometheus.CounterOpts{
		Name: "sluice_key_warm_errors_total",
		Help: "Failures to fetch an HLS content key into the key cache during ingest.",
	}, []string{"channel"})

	// ExportsTotal counts the Exports that ended, by how.
	ExportsTotal = auto.NewCounterVec(prometheus.CounterOpts{
		Name: "sluice_exports_total",
		Help: "Exports that ended, by state (completed, failed or canceled).",
	}, []string{"state"})

	// HTTPRequests counts the requests the router served. route is the
	// matched route pattern, never the request's path.
	HTTPRequests = auto.NewCounterVec(prometheus.CounterOpts{
		Name: "sluice_http_requests_total",
		Help: "HTTP requests served, by route pattern, method and status code.",
	}, []string{"route", "method", "code"})

	// HTTPRequestDuration is how long the router took to serve a request.
	HTTPRequestDuration = auto.NewHistogramVec(prometheus.HistogramOpts{
		Name:    "sluice_http_request_duration_seconds",
		Help:    "Time to serve an HTTP request, by route pattern and method.",
		Buckets: []float64{.005, .01, .025, .05, .1, .25, .5, 1, 2.5, 5, 10, 30, 60},
	}, []string{"route", "method"})
)

// Export states that ExportsTotal is labelled with.
var exportStates = []string{"completed", "failed", "canceled"}

func init() {
	// A counter that has never counted is a series at 0, so an alert on its
	// increase sees the first failure.
	for _, s := range exportStates {
		ExportsTotal.WithLabelValues(s)
	}
}

// ForgetChannel removes the series of a deleted channel from the metrics this
// package keeps for it, once nothing of the channel's runtime can count any
// more. The per-channel series read at scrape time need no removal: they are
// made from the channels that exist, and the queue depth and disk gauges are
// removed where they are set.
func ForgetChannel(id string) {
	labels := prometheus.Labels{"channel": id}
	SegmentsFetched.DeletePartialMatch(labels)
	SegmentsPublished.DeletePartialMatch(labels)
	KeyProxyErrors.DeletePartialMatch(labels)
	LicenseProxyErrors.DeletePartialMatch(labels)
	KeyWarmErrors.DeletePartialMatch(labels)
}

// ChannelStates are the values of the state label of sluice_channel_state.
var ChannelStates = []string{
	"live", "static_ingesting", "transitioning", "vod", "vod_failed",
	"stopped", "not_running",
}

// ExportActiveStates are the values of the state label of
// sluice_exports_active.
var ExportActiveStates = []string{"queued", "running"}

// The descriptors of the metrics the channel manager collects when scraped,
// from the state it already holds.
var (
	ChannelStateDesc = desc("sluice_channel_state",
		"1 for the state a configured channel is in (a mode, stopped or not_running), 0 for the others.",
		"channel", "state")
	SourceErrorDesc = desc("sluice_channel_source_error",
		"1 while the origin's manifest or playlist is failing, for a running channel.",
		"channel")
	SourcePollsDesc = desc("sluice_source_polls_total",
		"Polls of the origin's manifest or playlist since the channel's runtime started, by result (ok or error).",
		"channel", "result")
	SourceLastSuccessDesc = desc("sluice_source_last_success_timestamp_seconds",
		"Unix time of the last successful poll of the origin since the channel's runtime started.",
		"channel")
	LastSegmentDesc = desc("sluice_channel_last_segment_timestamp_seconds",
		"Unix time the channel last stored a segment, once it has stored one.",
		"channel")
	SegmentsDroppedDesc = desc("sluice_segments_dropped_total",
		"Segments the download queue abandoned since the channel's runtime started.",
		"channel")
	SegmentsStoredDesc = desc("sluice_segments_stored_total",
		"Segments stored since the channel's runtime started.",
		"channel")
	SegmentBytesStoredDesc = desc("sluice_segment_bytes_stored_total",
		"Bytes of segments stored since the channel's runtime started.",
		"channel")
	WithheldSegmentsDesc = desc("sluice_withheld_segments",
		"Segments the channel's withheld record holds for want of a content key.",
		"channel")
	WithheldDroppedDesc = desc("sluice_withheld_segments_dropped_total",
		"Withheld segments the record dropped for being over its safety cap since the channel's runtime started.",
		"channel")
	ExportsActiveDesc = desc("sluice_exports_active",
		"Exports now in each active state (queued or running).",
		"state")
)

func desc(name, help string, labels ...string) *prometheus.Desc {
	d := prometheus.NewDesc(name, help, labels, nil)
	registered.names = append(registered.names, name)
	return d
}
