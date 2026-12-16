package index

// segNoRange reads the lifetime range a representation keeps (see
// RepresentationState.first), and false if it has published nothing.
func (rs *RepresentationState) segNoRange() (first, last uint64, ok bool) {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	return rs.first, rs.last, rs.seen
}

// hasRep reports whether the snapshot contains this representation at all,
// which is distinct from it containing one with zero published segments.
func (s Snapshot) hasRep(periodID, asID, repID string) bool {
	_, ok := s.reps[repKey{periodID: periodID, asID: asID, repID: repID}]
	return ok
}
