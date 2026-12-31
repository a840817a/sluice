package fetch

// Limiting the requests for a track whose requests are not answered. A track
// is one Representation (queue.SegmentTask.RepKey). It becomes unanswered when
// a request for it has received no byte for unansweredAfter, and stops being
// unanswered when a request for it ends without error. While it is
// unanswered, take registers another request for it when it has none in
// progress and the unanswered tracks together have fewer than
// max(1, workers-1).

import (
	"log/slog"
	"slices"
	"time"

	"github.com/a840817a/sluice/internal/queue"
)

// unansweredAfter is how long a request in progress receives no byte before
// its track is unanswered.
const unansweredAfter = 5 * time.Second

// flight is one request in progress.
type flight struct {
	track string
	// lastByte is when the request last received something, or when it
	// started if it has received nothing.
	lastByte time.Time
}

// track is what the pool knows of a track that has a request in progress or
// is unanswered.
type track struct {
	flights    []*flight
	unanswered bool
}

// pop takes the next task whose track may have another request now, and
// registers that request.
func (p *Pool) pop() (*queue.Attempt, *flight) {
	var request *flight
	var silent []string
	attempt := p.broker.PopAllowed(func(t *queue.SegmentTask) bool {
		request = p.take(t, &silent)
		return request != nil
	})
	for _, name := range silent {
		logUnanswered(name)
	}
	return attempt, request
}

// take registers a request for t and returns it, or returns nil when t's track
// is unanswered and either has a request in progress or the unanswered tracks
// have as many as they may. It first marks the tracks that have fallen silent
// and appends their names to silent.
func (p *Pool) take(t *queue.SegmentTask, silent *[]string) *flight {
	p.mu.Lock()
	defer p.mu.Unlock()

	now := time.Now()
	for name, tr := range p.tracks {
		if !tr.unanswered && slices.ContainsFunc(tr.flights, func(f *flight) bool { return p.silent(f, now) }) {
			tr.unanswered = true
			*silent = append(*silent, name)
		}
	}

	name := t.RepKey()
	tr := p.tracks[name]
	if tr == nil {
		tr = &track{}
		p.tracks[name] = tr
	} else if tr.unanswered && (len(tr.flights) > 0 || p.unansweredFlights() >= max(1, p.numWorkers-1)) {
		return nil
	}
	f := &flight{track: name, lastByte: now}
	tr.flights = append(tr.flights, f)
	return f
}

func (p *Pool) silent(f *flight, now time.Time) bool {
	return now.Sub(f.lastByte) >= p.unansweredAfter
}

// unansweredFlights counts the requests in progress of the unanswered tracks.
// p.mu is held.
func (p *Pool) unansweredFlights() int {
	n := 0
	for _, tr := range p.tracks {
		if tr.unanswered {
			n += len(tr.flights)
		}
	}
	return n
}

// received records that f's request has received something. A wait of
// unansweredAfter that ends here marks the track, if take has not.
func (p *Pool) received(f *flight) {
	p.mu.Lock()
	now := time.Now()
	tr := p.tracks[f.track]
	fellSilent := !tr.unanswered && p.silent(f, now)
	tr.unanswered = tr.unanswered || fellSilent
	f.lastByte = now
	p.mu.Unlock()

	if fellSilent {
		logUnanswered(f.track)
	}
}

// done ends f's request, which failed with err or, when err is nil, read the
// whole body.
func (p *Pool) done(f *flight, err error) {
	p.mu.Lock()
	tr := p.tracks[f.track]
	tr.flights = slices.DeleteFunc(tr.flights, func(other *flight) bool { return other == f })
	var fellSilent, answers bool
	switch {
	case err == nil:
		answers = tr.unanswered
		tr.unanswered = false
	case !tr.unanswered && p.silent(f, time.Now()):
		fellSilent = true
		tr.unanswered = true
	}
	if len(tr.flights) == 0 && !tr.unanswered {
		delete(p.tracks, f.track)
	}
	p.mu.Unlock()

	if fellSilent {
		logUnanswered(f.track)
	}
	if answers {
		slog.Info("track answers again", "track", f.track)
	}
}

func logUnanswered(name string) {
	slog.Warn("track is unanswered; fetching one of its segments at a time", "track", name)
}
