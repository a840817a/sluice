package channel

// A channel's VOD: the index and MPD it serves once its ingest is complete,
// and what an operator is told about how it got there; and the one sequence
// that publishes it from disk.

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/a840817a/sluice/internal/dashingest"
	"github.com/a840817a/sluice/internal/index"
	imdp "github.com/a840817a/sluice/internal/mpd"
)

// channelVOD is the VOD state of one runtime. The VOD transition, the refetch
// and the restore write it through its methods while HTTP handlers read it,
// so its fields are atomics.
type channelVOD struct {
	vodOnce sync.Once
	vodDone chan struct{} // closed when the VOD index is ready
	// restoredDesc is the DASH description a runtime restored in VOD read
	// back from disk; its watcher never runs (channelRuntime.description).
	restoredDesc atomic.Pointer[dashingest.Description]
	// vodWarnings lists what an operator should know about the VOD, by group
	// (vodWarningGroup): the restart-safety steps that failed, where a hole
	// ends playback short of what is stored, and which Representations of
	// the source it holds nothing of. It is nil until one is recorded. None
	// blocks completion, which is served from the in-memory index
	// regardless. warnMu orders its writers.
	warnMu        sync.Mutex
	vodWarnings   atomic.Pointer[[vodWarningGroups][]string]
	vodIndex      atomic.Pointer[index.ChannelIndex] // non-nil after a successful VOD transition
	vodMPD        atomic.Pointer[imdp.ParsedMPD]     // DASH: what ParsedMPD returns once VOD (Description.VOD)
	finalDuration atomic.Int64                       // time.Duration: mediaPresentationDuration from finalMPD
}

func newChannelVOD() *channelVOD {
	return &channelVOD{vodDone: make(chan struct{})}
}

// done is closed once the channel serves its VOD index.
func (v *channelVOD) done() <-chan struct{} { return v.vodDone }

// servedIndex is the VOD index, or nil before the channel has one.
func (v *channelVOD) servedIndex() *index.ChannelIndex { return v.vodIndex.Load() }

// setIndex makes ci the VOD index the channel serves.
func (v *channelVOD) setIndex(ci *index.ChannelIndex) { v.vodIndex.Store(ci) }

// mpd is the DASH MPD the VOD serves, or nil before the channel has one.
func (v *channelVOD) mpd() *imdp.ParsedMPD { return v.vodMPD.Load() }

func (v *channelVOD) setMPD(p *imdp.ParsedMPD) { v.vodMPD.Store(p) }

// restoredDescription is the DASH description read back from disk, or nil.
func (v *channelVOD) restoredDescription() *dashingest.Description { return v.restoredDesc.Load() }

func (v *channelVOD) setRestoredDescription(d *dashingest.Description) { v.restoredDesc.Store(d) }

// vodWarningGroup is one of the groups of VOD warnings (ADR-0004). Each is
// recorded whole, replacing what the group held before, and status lists
// them in this order.
type vodWarningGroup int

const (
	// transitionWarnings are about the VOD transition's own steps: the media
	// and source checkpoints, the VOD state persisted, and a restore that
	// could not read the origin MPD. The first publication and a restore
	// record them. A restore records here either its "restore VOD: " line
	// or the lines of vodAsset.unplacedWarnings.
	transitionWarnings vodWarningGroup = iota
	// manifestWarnings are about the DASH manifests saved: the periods they
	// leave out and the files not written. Every publication records them,
	// so a republish that saved the files clears a failure an earlier one
	// reported.
	manifestWarnings
	// playbackWarnings are about what the VOD plays of its source: where a
	// hole in the stored audio or video ends playback short of the rest,
	// which periods the DASH manifest plays nothing of, the audio and video
	// it lists lying before the period's start, and which Representations
	// the source declared it does not offer, having nothing of them stored.
	// Every publication, and a restore, records them, so filling the hole or
	// storing the Representation clears the line.
	playbackWarnings
	vodWarningGroups
)

// recordWarnings replaces group g of the VOD warnings with ws.
func (v *channelVOD) recordWarnings(g vodWarningGroup, ws []string) {
	v.warnMu.Lock()
	defer v.warnMu.Unlock()
	var next [vodWarningGroups][]string
	if cur := v.vodWarnings.Load(); cur != nil {
		next = *cur
	}
	next[g] = ws
	v.vodWarnings.Store(&next)
}

// warnings is what status reports as vod_warnings: every group, in order.
func (v *channelVOD) warnings() []string {
	w := v.vodWarnings.Load()
	if w == nil {
		return nil
	}
	return slices.Concat(w[:]...)
}

func (v *channelVOD) duration() time.Duration { return time.Duration(v.finalDuration.Load()) }

func (v *channelVOD) setDuration(d time.Duration) { v.finalDuration.Store(int64(d)) }

// enterVOD makes vodCI the index the channel serves and marks its ingest
// complete. It runs at most once per runtime, whether the channel got there
// through a transition or restarted in VOD; transitioned says which, because
// only a transition changes the mode. The index is stored before the mode
// changes, so a reader never sees VOD without the index that goes with it.
func (rt *channelRuntime) enterVOD(vodCI *index.ChannelIndex, transitioned bool) {
	v := rt.vod
	v.vodOnce.Do(func() {
		v.vodIndex.Store(vodCI)
		if transitioned {
			// Only the transition that claimed the channel moves it out of
			// transitioning, so a refusal here means that invariant broke.
			// The index is already stored and there is no earlier state to
			// return to, so it is reported rather than recovered from.
			if from, ok := rt.modes.Complete(); !ok {
				slog.Error("VOD transition completed but the channel was not transitioning",
					"channel", rt.ID, "mode", from)
			}
		}
		// The discovery total may never have been known — a restarted channel
		// does not keep it on disk — so the stored count stands in for it.
		snap := rt.Progress.Snapshot()
		if !snap.TotalKnown {
			rt.Progress.SetExpectedTotal(snap.SegmentsStored)
		}
		rt.Progress.MarkIngestComplete()
		close(v.vodDone)
	})
}

// recordPlaybackWarnings publishes in the channel status what the VOD it
// serves does not play of its source
// (presentation.Generator.VODPlaybackWarnings), and logs each line. An empty
// list clears what an earlier publication said.
func recordPlaybackWarnings(rt *channelRuntime, warnings []string) {
	for _, w := range warnings {
		slog.Warn("VOD does not play all of its source", "channel", rt.ID, "warning", w)
	}
	rt.vod.recordWarnings(playbackWarnings, warnings)
}

// logVODWarnings logs each of warnings as a VOD transition step that failed.
func logVODWarnings(rt *channelRuntime, warnings []string) {
	for _, w := range warnings {
		slog.Warn("VOD transition step failed", "channel", rt.ID, "warning", w)
	}
}

// recordVODWarnings logs warnings (logVODWarnings) and publishes them in the
// channel status as group g.
func recordVODWarnings(rt *channelRuntime, g vodWarningGroup, warnings []string) {
	logVODWarnings(rt, warnings)
	rt.vod.recordWarnings(g, warnings)
}

// recordCapture puts in the runtime what a says of the VOD: manifests as the
// manifest group of its warnings, a's playback warnings as theirs
// (recordPlaybackWarnings, which logs them), and the MPD a describes the VOD
// by, when it has one. It does not log manifests: publishVOD and restoreVOD
// do, each in its own words, before they call it.
func recordCapture(rt *channelRuntime, a vodArtifacts, manifests []string) {
	rt.vod.recordWarnings(manifestWarnings, manifests)
	recordPlaybackWarnings(rt, a.playbackWarnings)
	if a.originMPD != nil {
		rt.vod.setMPD(a.originMPD)
	}
}

// vodPublication is one of the ways a channel's VOD is published from disk.
// publishVOD runs the same sequence for each; the comments there mark the
// steps only some of them take.
type vodPublication int

const (
	// publishFirst is the VOD transition's: it checkpoints the media and the
	// source, commits the VOD configuration and moves the mode to VOD.
	publishFirst vodPublication = iota
	// publishRefetched publishes a VOD again once withheld segments were
	// fetched into it (fetchBack): it swaps in the index rebuilt with
	// them.
	publishRefetched
	// publishConverted saves a VOD's manifests again once a conversion made
	// an AdaptationSet clear (afterConversion). The segments it serves are
	// the same, so it keeps the index it serves rather than rebuild it.
	publishConverted
)

// publishVOD publishes rt's VOD from what is on disk, as kind says. It owns
// the order of the steps and the locks around them: the media gate, then
// configMu, then Manager.mu (read), then store.mu.
//
// It does not observe cancellation, so Stop joins a VOD being committed
// rather than leaving half of one behind. The one exception is the
// refetched kind's wait for the media gate, which ctx ends: then nothing
// happens and it reports vodAbandoned. The first publication's key
// checkpoint is bounded on its own (vodAsset.checkpointSource).
//
// The first publication reports its outcome as vodTransition does; a
// failed rebuild or capture, or a restored DASH VOD whose origin MPD cannot
// be read, leaves the channel VOD failed. A refetched or
// converted publication that fails leaves the VOD served before in place.
// whole reports that the VOD now serves what was published and its saved
// DASH manifests were all written, which is what lets the refetch drop the
// records of the segments it fetched.
func (m *Manager) publishVOD(ctx context.Context, rt *channelRuntime, kind vodPublication) (outcome vodOutcome, whole bool) {
	first := kind == publishFirst
	gate := context.Background()
	if kind == publishRefetched {
		gate = ctx
	}
	// A conversion of stored media waits until the artifacts are written, so
	// the rebuild and every artifact see each AdaptationSet whole.
	release, err := rt.media.hold(gate)
	if err != nil {
		return vodAbandoned, false
	}
	defer release()

	// The transition group, [first] only. Every exit below records it.
	var warnings []string
	if first {
		warnings = m.vod.checkpointMedia(rt)
		// A runtime restored VOD failed has no origin MPD: its retry reads
		// the one the first transition saved again, and fails as the
		// restore did while it is still missing (ADR-0012).
		if rt.restored {
			if err := m.vod.restoreOriginMPD(rt); err != nil {
				slog.Error("VOD retry failed", "channel", rt.ID, "err", err)
				recordVODWarnings(rt, transitionWarnings, append(warnings, "restore VOD: "+err.Error()))
				rt.modes.Fail()
				return vodFailed, false
			}
		}
	}

	vodCI := rt.VODIndex()
	if kind != publishConverted {
		vodCI, err = rebuildVODIndex(m.gwCfg.Store.DataDir, rt.ID, m.usage.Meter(rt.ID).Lost)
		if err != nil {
			if !first {
				// The VOD index already served stays: it is what was stored
				// before.
				slog.Warn("VOD not rebuilt after fetching withheld segments", "channel", rt.ID, "err", err)
				return vodFailed, false
			}
			slog.Error("VOD rebuild failed", "channel", rt.ID, "err", err)
			// Ingest is already stopped. Expose a retryable failure rather
			// than claiming live ingest or leaving a completed attempt
			// "transitioning". The checkpoint's warnings may explain the
			// failure, so keep them.
			recordVODWarnings(rt, transitionWarnings, warnings)
			rt.modes.Fail()
			return vodFailed, false
		}
		publishRebuiltVOD(vodCI, rt.description())
	}

	if first {
		// Before configMu: it may wait on a key server
		// (vodAsset.checkpointSource).
		warnings = append(warnings, m.vod.checkpointSource(rt, vodCI.Snapshot())...)
	}

	// A hot edit cannot change the configuration between manifest
	// generation, the store commit, and runtime publication. Stop never
	// acquires configMu.
	rt.configMu.Lock()
	a, err := m.vod.capture(rt, vodCI)
	if err != nil {
		rt.configMu.Unlock()
		switch kind {
		case publishFirst:
			slog.Error("VOD artifact capture failed", "channel", rt.ID, "err", err)
			recordVODWarnings(rt, transitionWarnings, warnings)
			rt.modes.Fail()
		case publishRefetched:
			slog.Warn("VOD not republished after fetching withheld segments", "channel", rt.ID, "err", err)
		case publishConverted:
			slog.Warn("VOD manifest not rewritten after conversion", "channel", rt.ID, "err", err)
		}
		return vodFailed, false
	}
	saveWarnings := a.persistDASHManifests()
	manifests := append(a.periodWarnings, saveWarnings...)
	var cb func(channelID string)
	if first {
		m.mu.RLock()
		cb = m.onVODReady
		m.mu.RUnlock()
		// Merge under the store's lock rather than Get+Put: an operator can
		// be saving an edit to this same channel right now, and a plain
		// read-modify-write would silently drop whichever side lost.
		merged, syncErr, saveErr := m.store.update(rt.ID, func(c *Config) { c.IsVOD = true })
		if saveErr != nil {
			warnings = append(warnings, fmt.Sprintf("persist VOD state: %v", saveErr))
		} else {
			// The rename happened, so the new config is committed even when
			// its directory sync failed.
			rt.setConfig(merged)
			if syncErr != nil {
				warnings = append(warnings, fmt.Sprintf("sync VOD state: %v", syncErr))
			}
		}
	}
	switch kind {
	case publishFirst:
		recordVODWarnings(rt, transitionWarnings, warnings)
		logVODWarnings(rt, manifests)
	case publishRefetched:
		for _, w := range manifests {
			slog.Warn("VOD republished after fetching withheld segments: "+w, "channel", rt.ID)
		}
	case publishConverted:
		for _, w := range manifests {
			slog.Warn("VOD republished after conversion: "+w, "channel", rt.ID)
		}
	}
	recordCapture(rt, a, manifests)
	switch kind {
	case publishFirst:
		rt.enterVOD(vodCI, true)
	case publishRefetched:
		rt.vod.setIndex(vodCI)
		stored := storedSegments(vodCI)
		rt.Progress.SeedStored(stored)
		// enterVOD may have taken the stored count as the total, so the
		// segments fetched since must raise it. The largest value wins, so a
		// total the source declared is untouched unless it was below what is
		// stored.
		rt.Progress.SetExpectedTotal(stored)
	}
	rt.configMu.Unlock()

	if first {
		slog.Info("channel VOD ready", "id", rt.ID)
		// A runtime restored VOD failed had no MPD to list its
		// representations by, so its converter converted nothing; it lists
		// them now.
		if rt.restored && rt.decrypt != nil {
			rt.decrypt.Reconsider()
		}
	}

	// Optional artifacts use the same capture, but cannot revoke durable
	// VOD. They remain inside the counted goroutine that publishes, so Stop
	// also joins their writes.
	a.writeOptional()
	if cb != nil {
		rt.wg.Add(1)
		go func() { defer rt.wg.Done(); cb(rt.ID) }()
	}
	return vodCompleted, len(saveWarnings) == 0
}

// restoreVOD brings rt back up in VOD from what its transition persisted,
// without a new transition, and returns the mode the runtime starts in. It
// calls, in this order: restoreOriginMPD; publishRebuiltVOD on the index
// restored from disk, with the channel's description; when restoreOriginMPD
// returned no error, vodAsset.capture on that index, which publishVOD calls
// too; and when capture returned none either, vodAsset.unplacedWarnings, whose
// lines it records as the transition group, then recordCapture with capture's
// result and enterVOD. It does not call the capture's persistDASHManifests or
// writeOptional. An HLS channel's description comes back with its watcher
// (hlsingest.NewWatcher).
//
// A DASH channel whose saved origin MPD cannot be read has nothing to
// describe its stored media from: it starts VOD failed, with the reason as
// its VOD warning, for an operator to retry (ADR-0012). Its index is published
// all the same, by media type alone. An error from capture takes the branch
// an error from restoreOriginMPD takes.
func (m *Manager) restoreVOD(rt *channelRuntime) ChannelMode {
	err := m.vod.restoreOriginMPD(rt)
	publishRebuiltVOD(rt.liveIndex, rt.description())
	var a vodArtifacts
	if err == nil {
		a, err = m.vod.capture(rt, rt.liveIndex)
	}
	if err != nil {
		recordVODWarnings(rt, transitionWarnings, []string{"restore VOD: " + err.Error()})
		slog.Warn("channel restored VOD failed", "id", rt.ID, "err", err)
		return ModeVODFailed
	}
	rt.vod.recordWarnings(transitionWarnings, m.vod.unplacedWarnings(rt))
	for _, w := range a.periodWarnings {
		slog.Warn("VOD restore: "+w, "channel", rt.ID)
	}
	recordCapture(rt, a, a.periodWarnings)
	// A restored VOD channel is complete by definition: nothing further will
	// be ingested, and what is on disk is the whole asset. Saying so lets the
	// admin page render "finished" rather than an empty progress bar.
	rt.enterVOD(rt.liveIndex, false)

	slog.Info("channel restored in VOD mode", "id", rt.ID)
	return ModeVOD
}
