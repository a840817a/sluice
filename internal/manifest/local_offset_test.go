package manifest

import (
	"encoding/xml"
	"strings"
	"testing"

	"github.com/a840817a/sluice/internal/index"
	imdp "github.com/a840817a/sluice/internal/mpd"
)

// localOffsets is the presentationTimeOffset local.mpd gives each
// Representation of its first Period, by id.
func localOffsets(t *testing.T, data []byte) map[string]uint64 {
	t.Helper()
	var doc struct {
		Periods []struct {
			Sets []struct {
				Reps []struct {
					ID   string `xml:"id,attr"`
					List struct {
						PTO uint64 `xml:"presentationTimeOffset,attr"`
					} `xml:"SegmentList"`
				} `xml:"Representation"`
			} `xml:"AdaptationSet"`
		} `xml:"Period"`
	}
	if err := xml.Unmarshal(data, &doc); err != nil {
		t.Fatalf("local.mpd: %v\n%s", err, data)
	}
	out := map[string]uint64{}
	for _, set := range doc.Periods[0].Sets {
		for _, rep := range set.Reps {
			out[rep.ID] = rep.List.PTO
		}
	}
	return out
}

// GenerateLocalMPD rebases the Representations of a Period together and keeps
// the difference between the offsets the origin declares. The golden origin
// puts v1 0.1 s before v0 (presentationTimeOffset 9000 at 90000).
//
// This records what it does today, the last case included: where the stream
// starts at media time 0 the rebase would need a negative offset for v0, and
// the channel gets no local.mpd at all.
func TestLocalMPDWithOriginOffsetsThatDiffer(t *testing.T) {
	p, err := imdp.Parse([]byte(goldenOrigin("static", goldenPeriod("p0", ` start="PT0S"`))))
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name    string
		tracks  []track
		want    map[string]uint64 // offsets, in ticks
		wantErr string
	}{
		{"far into the stream",
			at(1000, video("p0", "v0", nos(1, 9)), video("p0", "v1", nos(1, 9))),
			map[string]uint64{"v0": 1000*90000 - 9000, "v1": 1000 * 90000}, ""},
		{"at the start of the stream, the offset alone",
			[]track{video("p0", "v1", nos(1, 9))},
			map[string]uint64{"v1": 0}, ""},
		{"at the start of the stream, with a Representation that has none",
			[]track{video("p0", "v0", nos(1, 9)), video("p0", "v1", nos(1, 9))},
			nil, "negative presentation offset for v0"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			snap := publish(t, index.PublishImmediately, tc.tracks...)
			data, err := GenerateLocalMPD(p, snap, "/data/ch1", LocalDRM{})
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("err = %v, want one that says %q", err, tc.wantErr)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			got := localOffsets(t, data)
			for id, want := range tc.want {
				if got[id] != want {
					t.Errorf("%s: presentationTimeOffset = %d, want %d\n%s", id, got[id], want, data)
				}
			}
		})
	}
}
