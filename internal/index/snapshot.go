package index

import (
	"cmp"
	"slices"
	"sort"
	"time"
)

// Snapshot is a detached read model of one channel index, captured in a single
// traversal. Each representation's published segments are copied under its own
// lock; publication and expiry can proceed in other representations during the
// traversal, so this is not a channel-wide single instant.
//
// Its segments are the published ones, sorted ascending by SegNo. A committed
// segment has not passed the index's publish policy and must not be
// advertised: the snapshot keeps those apart (Withheld), for a caller that
// says what is stored and not served. The snapshot owns its segment slices
// and IV bytes; nothing aliases live state.
type Snapshot struct {
	reps map[repKey]snapRep
	// keys is sorted, so iteration order is stable across snapshots of the same
	// index — generated output should not reshuffle between requests.
	keys      []repKey
	periodIDs []string // sorted
	// TakenAt is when the traversal ran. Useful in logs and tests; generation
	// does not read it.
	TakenAt time.Time
}

type repKey struct {
	periodID string
	asID     string
	repID    string
}

type snapRep struct {
	ref       RepRef
	published []SegmentState
	withheld  []SegmentState
}

// Snapshot copies every representation's published segments in one walk.
// ForEachRep keeps the structure stable; read locks each representation's data.
func (ci *ChannelIndex) Snapshot() Snapshot {
	s := Snapshot{
		reps:    make(map[repKey]snapRep),
		TakenAt: time.Now(),
	}
	periods := make(map[string]struct{})

	ci.ForEachRep(func(ref RepRef, rep *RepresentationState) {
		k := repKey{periodID: ref.PeriodID, asID: ref.ASID, repID: ref.RepID}
		read := rep.read()
		s.reps[k] = snapRep{ref: ref, published: read.published, withheld: read.withheld}
		s.keys = append(s.keys, k)
		periods[ref.PeriodID] = struct{}{}
	})

	for id := range periods {
		s.periodIDs = append(s.periodIDs, id)
	}
	s.periodIDs = OrderPeriodIDs(s.periodIDs, nil)
	sort.Slice(s.keys, func(i, j int) bool {
		a, b := s.keys[i], s.keys[j]
		if a.periodID != b.periodID {
			return comparePeriodIDs(a.periodID, b.periodID) < 0
		}
		if a.asID != b.asID {
			return a.asID < b.asID
		}
		return a.repID < b.repID
	})
	return s
}

// Published returns the representation's published segments sorted ascending by
// SegNo, or nil when the snapshot has no such representation.
//
// A representation that exists with nothing published is indistinguishable from
// an absent one here, which every current caller wants; use HasRep when the
// difference matters.
//
// The returned slice belongs to the snapshot. Do not reorder or write to it.
func (s Snapshot) Published(periodID, asID, repID string) []SegmentState {
	r, ok := s.reps[repKey{periodID: periodID, asID: asID, repID: repID}]
	if !ok {
		return nil
	}
	return r.published
}

// Withheld returns the representation's segments that are committed and not
// published, sorted ascending by SegNo: stored, and not served. It is nil
// when there is none, or no such representation.
//
// The returned slice belongs to the snapshot. Do not reorder or write to it.
func (s Snapshot) Withheld(periodID, asID, repID string) []SegmentState {
	return s.reps[repKey{periodID: periodID, asID: asID, repID: repID}].withheld
}

// Without returns a copy of s in which nothing is published of the
// representations leaveOut names: what s published of them is withheld.
func (s Snapshot) Without(leaveOut map[RepRef]bool) Snapshot {
	if len(leaveOut) == 0 {
		return s
	}
	reps := make(map[repKey]snapRep, len(s.reps))
	for k, r := range s.reps {
		if leaveOut[r.ref] {
			r.withheld = slices.Concat(r.withheld, r.published)
			slices.SortFunc(r.withheld, func(a, b SegmentState) int { return cmp.Compare(a.SegNo, b.SegNo) })
			r.published = nil
		}
		reps[k] = r
	}
	s.reps = reps
	return s
}

// HasRep reports whether the snapshot contains this representation at all,
// which is distinct from it containing one with zero published segments.
func (s Snapshot) HasRep(periodID, asID, repID string) bool {
	_, ok := s.reps[repKey{periodID: periodID, asID: asID, repID: repID}]
	return ok
}

// ForEachRep calls fn for every representation, in a stable order. Unlike the
// live walk it holds no locks, so fn may do anything.
func (s Snapshot) ForEachRep(fn func(ref RepRef, published []SegmentState)) {
	for _, k := range s.keys {
		r := s.reps[k]
		fn(r.ref, r.published)
	}
}

// PeriodIDs returns the periods that have at least one representation, in
// timeline order: OrderPeriodIDs with docOrder, the source's document order,
// or nil for a source without one.
func (s Snapshot) PeriodIDs(docOrder []string) []string {
	return OrderPeriodIDs(s.periodIDs, docOrder)
}
