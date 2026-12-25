package index

import "testing"

// A segment from 10 s to 12 s lies mostly after each second up to 11 and
// mostly before each second from 11 on.
func TestMostlyFromAndUntil(t *testing.T) {
	seg := SegmentState{SegNo: 1, StartPTS: 10000, EndPTS: 12000, Timescale: 1000}
	for _, tc := range []struct {
		at          float64
		from, until bool
	}{
		{9, true, false},
		{10, true, false},
		{10.99, true, false},
		{11, true, true},
		{11.01, false, true},
		{12, false, true},
		{13, false, true},
	} {
		if got := seg.MostlyFrom(tc.at); got != tc.from {
			t.Errorf("MostlyFrom(%v) = %v, want %v", tc.at, got, tc.from)
		}
		if got := seg.MostlyUntil(tc.at); got != tc.until {
			t.Errorf("MostlyUntil(%v) = %v, want %v", tc.at, got, tc.until)
		}
	}
}
