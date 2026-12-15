// A channel's playback lifetime. Shaka and the media element are the production
// media adapter; tests supply the same operations with controlled completions.
// The page receives events, not recovery flags, and never schedules media work.
import { createQuality } from './quality.mjs';
import { menuModel, trackNames, matchText, matchTier, wantOf, audioKeys, parsePreference, serialisePreference } from './tracks.mjs';
import { atLiveEdge } from './timeline.mjs';
import { createStandstill } from './standstill.mjs';

const LIVE_STREAMING_CFG = {
  bufferingGoal: 90, rebufferingGoal: 2, bufferBehind: 90,
  stallEnabled: true, stallThreshold: 1, stallSkip: 0.1,
  liveSync: {
    enabled: true, targetLatency: 5, targetLatencyTolerance: 1,
    maxPlaybackRate: 1.1, minPlaybackRate: 0.9,
  },
};
const VOD_STREAMING_CFG = {
  bufferingGoal: 30, rebufferingGoal: 10, liveSync: { enabled: false },
};
// An audio that stops further than this before the next of it, or before the
// end of the VOD, has run out there. It is how much a VOD waits to have ahead,
// so a shorter rest does not hold it.
const AUDIO_OVER_S = VOD_STREAMING_CFG.rebufferingGoal;
// What a VOD waits to have ahead on such an audio. Not 0: that turns Shaka's
// buffering control off, and one already holding playback never lets go.
const AUDIO_OVER_REBUFFER_S = 0.5;
// How long the playhead stands at such an end before the viewer is told.
const AUDIO_OVER_AFTER_MS = 2000;
const STALL_RECOVERY_MSG = '播放卡住，正在嘗試恢復…';
const LOAD_FAILED_MSG = '影片載入失敗，請稍後再試。';
const NO_DRM_MSG = '這個瀏覽器不支援這個頻道的內容保護（DRM），請換一個瀏覽器或裝置。';
const LICENSE_FAILED_MSG = '無法取得播放授權，請稍後再試。';
// Also what the page says when its own health request fails the same two ways.
export const NO_ANSWER_MSG = '連不上伺服器，請檢查網路後再試。';
export const BAD_ANSWER_MSG = '伺服器暫時無法回應，請稍後再試。';
const AV_RESYNC_DEFER_MS = 400;
const disposedError = new Error('Playback disposed');

// What source() throws when there is nothing to load and its message already
// says so in the viewer's words, with detail as the small print. Any other
// failure of the first load is worded by loadFailure, with the error itself as
// the small print.
export class SourceUnavailable extends Error {
  constructor(message, detail = '') {
    super(message);
    this.detail = detail;
  }
}

// Shaka's error categories and codes, as shaka.util.Error carries them.
const SHAKA_MANIFEST = 0; // the request type of a manifest or a playlist
const SHAKA_NETWORK = 1;
const SHAKA_DRM = 6;
const SHAKA_BAD_HTTP_STATUS = 1001;
const SHAKA_HTTP_ERROR = 1002;
const SHAKA_TIMEOUT = 1003;
// The DRM failures a retry cannot fix: the browser has no key system the
// channel uses, or the page was given no licence server for it.
const SHAKA_UNPLAYABLE_DRM = new Set([6000, 6001, 6002, 6012]);

// What a failed load tells the viewer: the sentence, and whether reloading the
// page could help. A browser that can never play the channel's DRM is not
// offered a retry.
export function loadFailure(err) {
  if (err?.category === SHAKA_DRM) {
    return SHAKA_UNPLAYABLE_DRM.has(err.code)
      ? { message: NO_DRM_MSG, retry: false }
      : { message: LICENSE_FAILED_MSG, retry: true };
  }
  if (err?.category === SHAKA_NETWORK) {
    if (err.code === SHAKA_HTTP_ERROR || err.code === SHAKA_TIMEOUT) return { message: NO_ANSWER_MSG, retry: true };
    if (err.code === SHAKA_BAD_HTTP_STATUS) return { message: BAD_ANSWER_MSG, retry: true };
  }
  return { message: LOAD_FAILED_MSG, retry: true };
}

// source resolves {manifestURL, drmServers}. context reports presentation-only
// facts (dragging and whether the video is hidden, including PiP). clock is an
// internal seam for tests; its defaults are the browser clock. quality says
// where the Quality preference is saved ({ storage, key }, see quality.mjs); it
// reaches the page as 'quality' events carrying a finished view of the menu.
// tracks says where the Track preference is saved, the same way; the tracks
// menu reaches the page as 'tracks' events (see tracks.mjs).
export function createPlayback({ player, video, source, onEvent,
  quality: qualityOptions = { storage: null, key: '' },
  tracks: tracksOptions = { storage: null, key: '' },
  context = { dragging: () => false, hidden: () => false },
  clock = {
    now: () => Date.now(),
    setTimeout: (fn, delay) => setTimeout(fn, delay),
    clearTimeout: id => clearTimeout(id),
    setInterval: (fn, delay) => setInterval(fn, delay),
    clearInterval: id => clearInterval(id),
  },
}) {
  let disposed = false;
  let starting = false;
  let reconnecting = false;
  let reloads = 0; // how many were begun: the last one begun is in charge
  let live = false;
  let ready = false;
  let failed = false;
  let retryingLoad = false;
  let startPromise = null;
  let sourceInfo = null;
  let recoveryTimer = null;
  let recoveryAttempts = 0;
  let progressTimer = null;
  let resyncTimer = null;
  let resyncNudgeTimer = null;
  let resyncPending = false;
  let initialResyncCleanup = null;
  // What the video and Shaka report, for the spinner. Whether playback is
  // stuck is standstill's to say.
  let waiting = false;
  let mediaWaiting = false;
  let buffering = false;
  let lastPlaybackTime = 0;
  // toEdge: recovery took a stuck live session to the live edge. Nothing came
  // there, so it is reloaded next, still at the edge, however far behind the
  // playhead has fallen since.
  let toEdge = false;
  // ranOut: where the playhead stood when the live stream listed nothing
  // more, and where that list ended.
  let ranOut = null;
  // loaded is false from the start of an unload to the end of the next load:
  // Shaka answers isLive() with false then, which says nothing of the channel.
  let loaded = false;
  // turnedVOD: the channel became a VOD under a session loaded while it was
  // live. The VOD may start at another time than the live stream did, so no
  // position of that session can be taken over to it. Once what the session
  // has runs out, liveEnded says so and nothing more is tried; the VOD is
  // loaded when the viewer asks for it (watchFromStart).
  let turnedVOD = false;
  let liveEnded = false;
  // audioOver: a VOD stands still because the audio the viewer chose has run
  // out. Another one plays on from there. waitsFor is the rebufferingGoal in
  // force for a VOD.
  let audioOver = false;
  let waitsFor = VOD_STREAMING_CFG.rebufferingGoal;
  const standstill = createStandstill({
    video, held: () => context.dragging(), now: () => clock.now(), onPlaysOn: () => { toEdge = false; },
  });
  const timeouts = new Set();
  const intervals = new Set();
  const sleeps = new Map();
  const listeners = new Set();
  const quality = createQuality({ player, ...qualityOptions });
  // The viewer's subtitle choice. It is kept here as well as in storage, so a
  // storage that fails still lets it live through a recovery. textReady is
  // true from the end of a load to the start of the next unload: Shaka starts
  // every load with the text off, so the choice is applied once, after it.
  let textPref = readStoredPreference();
  let textReady = false;
  let priming = false;
  // A track the C key turned on because the remembered language is not on this
  // channel: it plays for this visit only and is never written to storage.
  let borrowedText = null;
  // The viewer's audio choice, kept here for the same reason. audioReady is
  // the same window as textReady: Shaka starts every load on the stream's own
  // audio unless told a language, so it is told before the load (preferAudio)
  // and corrected, by role, after it. Nothing is told when nothing is chosen.
  let audioPref = readStoredPreference().audio || null;
  let audioReady = false;
  let selectingAudio = false;
  // Shaka 5.3.7 gives an HLS VOD the length of the shorter of the video and the
  // audio it loads first, for as long as it is loaded. ownAudioFirst: the
  // remembered audio would cut this one, so a load starts on the stream's own
  // and the choice follows after it. ownAudioTried says that was tried for this
  // choice. longestPlaylist is how many seconds the longest media playlist of
  // the load under way lists.
  let ownAudioFirst = false;
  let ownAudioTried = false;
  let longestPlaylist = 0;

  function emit(type, detail = {}) {
    if (!disposed) onEvent({ type, ...detail });
  }
  function state() {
    return {
      live, ready, liveEnded,
      audioOver: !disposed && audioOver && !video.paused,
      busy: !disposed && !failed && !!(mediaWaiting || buffering || waiting)
        && !video.paused && !video.ended && !context.dragging(),
      // loading: nothing can play yet, because the first load or a reload is
      // under way. retrying: a load attempt failed and another one follows.
      loading: !disposed && !failed && ((starting && !ready) || reconnecting),
      retrying: !disposed && retryingLoad,
    };
  }
  function publishState() { emit('state', { state: state() }); }
  function readStoredPreference() {
    try { return parsePreference(tracksOptions.storage.getItem(tracksOptions.key)); } catch (_) { return {}; }
  }
  function saveTextPreference() {
    if (!tracksOptions.storage) return;
    try {
      // What another tab or a later piece saved besides the text stays.
      const saved = readStoredPreference();
      const next = { ...saved, text: textPref.text, textOn: textPref.textOn };
      tracksOptions.storage.setItem(tracksOptions.key, serialisePreference(next));
    } catch (_) {}
  }
  function saveAudioPreference() {
    if (!tracksOptions.storage) return;
    try {
      tracksOptions.storage.setItem(tracksOptions.key, serialisePreference({ ...readStoredPreference(), audio: audioPref }));
    } catch (_) {}
  }
  function readAudioTracks() {
    try {
      return player.getAudioTracks();
    } catch (err) {
      console.warn('[audio tracks failed]', err);
      return null;
    }
  }
  // Tells Shaka the language and role to start on at the next load. Shaka
  // falls back to the stream's own audio when a role is not on the channel
  // (an HLS stream has none), so the language alone follows as a second choice.
  function preferAudio() {
    if (!audioPref || audioPref.language.trim().toLowerCase() === 'und') return;
    const { language, role } = audioPref;
    try {
      player.configure({ preferredAudio: role ? [{ language, role }, { language }] : [{ language }] });
    } catch (err) {
      console.warn('[audio preference failed]', err);
    }
  }
  function readPlaylist(type, response) {
    if (type !== SHAKA_MANIFEST) return;
    let seconds = 0;
    for (const [, length] of new TextDecoder().decode(response.data).matchAll(/^#EXTINF:([\d.]+)/gm)) seconds += Number(length);
    longestPlaylist = Math.max(longestPlaylist, seconds);
  }
  function vodEnd() { return player.seekRange().end; }
  // Loads the source with the remembered audio. An HLS VOD which that one cuts
  // short is loaded again with the stream's own audio first, unless that cuts
  // it shorter still.
  async function loadSource(startTime) {
    longestPlaylist = 0;
    if (ownAudioFirst) player.configure({ preferredAudio: [] });
    else preferAudio();
    await loadWithRetry(startTime);
    if (!audioPref || ownAudioTried || playerIsLive()) return;
    const end = vodEnd();
    if (longestPlaylist - end <= AUDIO_OVER_S) return;
    ownAudioFirst = ownAudioTried = true;
    await loadSource(startTime);
    if (vodEnd() >= end) return;
    ownAudioFirst = false;
    await loadSource(startTime);
  }
  function selectAudio(track) {
    if (track.active) return;
    selectingAudio = true;
    try {
      player.selectAudioTrack(track);
    } catch (err) {
      console.warn('[audio select failed]', err);
    } finally {
      selectingAudio = false;
    }
  }
  // Brings the playing audio to what the viewer chose: the track their choice
  // means on these tracks. A channel without it keeps Shaka's own pick, and
  // so does one that already plays a track the choice means equally.
  function applyAudio() {
    if (!audioReady || disposed || selectingAudio || !audioPref) return;
    const audio = readAudioTracks();
    if (!audio || audio.length < 2) return;
    const tier = matchTier(audio, audioPref);
    if (tier.length && !tier.some(t => t.active)) selectAudio(tier[0]);
  }
  function audioLoaded() {
    audioReady = true;
    applyAudio();
  }
  function readTextTracks() {
    try {
      return player.getTextTracks();
    } catch (err) {
      console.warn('[text tracks failed]', err);
      return null;
    }
  }
  function publishTracks() {
    const text = readTextTracks();
    if (text) emit('tracks', { view: menuModel({ text, audio: readAudioTracks() || [] }) });
  }
  // Brings Shaka's selection to what the viewer chose: the track their choice
  // means on these tracks, or off when it means none (also for no choice at
  // all). It selects only when the two differ.
  function wantedText(text) {
    const want = textPref.text;
    const remembered = want && want !== 'off' ? matchText(text, want) : null;
    return remembered || (borrowedText ? matchText(text, borrowedText) : null);
  }
  function applyText() {
    if (!textReady || disposed || priming) return;
    const text = readTextTracks();
    if (!text) return;
    const wanted = wantedText(text);
    const current = text.find(t => t.active) || null;
    if ((wanted?.id ?? null) === (current?.id ?? null)) return;
    try {
      player.selectTextTrack(wanted);
    } catch (err) {
      console.warn('[text select failed]', err);
    }
  }
  // Shaka 5.3.7 streams HLS text only if a text track was on when the load
  // began; one chosen later gets no cues at all. So a load that ends with the
  // text off turns the first track on and off again in the same tick, which
  // draws nothing and lets any track be chosen later.
  function primeText(text) {
    priming = true;
    try {
      player.selectTextTrack(text[0]);
      player.selectTextTrack(null);
    } catch (err) {
      console.warn('[text prime failed]', err);
    } finally {
      priming = false;
    }
  }
  function textLoaded() {
    textReady = true;
    const text = readTextTracks();
    if (text && text.length && !wantedText(text) && !text.some(t => t.active)) primeText(text);
    applyText();
    publishTracks();
  }
  function publishQuality() {
    const view = quality.view();
    if (view) emit('quality', { view });
  }
  function checkAlive() { if (disposed) throw disposedError; }
  function after(fn, delay) {
    if (disposed) return null;
    const id = clock.setTimeout(() => {
      timeouts.delete(id);
      if (!disposed) return fn();
    }, delay);
    timeouts.add(id);
    return id;
  }
  function cancelTimeout(id) {
    if (id === null) return;
    clock.clearTimeout(id);
    timeouts.delete(id);
  }
  function every(fn, delay) {
    if (disposed) return null;
    const id = clock.setInterval(() => { if (!disposed) fn(); }, delay);
    intervals.add(id);
    return id;
  }
  function cancelInterval(id) {
    if (id === null) return;
    clock.clearInterval(id);
    intervals.delete(id);
  }
  function sleep(delay) {
    return new Promise(resolve => {
      const id = after(() => { sleeps.delete(id); resolve(); }, delay);
      sleeps.set(id, resolve);
    });
  }
  function listen(target, type, fn, options) {
    const remove = () => {
      target.removeEventListener(type, guarded, options);
      listeners.delete(remove);
    };
    const guarded = event => {
      if (options?.once) remove();
      if (!disposed) fn(event);
    };
    target.addEventListener(type, guarded, options);
    listeners.add(remove);
    return remove;
  }

  // startTime goes to load itself. Seeking only after load loses to Shaka's
  // metadata-time start position and makes VOD recovery restart at zero.
  async function loadWithRetry(startTime = null) {
    const start = startTime !== null && Number.isFinite(startTime) ? Math.max(0, startTime) : undefined;
    let delay = 1000;
    for (let i = 0; i < 5; i++) {
      checkAlive();
      try {
        await player.load(sourceInfo.manifestURL, start);
        checkAlive();
        retryingLoad = false;
        return;
      } catch (err) {
        checkAlive();
        retryingLoad = i < 4;
        if (i === 4) throw err;
        publishState();
        console.warn(`[shaka load retry ${i + 1}/5]`, err.message || err);
        await sleep(delay);
        checkAlive();
        delay = Math.min(delay * 2, 15000);
      }
    }
  }
  function clearRecovery() {
    cancelTimeout(recoveryTimer);
    recoveryTimer = null;
  }
  function resetRecovery() { clearRecovery(); recoveryAttempts = 0; }
  function clearWaiting() {
    waiting = false;
    mediaWaiting = false;
    publishState();
  }
  function clearBusy() { buffering = false; clearWaiting(); }
  function fail(message, detail = '', retry = true) {
    failed = true;
    buffering = false;
    clearWaiting();
    resetRecovery();
    emit('error', { message, detail, retry });
  }
  function markWaiting() {
    standstill.look();
    if (!video.paused && !context.dragging() && !reconnecting) waiting = true;
    publishState();
  }
  function playbackReady() { clearBusy(); scheduleResyncNudge(); }

  function playerIsLive() {
    try { return player.isLive(); } catch (_) { return live; }
  }
  // Notices that the channel went from live to VOD, and applies the mode.
  function syncMode() {
    if (!loaded) return;
    const nowLive = playerIsLive();
    if (nowLive === live) return;
    if (live) { turnedVOD = true; standstill.reset(); }
    live = nowLive;
    applyMode();
  }
  // The live stream has nothing more to play.
  function finishLive() {
    if (liveEnded || disposed) return;
    liveEnded = true;
    resetRecovery();
    if (!video.paused) video.pause();
    clearBusy();
  }
  // Whether playback that stopped is at the end of a live stream, which is
  // then said: that session is never reloaded.
  function endsLive() {
    syncMode();
    if (turnedVOD) finishLive();
    return liveEnded;
  }
  // The viewer went back, or played on: the end is not shown until it is
  // reached again.
  function leaveLiveEnd() {
    if (!liveEnded) return;
    liveEnded = false;
    standstill.reset();
    publishState();
  }
  // Where the playing audio of a VOD runs out, or null: where what is buffered
  // of it ends, when its next segment is far off or there is none. The end
  // Shaka gives a segment counts only when nothing is buffered (beyond the end
  // of an HLS audio): it stretches the last one of a DASH Period to its end.
  function audioEnd() {
    if (live || !loaded || turnedVOD) return null;
    try {
      if (player.getAudioTracks().length < 2) return null;
      const { id } = player.getVariantTracks().find(t => t.active);
      const segments = player.getManifest().variants.find(v => v.id === id).audio.segmentIndex;
      const at = video.currentTime;
      let end = player.getBufferedInfo().audio.findLast(r => r.start <= at)?.end ?? null;
      const buffered = end !== null;
      let next = video.duration;
      for (const segment of segments) {
        const start = segment.getStartTime();
        if (buffered ? start >= end - 0.1 : start > at) { next = start; break; }
        if (!buffered) end = segment.getEndTime();
      }
      return end !== null && next - end > AUDIO_OVER_S ? end : null;
    } catch (_) { return null; }
  }
  // A VOD waits for 10 s ahead before it plays on, which an audio that runs
  // out sooner never has: it would stop that much before its end. Such a one
  // is played with what there is, and at its end the viewer is told.
  function watchAudioEnd() {
    const end = audioEnd();
    const goal = end === null ? VOD_STREAMING_CFG.rebufferingGoal : AUDIO_OVER_REBUFFER_S;
    if (!live && loaded && goal !== waitsFor) {
      waitsFor = goal;
      player.configure({ streaming: { rebufferingGoal: goal } });
    }
    const over = end !== null && video.currentTime >= end - 1 && standstill.look() >= AUDIO_OVER_AFTER_MS;
    if (over !== audioOver) { audioOver = over; publishState(); }
  }
  function leaveAudioEnd() {
    if (!audioOver) return;
    audioOver = false;
    publishState();
  }
  function liveSeekTarget(target) {
    const sr = player.seekRange();
    const edgeGuard = Math.min(0.5, Math.max(0.1, sr.end - sr.start));
    return Math.max(sr.start, Math.min(Math.max(sr.start, sr.end - edgeGuard), target));
  }
  function syncLiveRate() {
    if (!live || disposed) return;
    try {
      const active = atLiveEdge(player.seekRange().end - video.currentTime);
      player.configure({ streaming: { liveSync: active
        ? { maxPlaybackRate: 1.1, minPlaybackRate: 0.9 }
        : { maxPlaybackRate: 1.0, minPlaybackRate: 1.0 } } });
    } catch (_) {}
  }
  // Absolute media time. All user seeks clear waiting and apply the same Live
  // guard and rate rule as recovery, including progress dragging.
  function seek(target) {
    if (disposed) return;
    clearWaiting();
    standstill.reset();
    toEdge = false;
    leaveAudioEnd();
    if (target < video.currentTime) leaveLiveEnd();
    if (live) video.currentTime = liveSeekTarget(target);
    else {
      const duration = Number.isFinite(video.duration) ? video.duration : 0;
      video.currentTime = Math.max(0, Math.min(duration, target));
    }
    syncLiveRate();
  }
  // What can be played, where playback is and how far it is buffered, in media
  // seconds (see timeline.mjs); null when that cannot be said.
  function timeline() {
    if (disposed) return null;
    let start = 0, end = 0;
    try {
      if (live) ({ start, end } = player.seekRange());
      else if (Number.isFinite(video.duration)) end = video.duration;
    } catch (_) { return null; }
    let bufferedEnd = null;
    try {
      const buffered = video.buffered;
      if (buffered.length > 0) bufferedEnd = buffered.end(buffered.length - 1);
    } catch (_) {}
    return { live, start, end, position: video.currentTime, bufferedEnd };
  }
  function recoveryOptions() {
    const base = { showAutoplayHint: true, resumePlayback: !video.paused && !video.ended };
    if (!playerIsLive()) return { ...base, preserveTime: video.currentTime };
    try {
      const sr = player.seekRange();
      const behind = sr.end - video.currentTime;
      if (!toEdge && video.currentTime >= sr.start && video.currentTime <= sr.end && !atLiveEdge(behind)) {
        return { ...base, preserveTime: video.currentTime };
      }
    } catch (_) {}
    return { ...base, seekToLiveEdge: true };
  }

  function stopLiveTimers() {
    cancelInterval(progressTimer); progressTimer = null;
    cancelInterval(resyncTimer); resyncTimer = null;
    cancelTimeout(resyncNudgeTimer); resyncNudgeTimer = null;
    resyncPending = false;
  }
  function applyMode() {
    player.configure({ streaming: live ? LIVE_STREAMING_CFG : VOD_STREAMING_CFG });
    waitsFor = VOD_STREAMING_CFG.rebufferingGoal;
    stopLiveTimers();
    if (live) {
      progressTimer = every(() => emit('progress'), 1000);
      resyncTimer = every(() => {
        resyncPending = true;
        if (context.hidden()) scheduleResyncNudge(0);
      }, 5 * 60 * 1000);
    }
    publishState();
  }
  function nudgeForResync() {
    if (!live || video.paused || video.seeking || context.dragging() || reconnecting || waiting) return false;
    // HAVE_FUTURE_DATA, without requiring a browser global in the media seam.
    if (video.readyState < 3) return false;
    try {
      const sr = player.seekRange();
      if (video.currentTime < sr.start || video.currentTime > sr.end) return false;
      const safeEnd = Math.max(sr.start, sr.end - 0.1);
      const target = Math.max(sr.start, Math.min(safeEnd, video.currentTime + 0.001));
      if (target <= video.currentTime) return false;
      video.currentTime = target;
      return true;
    } catch (err) {
      console.warn('[av resync nudge failed]', err);
      return false;
    }
  }
  function scheduleResyncNudge(delay = AV_RESYNC_DEFER_MS, force = false) {
    if (!force && !resyncPending) return;
    cancelTimeout(resyncNudgeTimer);
    resyncNudgeTimer = after(() => {
      resyncNudgeTimer = null;
      if (!force && !resyncPending) return;
      if (nudgeForResync()) resyncPending = false;
    }, delay);
  }
  function clearInitialResync() {
    if (initialResyncCleanup) initialResyncCleanup();
    initialResyncCleanup = null;
  }
  function scheduleInitialResync() {
    clearInitialResync();
    let timeout = null;
    const remove = listen(video, 'playing', () => {
      timeout = after(() => {
        initialResyncCleanup = null;
        scheduleResyncNudge(0, true);
      }, AV_RESYNC_DEFER_MS);
    }, { once: true });
    initialResyncCleanup = () => { remove(); cancelTimeout(timeout); };
  }

  async function play(showHint = true) {
    if (disposed) return { ok: false, blocked: false };
    try {
      await video.play();
      checkAlive();
      emit('autoplay', { started: true });
      return { ok: true, blocked: false };
    } catch (err) {
      if (disposed) return { ok: false, blocked: false };
      const blocked = err && err.name === 'NotAllowedError';
      clearWaiting();
      if (blocked && showHint && !video.muted) {
        video.muted = true;
        try {
          await video.play();
          checkAlive();
          emit('autoplay', { started: true, muted: true });
          return { ok: true, blocked: false };
        } catch (_) {
          if (disposed) return { ok: false, blocked: false };
          video.muted = false;
        }
      }
      emit('autoplay', { started: false, blocked: !!(blocked && showHint) });
      console.warn('[autoplay failed]', err);
      return { ok: false, blocked, err };
    }
  }
  async function reconnect(opts) {
    if (reconnecting || disposed) return false;
    const { preserveTime = null, seekToLiveEdge = false, showAutoplayHint = false, resumePlayback = true } = opts;
    const wasLive = live;
    reconnecting = true;
    const mine = ++reloads;
    loaded = false;
    textReady = false;
    audioReady = false;
    quality.unloaded();
    failed = false;
    publishState();
    emit('recovering');
    try {
      try { await player.unload(); } catch (_) {}
      checkAlive();
      // The source is read again: a live channel that became protected
      // reports its DRM systems only from then on.
      sourceInfo = await source();
      checkAlive();
      player.configure({ drm: { servers: sourceInfo.drmServers } });
      await loadSource(preserveTime);
      checkAlive();
      loaded = true;
      live = playerIsLive();
      applyMode();
      audioLoaded();
      quality.loaded(false);
      publishQuality();
      textLoaded();
      emit('loaded', { initial: false });
      standstill.restart();
      if (wasLive && !live) {
        // What is loaded is the VOD: if the viewer plays it, it is one like
        // any other.
        finishLive();
        emit('pause');
        return true;
      }
      if (live && seekToLiveEdge) {
        if (typeof player.goToLive === 'function') player.goToLive();
        else video.currentTime = liveSeekTarget(player.seekRange().end);
        syncLiveRate();
      } else if (preserveTime !== null && Number.isFinite(preserveTime)) {
        try {
          if (live) { video.currentTime = liveSeekTarget(preserveTime); syncLiveRate(); }
          else {
            const duration = Number.isFinite(video.duration) ? video.duration : preserveTime;
            video.currentTime = Math.max(0, Math.min(duration, preserveTime));
          }
        } catch (err) { console.warn('[restore position failed]', err); }
      }
      if (live) scheduleInitialResync();
      clearWaiting();
      if (resumePlayback) {
        // Where there is nothing to play yet, play() is only settled once
        // there is, or by the next reload.
        reconnecting = false;
        publishState();
        const starts = play(showAutoplayHint);
        markWaiting();
        const autoplay = await starts;
        checkAlive();
        if (mine !== reloads) return true;
        if (!autoplay.ok && !autoplay.blocked) return false;
      } else emit('pause');
      resetRecovery();
      return true;
    } catch (err) {
      if (!disposed) console.error('[reconnect failed]', err);
      return false;
    } finally {
      if (mine === reloads) reconnecting = false;
      publishState();
    }
  }
  function scheduleRecovery(opts = recoveryOptions(), message = STALL_RECOVERY_MSG, immediate = false) {
    if (disposed || reconnecting || recoveryTimer !== null || endsLive()) return;
    const attempt = recoveryAttempts + 1;
    if (attempt > 6) { fail('播放中斷，重試後仍然無法恢復。請檢查網路，或稍後再試。'); return; }
    recoveryAttempts = attempt;
    const delay = immediate && attempt === 1 ? 0 : Math.min(1000 * 2 ** (attempt - 1), 30000);
    if (message) emit('toast', {
      message: delay > 0 ? `${message} ${Math.ceil(delay / 1000)} 秒後重試…` : message,
      duration: Math.max(1600, Math.min(delay, 2800)),
    });
    recoveryTimer = after(async () => {
      recoveryTimer = null;
      // The channel can have turned VOD during the delay.
      if (endsLive()) return;
      // The first unload pauses the element itself. Read user intent before
      // that unload, then retain it for every retry of this recovery attempt.
      if (attempt === 1) opts = { ...opts, resumePlayback: !video.paused && !video.ended };
      const ok = await reconnect(opts);
      if (!ok) scheduleRecovery(opts, message);
    }, delay);
  }
  function handleError(detail) {
    if (starting) return;
    // Shaka Error.Severity.CRITICAL is 2; the media adapter forwards its error.
    if (detail.severity !== 2) { console.warn('[shaka recoverable]', detail); return; }
    console.error('[shaka critical]', detail);
    scheduleRecovery(recoveryOptions(), '播放發生錯誤，正在重試…');
  }
  // Where the end of what a live stream lists is, when all of it is buffered
  // at the playhead or lies before it; null when there is more, and for a VOD.
  function listedOut() {
    if (!live) return null;
    try {
      const { id } = player.getVariantTracks().find(t => t.active);
      const variant = player.getManifest().variants.find(v => v.id === id);
      const buffered = player.getBufferedInfo();
      for (const type of ['video', 'audio']) {
        if (!variant[type]) continue;
        let end = null;
        for (const segment of variant[type].segmentIndex) end = segment.getEndTime();
        const has = buffered[type].findLast(r => r.start <= video.currentTime)?.end ?? 0;
        if (end !== null && end <= Math.max(has, video.currentTime) + 0.5) return end;
      }
    } catch (_) {}
    return null;
  }
  // Whether playback that stands still has only to wait: the source of a live
  // stream has stopped. A reload would play the last seconds again and stop
  // at the same place, and Shaka plays on by itself once there is more. Not
  // so when more came and playback still stands where it was: it is beyond
  // what the source makes.
  function waitsForSource() {
    const end = listedOut(), at = video.currentTime;
    if (end === null || (ranOut?.at === at && ranOut.end < end)) return false;
    ranOut = { at, end };
    standstill.restart();
    markWaiting();
    return true;
  }
  function recoverStall() {
    // At its very end a VOD has nothing more to bring.
    if (!live && video.duration - video.currentTime < 0.5) return;
    const opts = recoveryOptions();
    if (opts.seekToLiveEdge && !toEdge) {
      toEdge = true;
      if (jumpToLiveEdge()) return;
    }
    standstill.reloading();
    resetRecovery(); // the last load succeeded
    scheduleRecovery(opts, STALL_RECOVERY_MSG, true);
  }
  // Whether there was an edge to go to.
  function jumpToLiveEdge() {
    try {
      const target = liveSeekTarget(player.seekRange().end);
      if (Math.abs(video.currentTime - target) <= 0.25) return false;
      video.currentTime = target;
    } catch (_) { return false; }
    syncLiveRate();
    markWaiting();
    return true;
  }
  function installListeners() {
    player.getNetworkingEngine().registerResponseFilter(readPlaylist);
    listen(player, 'error', e => handleError(e.detail));
    listen(player, 'manifestparsed', () => player.configure({ streaming: playerIsLive() ? LIVE_STREAMING_CFG : VOD_STREAMING_CFG }));
    listen(player, 'buffering', e => {
      buffering = !!(e.buffering ?? e.detail?.buffering);
      if (buffering) markWaiting();
      else { if (!mediaWaiting) waiting = false; publishState(); }
    });
    listen(player, 'trackschanged', () => { applyAudio(); quality.tracksChanged(); publishQuality(); applyText(); publishTracks(); });
    listen(player, 'textchanged', publishTracks);
    listen(player, 'audiotrackschanged', () => { applyAudio(); publishTracks(); });
    listen(player, 'variantchanged', () => { leaveAudioEnd(); publishTracks(); });
    for (const type of ['adaptation', 'variantchanged']) listen(player, type, publishQuality);
    listen(video, 'waiting', () => { mediaWaiting = true; markWaiting(); });
    listen(video, 'stalled', () => { mediaWaiting = true; markWaiting(); });
    for (const type of ['playing', 'canplay', 'seeked']) listen(video, type, playbackReady);
    listen(video, 'play', () => { leaveLiveEnd(); publishState(); emit('play'); });
    listen(video, 'pause', () => { clearBusy(); emit('pause'); });
    listen(video, 'ended', () => { clearBusy(); endsLive(); });
    listen(video, 'timeupdate', () => {
      if (!video.paused && !video.seeking && video.currentTime > lastPlaybackTime + 0.05) clearBusy();
      lastPlaybackTime = video.currentTime;
      emit('progress');
    });
  }
  async function begin() {
    starting = true;
    publishState();
    try {
      await player.attach(video);
      checkAlive();
      sourceInfo = await source();
      checkAlive();
      player.configure({ drm: { servers: sourceInfo.drmServers }, streaming: { bufferingGoal: 30, rebufferingGoal: 10 } });
      installListeners();
      await loadSource();
      checkAlive();
      ready = true;
      loaded = true;
      live = playerIsLive();
      applyMode();
      audioLoaded();
      quality.loaded(true);
      publishQuality();
      textLoaded();
      emit('loaded', { initial: true });
      if (live) scheduleInitialResync();
      every(syncMode, 5000);
      every(() => {
        watchAudioEnd();
        // A reload brings no more of an audio that is over, and there is
        // nothing to judge while one is under way, due, or given up on.
        if (audioOver || !loaded || recoveryTimer !== null) return;
        // While it waits, each look counts from here: what is listed next is
        // given its time to arrive.
        const stuck = standstill.isStuck(), waits = ranOut?.at === video.currentTime;
        if ((stuck || waits) && !waitsForSource() && stuck) recoverStall();
      }, 2000);
      const autoplay = await play(true);
      checkAlive();
      if (!autoplay.ok && !autoplay.blocked) {
        scheduleRecovery(recoveryOptions(), '播放啟動失敗，正在重試…');
        return;
      }
      resetRecovery();
    } catch (err) {
      if (disposed) return;
      if (err instanceof SourceUnavailable) fail(err.message, err.detail);
      else {
        const { message, retry } = loadFailure(err);
        fail(message, String(err.message || err), retry);
      }
    } finally {
      starting = false;
      publishState();
    }
  }
  function start() {
    if (disposed) return Promise.resolve();
    if (!startPromise) startPromise = begin();
    return startPromise;
  }
  // Leaves the live session that ended and plays the VOD from its beginning.
  async function watchFromStart() {
    if (disposed || reconnecting) return;
    turnedVOD = false;
    liveEnded = false;
    standstill.reset();
    const opts = { showAutoplayHint: true };
    // This load is the first attempt: a retry keeps opts, and with them that
    // the viewer asked to play.
    clearRecovery();
    recoveryAttempts = 1;
    if (!await reconnect(opts)) scheduleRecovery(opts);
  }
  function visibilityChanged() { if (context.hidden()) scheduleResyncNudge(0); }
  function dispose() {
    if (disposed) return;
    disposed = true;
    clearInitialResync();
    for (const id of timeouts) clock.clearTimeout(id);
    for (const id of intervals) clock.clearInterval(id);
    timeouts.clear(); intervals.clear();
    for (const resolve of sleeps.values()) resolve();
    sleeps.clear();
    for (const remove of listeners) remove();
    listeners.clear();
    onEvent({ type: 'state', state: state() });
    return player.destroy().catch(() => {});
  }
  function chooseQuality(height) {
    if (disposed) return;
    quality.choose(height);
    publishQuality();
  }
  // key is an audio track's row key (see audioKeys). The choice is remembered,
  // then selected; a pinned height is put back in case Shaka moved it.
  function chooseAudio(key) {
    if (disposed || !audioReady) return;
    const audio = readAudioTracks();
    const track = audio && audio[audioKeys(audio).indexOf(key)];
    if (!track) return;
    audioPref = wantOf(track);
    ownAudioFirst = ownAudioTried = false;
    saveAudioPreference();
    preferAudio();
    selectAudio(track);
    quality.tracksChanged();
    publishQuality();
    publishTracks();
  }
  // id is a text track's id, or null for off.
  function chooseText(id) {
    if (disposed || !textReady) return;
    const text = readTextTracks();
    const track = id === null || !text ? null : text.find(t => t.id === id);
    if (id !== null && !track) return;
    borrowedText = null;
    textPref = track ? { text: wantOf(track), textOn: wantOf(track) } : { text: 'off', textOn: textPref.textOn };
    saveTextPreference();
    applyText();
    publishTracks();
  }
  // The C key: off when a track is on; else the remembered language when the
  // channel has it, else the first track.
  function toggleText() {
    if (disposed || !textReady) return;
    const text = readTextTracks();
    if (!text) return;
    if (!text.length) {
      emit('toast', { message: '此頻道沒有字幕', duration: 1200 });
      return;
    }
    const on = text.find(t => t.active);
    const remembered = textPref.text && textPref.text !== 'off' ? textPref.text : textPref.textOn;
    const known = remembered ? matchText(text, remembered) : null;
    const track = on ? null : known || text[0];
    // Only a choice in the menu changes the remembered language: a track
    // turned on or off here without it being on this channel is not saved.
    if (remembered && !known && (on ? borrowedText : true)) {
      borrowedText = on ? null : wantOf(track);
      applyText();
      publishTracks();
    } else chooseText(track ? track.id : null);
    const name = track ? trackNames(text)[text.indexOf(track)] : '關閉';
    emit('toast', { message: `字幕：${name}`, duration: 1200 });
  }
  return { start, play, watchFromStart, seek, timeline, chooseQuality, chooseText, chooseAudio, toggleText, visibilityChanged, dispose };
}
