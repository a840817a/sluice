package metrics

import (
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"
	"go.yaml.in/yaml/v4"
)

func read(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// registeredNames are the families the gateway exports, whether or not they
// have a series yet.
func registeredNames() []string {
	var out []string
	for _, n := range registered.names {
		if strings.HasPrefix(n, "sluice_") && !slices.Contains(out, n) {
			out = append(out, n)
		}
	}
	slices.Sort(out)
	return out
}

var tableRow = regexp.MustCompile("(?m)^\\| `(sluice_[a-z_]+)` \\|")

// The table in docs/guide/monitoring.md lists exactly the metrics the gateway exports.
func TestDocumentedTableListsEveryMetric(t *testing.T) {
	var documented []string
	for _, m := range tableRow.FindAllStringSubmatch(read(t, "../../docs/guide/monitoring.md"), -1) {
		documented = append(documented, m[1])
	}
	slices.Sort(documented)
	if dup := slices.Compact(slices.Clone(documented)); len(dup) != len(documented) {
		t.Errorf("the documented table lists a metric twice: %v", documented)
	}
	exported := registeredNames()
	for _, n := range exported {
		if !slices.Contains(documented, n) {
			t.Errorf("%s is exported and not in the documented table", n)
		}
	}
	for _, n := range documented {
		if !slices.Contains(exported, n) {
			t.Errorf("%s is in the documented table and not exported", n)
		}
	}
	if len(exported) < 20 {
		t.Errorf("only %d metrics are registered: %v", len(exported), exported)
	}
}

// Nothing keeps the old prefix, on the default registry or among the names
// the package made.
func TestNoMetricKeepsTheOldPrefix(t *testing.T) {
	for _, n := range registered.names {
		if strings.HasPrefix(n, "mpd_") || !strings.HasPrefix(n, "sluice_") {
			t.Errorf("metric %q does not start with sluice_", n)
		}
	}
	families, err := prometheus.DefaultGatherer.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range families {
		if strings.HasPrefix(f.GetName(), "mpd_") {
			t.Errorf("the default registry has %s", f.GetName())
		}
		if strings.HasPrefix(f.GetName(), "sluice_") && !slices.Contains(registeredNames(), f.GetName()) {
			t.Errorf("the default registry has %s, which the package did not record", f.GetName())
		}
	}
}

type alertFile struct {
	Groups []struct {
		Name  string `yaml:"name"`
		Rules []struct {
			Alert string `yaml:"alert"`
			Expr  string `yaml:"expr"`
			For   string `yaml:"for"`
		} `yaml:"rules"`
	} `yaml:"groups"`
}

var metricName = regexp.MustCompile(`\bsluice_[a-z_]+`)

// The example alert rules parse, and every metric they use exists.
func TestAlertRulesUseRegisteredMetrics(t *testing.T) {
	var f alertFile
	if err := yaml.Unmarshal([]byte(read(t, "../../deploy/prometheus-alerts.example.yml")), &f); err != nil {
		t.Fatal(err)
	}
	if len(f.Groups) == 0 {
		t.Fatal("no groups")
	}
	known := registeredNames()
	alerts := map[string]bool{}
	for _, g := range f.Groups {
		if g.Name == "" || len(g.Rules) == 0 {
			t.Errorf("group %q has no name or no rules", g.Name)
		}
		for _, r := range g.Rules {
			if r.Alert == "" || strings.TrimSpace(r.Expr) == "" {
				t.Errorf("group %s has a rule without an alert name or an expr: %+v", g.Name, r)
				continue
			}
			if alerts[r.Alert] {
				t.Errorf("alert %s is defined twice", r.Alert)
			}
			alerts[r.Alert] = true
			names := metricName.FindAllString(r.Expr, -1)
			if len(names) == 0 {
				t.Errorf("%s: expr uses no sluice_ metric", r.Alert)
			}
			for _, n := range names {
				base := strings.TrimSuffix(strings.TrimSuffix(strings.TrimSuffix(n, "_bucket"), "_sum"), "_count")
				if !slices.Contains(known, n) && !slices.Contains(known, base) {
					t.Errorf("%s: expr uses %s, which is not a registered metric", r.Alert, n)
				}
			}
		}
	}
	for _, want := range []string{
		"SluiceChannelVODFailed", "SluiceChannelSourceError", "SluiceLiveChannelStalled",
		"SluiceChannelNotRunning", "SluiceDiskLow", "SluiceIngestHeld", "SluiceSegmentsDropped",
		"SluiceWithheldSegmentsDropped", "SluiceExportFailed", "SluiceKeyProxyErrors", "SluiceLicenseProxyErrors",
	} {
		if !alerts[want] {
			t.Errorf("no alert %s", want)
		}
	}
}

func TestDescName(t *testing.T) {
	d := prometheus.NewDesc("sluice_x_total", "help, with \"quotes\"", []string{"a"}, nil)
	if got := descName(d); got != "sluice_x_total" {
		t.Errorf("descName = %q", got)
	}
}
