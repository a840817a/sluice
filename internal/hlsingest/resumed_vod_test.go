package hlsingest

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

// A gateway that restarts while the origin's playlist has already ended must
// still recognise that playlist as a finished asset on its first poll. The
// variant's state is seeded from the index, so "has this state seen a
// playlist" is not the same question as "is this the first poll".
func TestResumedStaticPlaylistReportsVOD(t *testing.T) {
	const playlist = "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-PLAYLIST-TYPE:VOD\n" +
		"#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:6.0,\ns0.ts\n#EXTINF:6.0,\ns1.ts\n" +
		"#EXTINF:6.0,\ns2.ts\n#EXT-X-ENDLIST\n"
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(playlist))
	}))
	defer origin.Close()

	w := restartedWatcher(t, heldSegments{"0": {"v0": {0}}})
	w.pollTargets = 1
	w.endedTargets = map[string]bool{}
	v := testVariant()
	v.url = origin.URL + "/v0.m3u8"

	w.pollVariant(context.Background(), v)

	if !w.OriginIsVOD() {
		t.Error("OriginIsVOD() = false after the first poll of an ended playlist, want true")
	}
	if got := w.vodVariantTotals["v0"]; got != 3 {
		t.Errorf("vodVariantTotals[v0] = %d, want 3", got)
	}
}

// An origin was live when a playlist the watcher polls did not carry
// EXT-X-ENDLIST on its first poll, and was not when every one did. Before
// discovery has named the playlists nothing is known, and it was not.
func TestOriginWasLiveIsAPlaylistWithoutEndListOnItsFirstPoll(t *testing.T) {
	for _, tc := range []struct {
		name        string
		pollTargets int
		endedFirst  []string // the playlists that carried EXT-X-ENDLIST on their first poll
		want        bool
	}{
		{"before discovery", 0, nil, false},
		{"no playlist had ended", 2, nil, true},
		{"one of two had ended", 2, []string{"v0"}, true},
		{"a finished asset", 2, []string{"v0", "a0"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := &Watcher{pollTargets: tc.pollTargets, vodVariantTotals: map[string]int{}}
			for _, id := range tc.endedFirst {
				w.vodVariantTotals[id] = 3
			}
			if got := w.OriginWasLive(); got != tc.want {
				t.Errorf("OriginWasLive() = %v, want %v", got, tc.want)
			}
			if tc.pollTargets > 0 && w.OriginIsVOD() == tc.want {
				t.Errorf("OriginIsVOD() = %v, want the opposite of OriginWasLive", w.OriginIsVOD())
			}
		})
	}
}
