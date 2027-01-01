package channel

// What a restart in VOD records in the channel status and logs (restoreVOD),
// and what each kind of publication logs about the manifests (publishVOD).

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/a840817a/sluice/internal/store"
)

// restoredVOD starts channel "ch" as cfg made a VOD, over what seed stored,
// and returns its runtime and the lines logged while it started.
func restoredVOD(t *testing.T, cfg Config, seed func(dataDir string)) (*channelRuntime, []recordedLog) {
	t.Helper()
	logs := captureLogs(t)
	dataDir := t.TempDir()
	seed(dataDir)
	m := newTestManager(t, gocfgFor(dataDir))
	t.Cleanup(m.StopAll)
	cfg.SourceURL, cfg.Enabled, cfg.IsVOD = "http://127.0.0.1:1/manifest.mpd", true, true
	rt, err := m.startForTest(context.Background(), "ch", cfg)
	if err != nil {
		t.Fatal(err)
	}
	return rt, logs.take()
}

// seedSecondAudio stores, in period p of channel "ch", the first two segments
// of the clear fixture's audio as a second audio "b".
func seedSecondAudio(t *testing.T, dataDir string) {
	t.Helper()
	second := fixtureRep{repID: "b", mediaType: "audio", asID: "2", dir: clearReps[1].dir, segments: 2}
	loc := exportLoc(dataDir, "ch", "p", second)
	if err := os.MkdirAll(loc.Dir(), 0o755); err != nil {
		t.Fatal(err)
	}
	copyFile(t, filepath.Join(clearFixtures, second.dir, "init.mp4"), loc.InitPath())
	for n := 1; n <= second.segments; n++ {
		copyFile(t, filepath.Join(clearFixtures, second.dir, fmt.Sprintf("seg-%d.m4s", n)), loc.SegmentPath(uint64(n), store.ExtFMP4))
	}
}

// restoreLines is the lines of logs whose message begins "VOD " or "channel
// restored", each as its level, its message and, after " | ", its "warning"
// attribute when it has one.
func restoreLines(logs []recordedLog) []string {
	var lines []string
	for _, l := range logs {
		if strings.HasPrefix(l.msg, "VOD ") || strings.HasPrefix(l.msg, "channel restored") {
			line := l.level.String() + " " + l.msg
			if w, ok := l.attrs["warning"]; ok {
				line += fmt.Sprintf(" | %v", w)
			}
			lines = append(lines, line)
		}
	}
	return lines
}

// A DASH VOD restored at start records the period its manifests leave out and
// the track that ends early, and logs each before it says the channel is
// restored.
func TestRestoredVODRecordsAndLogsItsWarnings(t *testing.T) {
	rt, logs := restoredVOD(t, Config{}, func(dataDir string) {
		// q's media is stored, but no origin MPD describes it.
		seedClearPeriod(t, dataDir, "ch", "q")
		if err := os.Remove(store.PeriodOriginMPDPath(dataDir, "ch", "q")); err != nil {
			t.Fatal(err)
		}
		seedClearPeriod(t, dataDir, "ch", "p")
		seedSecondAudio(t, dataDir)
	})
	if rt.Mode() != ModeVOD {
		t.Fatalf("mode = %v, want VOD", rt.Mode())
	}
	leftOut := "period q left out of the DASH manifests: no saved origin MPD"
	short := `audio Representation "b" ends 1.003s before period "p" does: with this track a player can stop there`
	if got, want := buildStatus(rt).VODWarnings, []string{leftOut, short}; !slices.Equal(got, want) {
		t.Errorf("vod_warnings = %q, want %q", got, want)
	}
	want := []string{
		slog.LevelWarn.String() + " VOD restore: " + leftOut,
		slog.LevelWarn.String() + " VOD does not play all of its source | " + short,
		slog.LevelInfo.String() + " channel restored in VOD mode",
	}
	if got := restoreLines(logs); !slices.Equal(got, want) {
		t.Errorf("the restore logged\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

// An HLS channel restored in VOD has no MPD, and names the track that ends
// early all the same.
func TestRestoredHLSVODRecordsWhatItDoesNotPlay(t *testing.T) {
	rt, logs := restoredVOD(t, Config{SourceType: SourceHLS}, func(dataDir string) {
		seedClearPeriod(t, dataDir, "ch", "p")
		seedSecondAudio(t, dataDir)
	})
	if rt.Mode() != ModeVOD {
		t.Fatalf("mode = %v, want VOD", rt.Mode())
	}
	if rt.vod.mpd() != nil {
		t.Error("an HLS channel has a VOD MPD")
	}
	short := `audio Representation "b" ends 1.003s before period "p" does: with this track a player can stop there`
	if got, want := buildStatus(rt).VODWarnings, []string{short}; !slices.Equal(got, want) {
		t.Errorf("vod_warnings = %q, want %q", got, want)
	}
	want := []string{
		slog.LevelWarn.String() + " VOD does not play all of its source | " + short,
		slog.LevelInfo.String() + " channel restored in VOD mode",
	}
	if got := restoreLines(logs); !slices.Equal(got, want) {
		t.Errorf("the restore logged\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

// A DASH channel restored without its origin MPD starts VOD failed and says
// why, in status and in the log; it records nothing of what a VOD plays and
// serves no VOD index.
func TestVODFailedAtRestartSaysWhy(t *testing.T) {
	rt, logs := restoredVOD(t, Config{}, func(dataDir string) {
		seedClearPeriod(t, dataDir, "ch", "p")
		seedSecondAudio(t, dataDir)
		if err := os.Remove(store.ChannelOriginMPDPath(dataDir, "ch")); err != nil {
			t.Fatal(err)
		}
	})
	if rt.Mode() != ModeVODFailed {
		t.Fatalf("mode = %v, want VOD failed", rt.Mode())
	}
	got := buildStatus(rt).VODWarnings
	if len(got) != 1 || !strings.HasPrefix(got[0], "restore VOD: origin MPD unavailable: ") {
		t.Errorf("vod_warnings = %q, want one line that begins \"restore VOD: origin MPD unavailable: \"", got)
	}
	if rt.VODIndex() != nil || rt.vod.mpd() != nil {
		t.Errorf("VOD index = %v, VOD MPD = %v; want neither", rt.VODIndex(), rt.vod.mpd())
	}
	lines := restoreLines(logs)
	if len(got) == 1 {
		want := []string{
			slog.LevelWarn.String() + " VOD transition step failed | " + got[0],
			slog.LevelWarn.String() + " channel restored VOD failed",
		}
		if !slices.Equal(lines, want) {
			t.Errorf("the restore logged\n%s\nwant\n%s", strings.Join(lines, "\n"), strings.Join(want, "\n"))
		}
	}
}

// Each kind of publication logs what it found about the manifests in its own
// words: here the origin MPD cannot be saved.
func TestVODPublicationsLogTheManifestWarnings(t *testing.T) {
	logs := captureLogs(t)
	m, rt, _ := claimedRuntime(t)
	dataDir := m.gwCfg.Store.DataDir
	seedClearPeriod(t, dataDir, rt.ID, "p")
	blockOriginMPD(t, dataDir, rt.ID)
	ctx := context.Background()
	// logged is the lines since the last call that carry text, as
	// restoreLines gives them and cut after text.
	logged := func(text string) []string {
		var lines []string
		for _, line := range restoreLines(logs.take()) {
			if i := strings.Index(line, text); i >= 0 {
				lines = append(lines, line[:i+len(text)])
			}
		}
		return lines
	}
	warn := slog.LevelWarn.String()

	if got := newVODTransition(m, rt).Run(ctx); got != vodCompleted {
		t.Fatalf("outcome = %v, want completed", got)
	}
	if got, want := logged("write origin MPD"), []string{warn + " VOD transition step failed | write origin MPD"}; !slices.Equal(got, want) {
		t.Errorf("the first publication logged %q, want %q", got, want)
	}
	m.publishVOD(ctx, rt, publishRefetched)
	if got, want := logged("write origin MPD"), []string{warn + " VOD republished after fetching withheld segments: write origin MPD"}; !slices.Equal(got, want) {
		t.Errorf("a refetched publication logged %q, want %q", got, want)
	}
	m.publishVOD(ctx, rt, publishConverted)
	if got, want := logged("write origin MPD"), []string{warn + " VOD republished after conversion: write origin MPD"}; !slices.Equal(got, want) {
		t.Errorf("a converted publication logged %q, want %q", got, want)
	}
	if got := buildStatus(rt).VODWarnings; !hasWarning(got, "write origin MPD") {
		t.Errorf("vod_warnings = %q, want the origin MPD not saved", got)
	}
}

// An HLS channel restored in VOD names, per directory, the stored segments
// that have no sidecar record, here in two directories; with none there is no
// such line.
func TestRestoredHLSVODRecordsSegmentsWithoutRestartMetadata(t *testing.T) {
	for _, tc := range []struct {
		name       string
		unrecorded bool
	}{
		{"one segment without a record", true},
		{"every segment recorded", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var dirs []string
			rt, _ := restoredVOD(t, Config{SourceType: SourceHLS}, func(dataDir string) {
				for _, repID := range []string{"v0", "v1"} {
					loc := store.RepLocation{DataDir: dataDir, ChannelID: "ch", PeriodID: "p0", MediaType: "video", ASID: "0", RepID: repID}
					dirs = append(dirs, loc.Dir())
					seedRecorded(t, loc, tc.unrecorded)
				}
			})
			if rt.Mode() != ModeVOD {
				t.Fatalf("mode = %v, want VOD", rt.Mode())
			}
			var want []string
			if tc.unrecorded {
				for _, dir := range dirs {
					want = append(want, "1 segment(s) in "+dir+" have no restart metadata and are left out of the VOD (first: segment 3)")
				}
			}
			if got := buildStatus(rt).VODWarnings; !slices.Equal(got, want) {
				t.Errorf("vod_warnings = %q, want %q", got, want)
			}
		})
	}
}

// seedRecorded stores MPEG-TS segments 1 and 2 at loc with their records and,
// with unrecorded, segment 3 without one.
func seedRecorded(t *testing.T, loc store.RepLocation, unrecorded bool) {
	t.Helper()
	for n := uint64(1); n <= 2; n++ {
		if _, err := loc.WriteSegment(n, store.ExtTS, []byte("segment")); err != nil {
			t.Fatal(err)
		}
		if err := loc.AppendRecord(store.SegmentMeta{SegNo: n, StartPTS: int64(n-1) * 90_000, EndPTS: int64(n) * 90_000, Timescale: 90_000}); err != nil {
			t.Fatal(err)
		}
	}
	if unrecorded {
		if _, err := loc.WriteSegment(3, store.ExtTS, []byte("segment")); err != nil {
			t.Fatal(err)
		}
	}
}

// A DASH source does not persist segment metadata, so a restore records no
// line about a segment file without a record.
func TestRestoredDASHVODSaysNothingOfRestartMetadata(t *testing.T) {
	rt, _ := restoredVOD(t, Config{}, func(dataDir string) {
		seedClearPeriod(t, dataDir, "ch", "p")
		loc := store.RepLocation{DataDir: dataDir, ChannelID: "ch", PeriodID: "p", MediaType: "text", ASID: "2", RepID: "s"}
		if _, err := loc.WriteSegment(1, store.ExtVTT, []byte("segment")); err != nil {
			t.Fatal(err)
		}
	})
	if rt.Mode() != ModeVOD {
		t.Fatalf("mode = %v, want VOD", rt.Mode())
	}
	if got := buildStatus(rt).VODWarnings; len(got) != 0 {
		t.Errorf("vod_warnings = %q, want none", got)
	}
}
