package fetch

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/a840817a/sluice/internal/queue"
)

// trackOrigin serves the tasks of several tracks, one path per track, and
// records what was asked for.
type trackOrigin struct {
	srv *httptest.Server

	mu         sync.Mutex
	handle     map[string]http.HandlerFunc // by track; a track with none is answered at once
	requests   map[string]int
	inProgress map[string]int // requests whose handler has not returned
}

func newTrackOrigin(t *testing.T) *trackOrigin {
	t.Helper()
	o := &trackOrigin{handle: map[string]http.HandlerFunc{}, requests: map[string]int{}, inProgress: map[string]int{}}
	o.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		track := strings.TrimPrefix(r.URL.Path, "/")
		o.mu.Lock()
		o.requests[track]++
		o.inProgress[track]++
		h := o.handle[track]
		o.mu.Unlock()
		defer func() {
			o.mu.Lock()
			o.inProgress[track]--
			o.mu.Unlock()
		}()
		if h == nil {
			_, _ = w.Write([]byte("media"))
			return
		}
		h(w, r)
	}))
	t.Cleanup(o.srv.Close)
	return o
}

func (o *trackOrigin) count(m map[string]int, track string) int {
	o.mu.Lock()
	defer o.mu.Unlock()
	return m[track]
}

func (o *trackOrigin) task(track string, segNo uint64, priority int) *queue.SegmentTask {
	return &queue.SegmentTask{RepID: track, SegNo: segNo, Priority: priority, URL: o.srv.URL + "/" + track, Format: queue.FormatTS}
}

// noAnswer leaves a request open until its client gives it up.
func noAnswer(_ http.ResponseWriter, r *http.Request) { <-r.Context().Done() }

// gauge is a transport that records the most requests of one group that were
// waiting in RoundTrip at once. For a request that is not answered that is
// until the client gives it up.
type gauge struct {
	group func(path string) string

	mu   sync.Mutex
	now  map[string]int
	peak map[string]int
}

func newGauge(group func(string) string) *gauge {
	return &gauge{group: group, now: map[string]int{}, peak: map[string]int{}}
}

func (g *gauge) RoundTrip(r *http.Request) (*http.Response, error) {
	name := g.group(r.URL.Path)
	g.mu.Lock()
	g.now[name]++
	g.peak[name] = max(g.peak[name], g.now[name])
	g.mu.Unlock()
	defer func() {
		g.mu.Lock()
		g.now[name]--
		g.mu.Unlock()
	}()
	return http.DefaultTransport.RoundTrip(r)
}

func (g *gauge) most(name string) int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.peak[name]
}

func (g *gauge) reset() {
	g.mu.Lock()
	defer g.mu.Unlock()
	clear(g.peak)
}

// startPool runs a pool over an empty broker until the test ends.
func startPool(t *testing.T, fetcher *Fetcher, workers int, after time.Duration) (*Pool, *queue.Broker) {
	t.Helper()
	broker := queue.NewBroker(64)
	pool := NewPool(fetcher, broker, workers)
	pool.unansweredAfter = after
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { pool.Run(ctx); close(done) }()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	return pool, broker
}

func nextResult(t *testing.T, pool *Pool) Result {
	t.Helper()
	select {
	case r := <-pool.Results():
		r.Attempt.Finish()
		return r
	case <-time.After(3 * time.Second):
		t.Fatal("no result within 3 s")
		return Result{}
	}
}

func eventually(t *testing.T, what string, cond func() bool) {
	t.Helper()
	for deadline := time.Now().Add(3 * time.Second); !cond(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
	}
}

// With a request of one track unanswered, the queued tasks of that track
// wait and a task of another track, behind them in priority, is fetched.
func TestPoolFetchesOtherTracksPastAnUnansweredOne(t *testing.T) {
	const after = 100 * time.Millisecond
	o := newTrackOrigin(t)
	o.handle["a0"] = noAnswer
	pool, broker := startPool(t, NewFetcher(nil, nil, 0, 10*time.Second), 4, after)

	broker.Push(o.task("a0", 1, 1))
	eventually(t, "the first a0 request", func() bool { return o.count(o.requests, "a0") == 1 })
	time.Sleep(2 * after)
	for n := 2; n <= 5; n++ {
		broker.Push(o.task("a0", uint64(n), n))
	}
	broker.Push(o.task("v0", 1, 6))

	if r := nextResult(t, pool); r.Task.RepID != "v0" || r.Err != nil {
		t.Fatalf("result is %s #%d, err %v, want v0", r.Task.RepID, r.Task.SegNo, r.Err)
	}
	if got := o.count(o.requests, "a0"); got != 1 {
		t.Errorf("a0 requests = %d, want 1", got)
	}
}

// A request that ends without error lifts its track's limit: the queued tasks
// of the track are then fetched several at a time.
func TestPoolLiftsTheLimitWhenATrackAnswers(t *testing.T) {
	const after = 400 * time.Millisecond
	o := newTrackOrigin(t)
	answer := make(chan struct{})
	two := make(chan struct{})
	var first, both sync.Once
	o.handle["a0"] = func(w http.ResponseWriter, r *http.Request) {
		held := false
		first.Do(func() { held = true })
		if held {
			select {
			case <-answer:
				_, _ = w.Write([]byte("media"))
			case <-r.Context().Done():
			}
			return
		}
		// Later requests are answered once two of them are in progress.
		if o.count(o.inProgress, "a0") >= 2 {
			both.Do(func() { close(two) })
		}
		select {
		case <-two:
			_, _ = w.Write([]byte("media"))
		case <-r.Context().Done():
		}
	}
	pool, broker := startPool(t, NewFetcher(nil, nil, 0, 2*time.Second), 4, after)

	broker.Push(o.task("a0", 1, 1))
	eventually(t, "the first a0 request", func() bool { return o.count(o.requests, "a0") == 1 })
	time.Sleep(after + 100*time.Millisecond)
	for n := 2; n <= 4; n++ {
		broker.Push(o.task("a0", uint64(n), n))
	}
	broker.Push(o.task("v0", 1, 5))
	if r := nextResult(t, pool); r.Task.RepID != "v0" {
		t.Fatalf("first result is %s #%d, want v0", r.Task.RepID, r.Task.SegNo)
	}
	if got := o.count(o.requests, "a0"); got != 1 {
		t.Fatalf("a0 requests while unanswered = %d, want 1", got)
	}

	close(answer)
	for range 4 {
		if r := nextResult(t, pool); r.Err != nil {
			t.Fatalf("a0 #%d: %v", r.Task.SegNo, r.Err)
		}
	}
}

// A track stays unanswered after its request ends by the client timeout: its
// next requests are made one at a time.
func TestPoolKeepsATrackUnansweredAfterItsRequestFails(t *testing.T) {
	const after, timeout = 100 * time.Millisecond, 300 * time.Millisecond
	o := newTrackOrigin(t)
	o.handle["a0"] = noAnswer
	g := newGauge(func(path string) string { return path })
	pool, broker := startPool(t, NewFetcher(&http.Client{Transport: g, Timeout: timeout}, nil, 0, 0), 4, after)

	broker.Push(o.task("a0", 1, 1))
	if r := nextResult(t, pool); r.Err == nil {
		t.Fatal("the unanswered request did not fail")
	}
	for n := 2; n <= 4; n++ {
		broker.Push(o.task("a0", uint64(n), n))
	}
	broker.Push(o.task("v0", 1, 5))
	broker.Push(o.task("v0", 2, 6))

	var failed, fetched int
	for range 5 {
		if r := nextResult(t, pool); r.Err != nil {
			failed++
		} else {
			fetched++
		}
	}
	if failed != 3 || fetched != 2 {
		t.Errorf("%d failed, %d fetched, want 3 and 2", failed, fetched)
	}
	if got := g.most("/a0"); got != 1 {
		t.Errorf("most a0 requests at once = %d, want 1", got)
	}
}

// An error status that arrives after the wait leaves its track unanswered,
// with no task taken during the wait.
func TestPoolTreatsALateErrorAsUnanswered(t *testing.T) {
	const after = 100 * time.Millisecond
	o := newTrackOrigin(t)
	o.handle["a0"] = func(w http.ResponseWriter, _ *http.Request) {
		time.Sleep(2 * after)
		w.WriteHeader(http.StatusServiceUnavailable)
	}
	g := newGauge(func(path string) string { return path })
	pool, broker := startPool(t, NewFetcher(&http.Client{Transport: g, Timeout: 10 * time.Second}, nil, 0, 0), 4, after)

	broker.Push(o.task("a0", 1, 1))
	if r := nextResult(t, pool); r.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("result = status %d, err %v, want 503", r.StatusCode, r.Err)
	}
	for n := 2; n <= 4; n++ {
		broker.Push(o.task("a0", uint64(n), n))
	}
	for range 3 {
		nextResult(t, pool)
	}
	if got := g.most("/a0"); got != 1 {
		t.Errorf("most a0 requests at once = %d, want 1", got)
	}
}

// Two unanswered tracks together hold one of two workers, and the other
// worker fetches a third track.
func TestPoolLeavesAWorkerForTracksThatAnswer(t *testing.T) {
	const after, timeout = 100 * time.Millisecond, 600 * time.Millisecond
	o := newTrackOrigin(t)
	o.handle["a0"], o.handle["b0"] = noAnswer, noAnswer
	g := newGauge(func(path string) string {
		if path == "/v0" {
			return "answered"
		}
		return "unanswered"
	})
	pool, broker := startPool(t, NewFetcher(&http.Client{Transport: g, Timeout: timeout}, nil, 0, 0), 2, after)

	broker.Push(o.task("a0", 1, 1))
	broker.Push(o.task("b0", 1, 2))
	for range 2 {
		if r := nextResult(t, pool); r.Err == nil {
			t.Fatal("an unanswered request did not fail")
		}
	}
	g.reset()
	broker.Push(o.task("a0", 2, 1))
	broker.Push(o.task("b0", 2, 2))
	broker.Push(o.task("v0", 1, 3))

	if r := nextResult(t, pool); r.Task.RepID != "v0" || r.Err != nil {
		t.Fatalf("result is %s #%d, err %v, want v0", r.Task.RepID, r.Task.SegNo, r.Err)
	}
	for range 2 {
		nextResult(t, pool)
	}
	if got := g.most("unanswered"); got != 1 {
		t.Errorf("most requests of the unanswered tracks at once = %d, want 1", got)
	}
}

// A body that stops arriving makes its track unanswered, as a response that
// never starts does.
func TestPoolTreatsAStalledBodyAsUnanswered(t *testing.T) {
	const after = 100 * time.Millisecond
	o := newTrackOrigin(t)
	o.handle["a0"] = func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("med"))
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}
	pool, broker := startPool(t, NewFetcher(nil, nil, 0, 10*time.Second), 2, after)

	broker.Push(o.task("a0", 1, 1))
	eventually(t, "the first a0 request", func() bool { return o.count(o.requests, "a0") == 1 })
	time.Sleep(2 * after)
	broker.Push(o.task("a0", 2, 2))
	broker.Push(o.task("v0", 1, 3))

	if r := nextResult(t, pool); r.Task.RepID != "v0" || r.Err != nil {
		t.Fatalf("result is %s #%d, err %v, want v0", r.Task.RepID, r.Task.SegNo, r.Err)
	}
	if got := o.count(o.requests, "a0"); got != 1 {
		t.Errorf("a0 requests = %d, want 1", got)
	}
}

// A download that keeps receiving bytes, for longer than the time that makes
// a track unanswered, leaves its track without a limit.
func TestPoolDoesNotLimitASlowDownload(t *testing.T) {
	const after = 250 * time.Millisecond
	o := newTrackOrigin(t)
	o.handle["a0"] = func(w http.ResponseWriter, r *http.Request) {
		for range 150 {
			_, _ = w.Write([]byte("m"))
			w.(http.Flusher).Flush()
			select {
			case <-r.Context().Done():
				return
			case <-time.After(10 * time.Millisecond):
			}
		}
	}
	_, broker := startPool(t, NewFetcher(nil, nil, 0, 10*time.Second), 2, after)

	broker.Push(o.task("a0", 1, 1))
	eventually(t, "the first a0 request", func() bool { return o.count(o.requests, "a0") == 1 })
	time.Sleep(2 * after)
	broker.Push(o.task("a0", 2, 2))

	eventually(t, "a second a0 request", func() bool { return o.count(o.requests, "a0") == 2 })
	if got := o.count(o.inProgress, "a0"); got != 2 {
		t.Errorf("a0 requests in progress = %d, want 2", got)
	}
}

// The origin sends the response headers 0.6 of the unanswered time after the
// request starts and the body 0.6 of that time after the headers. The request
// ends without error and no warning is logged.
func TestPoolCountsResponseHeadersAsReceived(t *testing.T) {
	var logs lockedBuffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })

	const after = time.Second
	o := newTrackOrigin(t)
	o.handle["a0"] = func(w http.ResponseWriter, _ *http.Request) {
		time.Sleep(after * 6 / 10)
		w.(http.Flusher).Flush()
		time.Sleep(after * 6 / 10)
		_, _ = w.Write([]byte("media"))
	}
	pool, broker := startPool(t, NewFetcher(nil, nil, 0, 10*time.Second), 2, after)

	broker.Push(o.task("a0", 1, 1))
	if r := nextResult(t, pool); r.Err != nil {
		t.Fatal(r.Err)
	}
	if strings.Contains(logs.String(), "level=WARN") {
		t.Errorf("a warning was logged:\n%s", logs.String())
	}
}

type lockedBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

// Becoming unanswered is logged as a warning and answering again as
// information, each naming the track.
func TestPoolLogsAnUnansweredTrack(t *testing.T) {
	var logs lockedBuffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })

	const after, timeout = 50 * time.Millisecond, 150 * time.Millisecond
	o := newTrackOrigin(t)
	o.handle["a0"] = noAnswer
	pool, broker := startPool(t, NewFetcher(nil, nil, 0, timeout), 2, after)

	broker.Push(o.task("a0", 1, 1))
	if r := nextResult(t, pool); r.Err == nil {
		t.Fatal("the unanswered request did not fail")
	}
	o.mu.Lock()
	delete(o.handle, "a0")
	o.mu.Unlock()
	broker.Push(o.task("a0", 2, 1))
	if r := nextResult(t, pool); r.Err != nil {
		t.Fatal(r.Err)
	}

	track := o.task("a0", 1, 1).RepKey()
	for _, want := range []string{
		`level=WARN msg="track is unanswered; fetching one of its segments at a time" track=` + track,
		`level=INFO msg="track answers again" track=` + track,
	} {
		if got := strings.Count(logs.String(), want); got != 1 {
			t.Errorf("%d lines with %s, want 1; log:\n%s", got, want, logs.String())
		}
	}
}
