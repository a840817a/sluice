package metrics

import (
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"
)

// variableLabels reads a family's label names, which a Desc only tells in its
// String form.
func variableLabels(c prometheus.Collector) (name string, labels []string) {
	descs := make(chan *prometheus.Desc, 1)
	c.Describe(descs)
	d := <-descs
	_, rest, _ := strings.Cut(d.String(), "variableLabels: {")
	list, _, _ := strings.Cut(rest, "}")
	return descName(d), strings.Split(list, ",")
}

// channelsOf are the values of the channel label a family has series for.
func channelsOf(t *testing.T, name string) map[string]bool {
	t.Helper()
	families, err := prometheus.DefaultGatherer.Gather()
	if err != nil {
		t.Fatal(err)
	}
	channels := map[string]bool{}
	for _, f := range families {
		if f.GetName() != name {
			continue
		}
		for _, m := range f.GetMetric() {
			for _, l := range m.GetLabel() {
				if l.GetName() == "channel" {
					channels[l.GetValue()] = true
				}
			}
		}
	}
	return channels
}

// A deleted channel leaves every family that has a channel label, whichever
// they are, and the other channels stay.
func TestForgetChannelReachesEveryFamilyWithAChannelLabel(t *testing.T) {
	const gone, kept = "forget-gone", "forget-kept"
	var families []string
	for _, v := range registered.vecs {
		name, labels := variableLabels(v.(prometheus.Collector))
		series := map[string]prometheus.Labels{gone: {}, kept: {}}
		hasChannel := false
		for id, values := range series {
			for _, l := range labels {
				values[l] = "x"
				if l == "channel" {
					values[l], hasChannel = id, true
				}
			}
		}
		if !hasChannel {
			continue
		}
		families = append(families, name)
		for _, values := range series {
			switch vec := v.(type) {
			case *prometheus.CounterVec:
				vec.With(values).Inc()
			case *prometheus.GaugeVec:
				vec.With(values).Set(1)
			case *prometheus.HistogramVec:
				vec.With(values).Observe(1)
			default:
				t.Fatalf("%s: this test cannot make a series of a %T", name, v)
			}
		}
		if got := channelsOf(t, name); !got[gone] || !got[kept] {
			t.Fatalf("%s: the series to forget were not made: %v", name, got)
		}
	}
	t.Cleanup(func() { ForgetChannel(kept) })
	if len(families) < 7 {
		t.Errorf("only %d families have a channel label: %v", len(families), families)
	}

	ForgetChannel(gone)
	for _, name := range families {
		if got := channelsOf(t, name); got[gone] || !got[kept] {
			t.Errorf("%s after ForgetChannel has the channels %v, want only %s of the two", name, got, kept)
		}
	}
}
