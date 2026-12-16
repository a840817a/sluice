package export

import (
	"context"
	"testing"

	"github.com/a840817a/sluice/internal/metrics/metricstest"
	"github.com/prometheus/client_golang/prometheus"
)

func endedCount(t *testing.T, state string) float64 {
	t.Helper()
	return metricstest.Gather(t, prometheus.DefaultGatherer)[metricstest.Key("sluice_exports_total", "state="+state)]
}

// Every way an Export ends is counted once, and the active counts follow the
// queue.
func TestRunnerCountsHowExportsEnd(t *testing.T) {
	completed, canceled, failed := endedCount(t, "completed"), endedCount(t, "canceled"), endedCount(t, "failed")

	dir, view := bigChannel(t, 20)
	r := directRunner(t, dir, view)
	g := newGate()
	t.Cleanup(g.open)
	r.WrapWriter = g.wrap
	first, _ := r.enqueue("c", "", sel("v", "a"), 1)
	second, _ := r.enqueue("c", "", sel("v", "a"), 1)
	<-g.started
	if q, run := r.ActiveCounts(); q != 1 || run != 1 {
		t.Errorf("ActiveCounts = %d queued, %d running, want 1 and 1", q, run)
	}
	if err := r.Cancel(first.ID); err != nil {
		t.Fatal(err)
	}
	g.open()
	waitDone(t, r, first.ID)
	waitDone(t, r, second.ID)
	if q, run := r.ActiveCounts(); q != 0 || run != 0 {
		t.Errorf("ActiveCounts after both ended = %d queued, %d running", q, run)
	}
	if got := endedCount(t, "canceled") - canceled; got != 1 {
		t.Errorf("canceled grew by %v, want 1", got)
	}
	if got := endedCount(t, "completed") - completed; got != 1 {
		t.Errorf("completed grew by %v, want 1", got)
	}

	failing := NewRunner(t.TempDir(), func(context.Context, Job, func(context.Context, View) error) error {
		return &FailError{Failure{Code: CodeInternal}}
	})
	t.Cleanup(failing.Close)
	j, err := failing.enqueue("c", "", sel("v"), 0)
	if err != nil {
		t.Fatal(err)
	}
	waitDone(t, failing, j.ID)
	if got := endedCount(t, "failed") - failed; got != 1 {
		t.Errorf("failed grew by %v, want 1", got)
	}
	if got := endedCount(t, "completed") - completed; got != 1 {
		t.Errorf("completed grew to %v after a failure, want 1", got)
	}
}
