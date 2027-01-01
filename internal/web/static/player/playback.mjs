// A channel's playback lifetime. Shaka and the media element are the production
// media adapter; tests supply the same operations with controlled completions.
// The page receives events, not recovery flags, and never schedules media work.
import { createQuality } from './quality.mjs';
import { createTrackPreference } from './trackpref.mjs';
import { atLiveEdge, timeDisplay } from './timeline.mjs';
import { createStandstill } from './standstill.mjs';
import { createLinkWatch } from './linkwatch.mjs';
import { createSupply } from './supply.mjs';
import { t } from './i18n.mjs';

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
// A segment is given the time the link needs. On a link much slower than the
// stream one segment takes longer than the 30 s Shaka allows a request, and
// each try that ends there starts again from nothing. A request that brings
// nothing for 5 s, or no answer for 10 s, is still given up and tried again:
// those limits of Shaka stay.
const SEGMENT_REQUEST = { timeout: 0 };
// An audio that stops further than this before the next of it, or before the
// end of the VOD, has run out there. It is how much a VOD waits to have ahead,
// so a shorter rest does not hold it.
const AUDIO_OVER_S = VOD_STREAMING_CFG.rebufferingGoal;
// What a VOD waits to have ahead on such an audio. Not 0: that turns Shaka's
// buffering control off, and one already holding playback never lets go.
const AUDIO_OVER_REBUFFER_S = 0.5;
// The sentences are looked up where they are used (see i18n.mjs), not here.
const AV_RESYNC_DEFER_MS = 400;
// Shaka's request type for media and init segments.
const SHAKA_SEGMENT = 1;
// How long after a segment got no answer the stream is asked for again: the
// first time, and every time after. Each asking is one request, and Shaka
// itself takes 10 s or more to give it up.
const STREAM_RETRY_MS = [1000, 2000];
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
      ? { message: t('noDrm'), retry: false }
      : { message: t('licenseFailed'), retry: true };
  }
  if (err?.category === SHAKA_NETWORK) {
    if (err.code === SHAKA_HTTP_ERROR || err.code === SHAKA_TIMEOUT) return { message: t('noAnswer'), retry: true };
    if (err.code === SHAKA_BAD_HTTP_STATUS) return { message: t('badAnswer'), retry: true };
  }
  return { message: t('loadFailed'), retry: true };
}

// source resolves {manifestURL, drmServers}. context reports presentation-only
// facts (dragging and whether the video is hidden, including PiP). clock is an
// internal seam for tests; its defaults are the browser clock. quality says
// where the Quality preference is saved ({ storage, key }, see quality.mjs); it
// reaches the page as 'quality' events carrying a finished view of the menu.
// tracks says where the Track preference is saved, the same way; the tracks
// menu reaches the page as 'tracks' events (see trackpref.mjs).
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
  // wantsPlay: reconnect reads it after its load, to call play() or to emit
  // 'pause'. readWantsPlay sets it from the element; play(), toggle(),
  // goLive() and watchFromStart() set it. The listeners playback.mjs puts on
  // the element's play and pause events do not write it.
  let wantsPlay = true;
  // reloadHolds: reconnect sets it when it starts, before its unload, and
  // clears it after a load, before that play() or 'pause'; finishLive, fail
  // and dispose clear it too. A reconnect that throws before that leaves it
  // set. While it is set, face() reads wantsPlay in place of video.paused.
  let reloadHolds = false;
  let progressTimer = null;
  let resyncTimer = null;
  let resyncNudgeTimer = null;
  let resyncPending = false;
  let initialResyncCleanup = null;
  // What the video and Shaka report, for the spinner. Why the playhead stands
  // and what to do about it is standstill's to say.
  let waiting = false;
  let mediaWaiting = false;
  let buffering = false;
  let lastPlaybackTime = 0;
  // toEdge: recovery took a stuck live session to the live edge. Nothing came
  // there, so it is reloaded next, still at the edge, however far behind the
  // playhead has fallen since.
  let toEdge = false;
  // loaded is false from the start of an unload to the end of the next load
  // (unloading, loadEnded): Shaka answers isLive() with false then, which says
  // nothing of the channel, and every load starts the tracks over, so no
  // track choice is applied or made in between.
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
  // awaitsSource: the 2 s look at the standstill sets it to whether judge
  // answered 'source', and leaves it as it is when judge answered 'link';
  // clearWaiting sets it to false.
  let awaitsSource = false;
  let waitsFor = VOD_STREAMING_CFG.rebufferingGoal;
  let publishedFace = null; // the face of the last state published
  const link = createLinkWatch({ now: () => clock.now() });
  const supply = createSupply({ player, video });
  const standstill = createStandstill({
    video, link, supply, held: () => context.dragging(), now: () => clock.now(), onPlaysOn: () => { toEdge = false; },
  });
  let streamRetryTimer = null;
  let streamRetries = 0;
  const timeouts = new Set();
  const intervals = new Set();
  const sleeps = new Map();
  const listeners = new Set();
  const quality = createQuality({ player, ...qualityOptions });
  // An audio that stops further than this before the rest of a VOD cuts it.
  const tracks = createTrackPreference({ player, ...tracksOptions, shortBy: AUDIO_OVER_S });

  function emit(type, detail = {}) {
    if (!disposed) onEvent({ type, ...detail });
  }
  // What the play control offers: 'replay' when the video has ended or
  // liveEnded is set, and live is not; else, while reloadHolds is set, 'pause'
  // when wantsPlay is true and 'play' when not; else 'play' when the video is
  // paused and 'pause' when not.
  function face() {
    if ((video.ended || liveEnded) && !live) return 'replay';
    return (reloadHolds ? !wantsPlay : video.paused) ? 'play' : 'pause';
  }
  function state() {
    const busy = !disposed && !failed && !!(mediaWaiting || buffering || waiting)
      && !video.paused && !video.ended && !context.dragging();
    return {
      live, ready, liveEnded, face: face(),
      audioOver: !disposed && audioOver && !video.paused,
      busy,
      awaitsSource: busy && awaitsSource,
      // loading: nothing can play yet, because the first load or a reload is
      // under way. retrying: a load attempt failed and another one follows.
      loading: !disposed && !failed && ((starting && !ready) || reconnecting),
      retrying: !disposed && retryingLoad,
    };
  }
  function publishState() {
    const now = state();
    publishedFace = now.face;
    emit('state', { state: now });
  }
  // Publishes the state when face() differs from the face last published.
  function publishFace() { if (face() !== publishedFace) publishState(); }
  function publishTracks() {
    const view = tracks.view();
    if (view) emit('tracks', { view });
  }
  function publishQuality() {
    const view = quality.view();
    if (view) emit('quality', { view });
  }
  // The two ends of the load window (see loaded). A reload opens it; the first
  // load and every reload close it the same way.
  function unloading() {
    loaded = false;
    link.reset();
    supply.unloaded();
    cancelTimeout(streamRetryTimer); streamRetryTimer = null;
    streamRetries = 0;
    tracks.unloaded();
    quality.unloaded();
  }
  // The audio is corrected before quality applies a pinned height, which an
  // audio switch can move, and the text comes last, primed when it ends off.
  function loadEnded(initial) {
    loaded = true;
    live = playerIsLive();
    applyMode();
    tracks.audioLoaded();
    quality.loaded(initial);
    publishQuality();
    tracks.textLoaded();
    publishTracks();
    emit('loaded', { initial });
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
    awaitsSource = false;
    publishState();
  }
  function clearBusy() { buffering = false; clearWaiting(); }
  // Whether what the player has just loaded is not live and supply.playsNothing()
  // is true: the page then fails with the sentence nothingToPlay and no retry
  // button. Both callers ask it before loadEnded, which sets loaded.
  function nothingToPlay() {
    if (playerIsLive() || !supply.playsNothing()) return false;
    fail(t('nothingToPlay'), '', false);
    return true;
  }
  function fail(message, detail = '', retry = true) {
    failed = true;
    reloadHolds = false;
    buffering = false;
    clearWaiting();
    resetRecovery();
    emit('error', { message, detail, retry });
  }
  function markWaiting() {
    standstill.noticed();
    if (!video.paused && !context.dragging() && !reconnecting) waiting = true;
    publishState();
  }
  // That the video can play does not end the wait: Shaka holds the rate at 0
  // until it has enough ahead. The spinner goes when the playhead moves.
  function playbackReady() { scheduleResyncNudge(); }
  // A segment got no answer after Shaka's own attempts, and Shaka asks for no
  // more until it is told to. What is loaded and buffered stays, and the
  // stream is asked for again for as long as it takes: nothing is given up.
  // A reload cancels what is pending.
  function retryStream() {
    markWaiting();
    if (streamRetryTimer !== null) return;
    const delay = STREAM_RETRY_MS[Math.min(streamRetries, STREAM_RETRY_MS.length - 1)];
    streamRetries++;
    streamRetryTimer = after(() => {
      streamRetryTimer = null;
      try { player.retryStreaming(); } catch (err) { console.warn('[retry streaming failed]', err); }
    }, delay);
  }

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
    reloadHolds = false;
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
  // Where the playing audio of a VOD runs out, or null (see supply.mjs).
  function audioEnd() {
    if (live || !loaded || turnedVOD) return null;
    return supply.audioEnd(AUDIO_OVER_S);
  }
  // A VOD waits for 10 s ahead before it plays on, which an audio that runs
  // out sooner never has: it would stop that much before its end. Such a one
  // is played with what there is, and at its end the viewer is told.
  function setGoal(end) {
    const goal = end === null ? VOD_STREAMING_CFG.rebufferingGoal : AUDIO_OVER_REBUFFER_S;
    if (!live && loaded && goal !== waitsFor) {
      waitsFor = goal;
      player.configure({ streaming: { rebufferingGoal: goal } });
    }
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
    const base = { showAutoplayHint: true };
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
    wantsPlay = true;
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
  // A press on the play control. While reloadHolds is set and the face is not
  // 'replay', it sets wantsPlay to whether the face is 'play' and returns
  // 'played' or 'paused' by it. Otherwise: on the face 'pause' it pauses the
  // video and returns 'paused'; when liveEnded is set it calls watchFromStart
  // and returns 'none'; else it calls play(true), after rewind() on the face
  // 'replay', and returns 'played' when that play was ok and 'none' when not.
  async function toggle() {
    const pressed = face();
    if (reloadHolds && pressed !== 'replay') {
      setWantsPlay(pressed === 'play');
      return wantsPlay ? 'played' : 'paused';
    }
    if (pressed === 'pause') { wantsPlay = false; video.pause(); return 'paused'; }
    if (liveEnded) { watchFromStart(); return 'none'; }
    if (pressed === 'replay') rewind();
    return (await play(true)).ok ? 'played' : 'none';
  }
  function setWantsPlay(plays) { wantsPlay = plays; publishFace(); }
  // Seeks to the timeline's start, or to 0 without a timeline. A throw of the
  // seek is logged.
  function rewind() {
    const tl = timeline();
    try {
      seek(tl ? tl.start : 0);
    } catch (err) {
      console.warn('[replay seek failed]', err);
    }
  }
  // A press on the Live button. It returns 'none' without a live timeline,
  // when timeDisplay does not call the position behind and the face is
  // 'pause', or when the seek throws. When behind, it seeks to the timeline's
  // end. Then, on the face 'pause', it returns 'moved'; while reloadHolds is
  // set it sets wantsPlay and returns 'played'; else it calls play(true) and
  // returns 'played' when that play was ok and 'moved' when not.
  async function goLive() {
    const tl = timeline();
    if (!tl || !tl.live) return 'none';
    const { behind } = timeDisplay(tl);
    if (!behind && face() === 'pause') return 'none';
    try {
      if (behind) seek(tl.end);
    } catch (_) { return 'none'; }
    if (face() === 'pause') return 'moved';
    if (reloadHolds) { setWantsPlay(true); return 'played'; }
    return (await play(true)).ok ? 'played' : 'moved';
  }
  async function reconnect(opts) {
    if (reconnecting || disposed) return false;
    const { preserveTime = null, seekToLiveEdge = false, showAutoplayHint = false } = opts;
    const wasLive = live;
    reconnecting = true;
    reloadHolds = true;
    const mine = ++reloads;
    unloading();
    failed = false;
    publishState();
    emit('recovering');
    try {
      try { await player.unload(); } catch (_) {}
      checkAlive();
      publishFace(); // face() reads video.ended and video.paused after the unload
      // The source is read again: a live channel that became protected
      // reports its DRM systems only from then on.
      sourceInfo = await source();
      checkAlive();
      player.configure({ drm: { servers: sourceInfo.drmServers } });
      await tracks.load(() => loadWithRetry(preserveTime));
      checkAlive();
      if (nothingToPlay()) return true;
      loadEnded(false);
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
      if (wantsPlay) {
        // Where there is nothing to play yet, play() is only settled once
        // there is, or by the next reload.
        reconnecting = false;
        publishState();
        reloadHolds = false;
        const starts = play(showAutoplayHint);
        markWaiting();
        const autoplay = await starts;
        checkAlive();
        if (mine !== reloads) return true;
        if (!autoplay.ok && !autoplay.blocked) return false;
      } else {
        reloadHolds = false;
        emit('pause');
      }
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
  function readWantsPlay() { wantsPlay = !video.paused && !video.ended; }
  // Calls readWantsPlay and scheduleRecovery, unless reconnecting is set or
  // recoveryTimer is pending. The retry after a failed reconnect calls
  // scheduleRecovery itself, without readWantsPlay.
  function recover(opts, message, immediate = false) {
    if (reconnecting || recoveryTimer !== null) return;
    readWantsPlay();
    scheduleRecovery(opts, message, immediate);
  }
  function scheduleRecovery(opts, message = t('stallRecovery'), immediate = false) {
    if (disposed || reconnecting || recoveryTimer !== null || endsLive()) return;
    const attempt = recoveryAttempts + 1;
    if (attempt > 6) { fail(t('gaveUp')); return; }
    recoveryAttempts = attempt;
    const delay = immediate && attempt === 1 ? 0 : Math.min(1000 * 2 ** (attempt - 1), 30000);
    if (message) emit('toast', {
      message: delay > 0 ? t('retryIn', message, Math.ceil(delay / 1000)) : message,
      duration: Math.max(1600, Math.min(delay, 2800)),
    });
    recoveryTimer = after(async () => {
      recoveryTimer = null;
      // The channel can have turned VOD during the delay.
      if (endsLive()) return;
      // Attempt 1 calls readWantsPlay here, before its unload, which pauses the
      // element. recover() calls it too, before it schedules.
      if (attempt === 1) readWantsPlay();
      const ok = await reconnect(opts);
      if (!ok) scheduleRecovery(opts, message);
    }, delay);
  }
  function handleError(detail) {
    // A segment that got no answer is asked for again whenever a stream is
    // loaded, before its first picture too: the start still waits for play()
    // then, and nothing else would ask.
    // Shaka Error.Severity.CRITICAL is 2; the media adapter forwards its error.
    if (loaded && !reconnecting && detail.severity === 2 && detail.category === SHAKA_NETWORK
      && (detail.code === SHAKA_HTTP_ERROR || detail.code === SHAKA_TIMEOUT)) {
      console.warn('[shaka no answer]', detail);
      retryStream();
      return;
    }
    if (starting) return;
    if (detail.severity !== 2) { console.warn('[shaka recoverable]', detail); return; }
    console.error('[shaka critical]', detail);
    recover(recoveryOptions(), t('playError'));
  }
  function recoverStall() {
    const opts = recoveryOptions();
    if (opts.seekToLiveEdge && !toEdge) {
      toEdge = true;
      if (jumpToLiveEdge()) return;
    }
    if (!opts.seekToLiveEdge && jumpToResumed()) return;
    standstill.reloading();
    resetRecovery(); // the last load succeeded
    recover(opts, t('stallRecovery'), true);
  }
  // Whether the stream is live and supply.resumesAt() gave a place, and the
  // playhead was put there, within the seek range.
  function jumpToResumed() {
    if (!playerIsLive()) return false;
    const target = supply.resumesAt();
    if (target === null) return false;
    try {
      video.currentTime = liveSeekTarget(target);
    } catch (_) { return false; }
    syncLiveRate();
    markWaiting();
    return true;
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
    const net = player.getNetworkingEngine();
    net.registerResponseFilter(tracks.readPlaylist);
    net.registerRequestFilter((type, request) => { if (type === SHAKA_SEGMENT) link.started(request); });
    listen(player, 'downloadcompleted', e => {
      if (e.requestType !== SHAKA_SEGMENT) return;
      link.completed(e.request);
      streamRetries = 0;
    });
    listen(player, 'downloadfailed', e => {
      if (e.requestType === SHAKA_SEGMENT) link.failed(e.request, e.error?.code, !!e.aborted);
    });
    listen(player, 'error', e => handleError(e.detail));
    listen(player, 'manifestparsed', () => player.configure({ streaming: playerIsLive() ? LIVE_STREAMING_CFG : VOD_STREAMING_CFG }));
    listen(player, 'buffering', e => {
      buffering = !!(e.buffering ?? e.detail?.buffering);
      if (buffering) markWaiting();
      else { if (!mediaWaiting) waiting = false; publishState(); }
    });
    listen(player, 'trackschanged', () => { tracks.applyAudio(); quality.tracksChanged(); publishQuality(); tracks.applyText(); publishTracks(); });
    listen(player, 'textchanged', publishTracks);
    listen(player, 'audiotrackschanged', () => { tracks.applyAudio(); publishTracks(); });
    listen(player, 'variantchanged', () => { leaveAudioEnd(); publishTracks(); });
    for (const type of ['adaptation', 'variantchanged']) listen(player, type, publishQuality);
    listen(video, 'waiting', () => { mediaWaiting = true; markWaiting(); });
    listen(video, 'stalled', () => { mediaWaiting = true; markWaiting(); });
    for (const type of ['playing', 'canplay', 'seeked']) listen(video, type, playbackReady);
    for (const type of ['seeking', 'seeked']) listen(video, type, publishFace);
    listen(video, 'play', () => { leaveLiveEnd(); publishState(); emit('play'); });
    listen(video, 'pause', () => { clearBusy(); emit('pause'); });
    listen(video, 'ended', () => { clearBusy(); endsLive(); });
    listen(video, 'timeupdate', () => {
      if (!video.paused && !video.seeking && video.currentTime > lastPlaybackTime + 0.05) clearBusy();
      lastPlaybackTime = video.currentTime;
      publishFace();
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
      player.configure({ drm: { servers: sourceInfo.drmServers }, streaming: { bufferingGoal: 30, rebufferingGoal: 10, retryParameters: SEGMENT_REQUEST } });
      installListeners();
      await tracks.load(() => loadWithRetry());
      checkAlive();
      if (nothingToPlay()) return;
      ready = true;
      loadEnded(true);
      if (live) scheduleInitialResync();
      every(syncMode, 5000);
      every(() => {
        // open is false while no stream is loaded (one is being loaded, or
        // the last reload failed) or a reload is due: judge then answers for
        // the end of an audio alone.
        const end = audioEnd();
        setGoal(end);
        const verdict = standstill.judge({
          live, open: loaded && recoveryTimer === null, audioEnd: end,
          needs: live ? LIVE_STREAMING_CFG.rebufferingGoal : waitsFor,
        });
        const over = verdict === 'audioOver';
        const awaits = verdict === 'link' ? awaitsSource : verdict === 'source';
        if (over !== audioOver || awaits !== awaitsSource) { audioOver = over; awaitsSource = awaits; publishState(); }
        switch (verdict) {
          case 'link': if (!waiting) markWaiting(); break;
          case 'source': markWaiting(); break;
          case 'stuck': recoverStall(); break;
        }
      }, 2000);
      every(() => { if (standstill.shows() && !waiting) markWaiting(); }, 500);
      const autoplay = await play(true);
      checkAlive();
      if (!autoplay.ok && !autoplay.blocked) {
        recover(recoveryOptions(), t('startFailed'));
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
    // recoveryAttempts is set to 1 below, so the retry scheduled after a
    // failed reconnect is attempt 2, for which scheduleRecovery does not call
    // readWantsPlay.
    wantsPlay = true;
    clearRecovery();
    recoveryAttempts = 1;
    if (!await reconnect(opts)) scheduleRecovery(opts);
  }
  function visibilityChanged() { if (context.hidden()) scheduleResyncNudge(0); }
  function dispose() {
    if (disposed) return;
    disposed = true;
    reloadHolds = false;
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
  // key is an audio track's row key (see audioKeys). A pinned height is put back
  // in case Shaka moved it with the audio. On the answer 'reload' the stream is
  // loaded again at the same place, without a toast.
  function chooseAudio(key) {
    if (disposed) return;
    const taken = tracks.chooseAudio(key);
    if (!taken) return;
    quality.tracksChanged();
    publishQuality();
    publishTracks();
    if (taken === 'reload') recover({ preserveTime: video.currentTime, showAutoplayHint: true }, null, true);
  }
  // id is a text track's id, or null for off.
  function chooseText(id) {
    if (!disposed && tracks.chooseText(id)) publishTracks();
  }
  // The C key.
  function toggleText() {
    const message = disposed ? null : tracks.toggleText();
    if (!message) return;
    publishTracks();
    emit('toast', { message, duration: 1200 });
  }
  return { start, play, toggle, goLive, watchFromStart, seek, timeline, chooseQuality, chooseText, chooseAudio, toggleText, visibilityChanged, dispose };
}
