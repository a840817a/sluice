// Package metricstest reads metric values back from a registry, for tests.
package metricstest

import (
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"
)

// Key is how a series is named in Gather's result: its family name and its
// labels, sorted, as name{l1=v1,l2=v2}.
func Key(name string, labels ...string) string {
	slices.Sort(labels)
	return name + "{" + strings.Join(labels, ",") + "}"
}

// Gather returns the value of every counter and gauge series g has, by Key,
// and the number of samples of every histogram series under the Key of its
// family name with _count appended.
func Gather(t testing.TB, g prometheus.Gatherer) map[string]float64 {
	t.Helper()
	families, err := g.Gather()
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]float64{}
	for _, fam := range families {
		for _, metric := range fam.GetMetric() {
			var labels []string
			for _, l := range metric.GetLabel() {
				labels = append(labels, l.GetName()+"="+l.GetValue())
			}
			sort.Strings(labels)
			name := fam.GetName()
			switch {
			case metric.Gauge != nil:
				out[Key(name, labels...)] = metric.GetGauge().GetValue()
			case metric.Counter != nil:
				out[Key(name, labels...)] = metric.GetCounter().GetValue()
			case metric.Histogram != nil:
				out[Key(name+"_count", labels...)] = float64(metric.GetHistogram().GetSampleCount())
			}
		}
	}
	return out
}

// Channel returns the keys of the series in series that carry channel id,
// sorted.
func Channel(series map[string]float64, id string) []string {
	var out []string
	for k := range series {
		if strings.Contains(k, "channel="+id+",") || strings.Contains(k, "channel="+id+"}") {
			out = append(out, k)
		}
	}
	slices.Sort(out)
	return out
}

var (
	sampleLine = regexp.MustCompile(`^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})? (\S+)(?: \d+)?$`)
	labelPair  = regexp.MustCompile(`([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"`)
)

// Parse reads a text exposition, as /metrics serves it, into the values of
// its series by Key. A histogram's buckets, sum and count are series of their
// own, named with the suffixes of the exposition.
func Parse(t testing.TB, body string) map[string]float64 {
	t.Helper()
	out := map[string]float64{}
	for _, line := range strings.Split(body, "\n") {
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		m := sampleLine.FindStringSubmatch(line)
		if m == nil {
			t.Fatalf("not a sample line: %q", line)
		}
		var labels []string
		for _, p := range labelPair.FindAllStringSubmatch(m[2], -1) {
			labels = append(labels, p[1]+"="+p[2])
		}
		v, err := strconv.ParseFloat(m[3], 64)
		if err != nil {
			t.Fatalf("sample %q: %v", line, err)
		}
		out[Key(m[1], labels...)] = v
	}
	return out
}

// Label returns the value of label in a Key, and false when it has none.
func Label(key, label string) (string, bool) {
	_, rest, _ := strings.Cut(key, "{")
	for _, p := range strings.Split(strings.TrimSuffix(rest, "}"), ",") {
		if v, ok := strings.CutPrefix(p, label+"="); ok {
			return v, true
		}
	}
	return "", false
}
