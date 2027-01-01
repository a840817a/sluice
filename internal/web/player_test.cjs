// Run with: node --test internal/web/player_test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { domHarness, fakeEl, deferred } = require('./domharness.cjs');
const playbackModule = import('./static/player/playback.mjs');
const timelineModule = import('./static/player/timeline.mjs');
const menufitModule = import('./static/player/menufit.mjs');
const controlsModule = import('./static/player/controls.mjs');
const i18nModule = import('./static/player/i18n.mjs');
const zhCatalogue = () => import('./static/player/i18n/zh-Hant.mjs');
const langModule = import('./static/shared/lang.mjs');
const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

class Clock {
  time = 0;
  next = 0;
  timers = new Map();
  now() { return this.time; }
  setTimeout(fn, delay) { return this.add(fn, delay, false); }
  clearTimeout(id) { this.timers.delete(id); }
  setInterval(fn, delay) { return this.add(fn, delay, true); }
  clearInterval(id) { this.timers.delete(id); }
  add(fn, delay, repeat) {
    const id = ++this.next;
    this.timers.set(id, { fn, at: this.time + delay, delay, repeat });
    return id;
  }
  async advance(ms) {
    const until = this.time + ms;
    for (;;) {
      const next = [...this.timers.entries()].filter(([, t]) => t.at <= until)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!next) break;
      const [id, timer] = next;
      this.time = timer.at;
      if (timer.repeat) timer.at += timer.delay;
      else this.timers.delete(id);
      timer.fn();
      await settle();
    }
    this.time = until;
    await settle();
  }
}
class Events extends EventTarget {
  registrations = new Set();
  addEventListener(type, fn, options) {
    super.addEventListener(type, fn, options);
    this.registrations.add(fn);
  }
  removeEventListener(type, fn, options) {
    super.removeEventListener(type, fn, options);
    this.registrations.delete(fn);
  }
  emit(type, detail) {
    const event = new Event(type);
    event.detail = detail;
    this.dispatchEvent(event);
  }
}
// A TimeRanges of [start, end] pairs.
function timeRanges(...pairs) { return { length: pairs.length, start: i => pairs[i][0], end: i => pairs[i][1] }; }
class Video extends Events {
  paused = true;
  ended = false;
  seeking = false;
  muted = false;
  currentTime = 0;
  duration = 100;
  readyState = 4;
  // What is buffered, as the video gives it: a TimeRanges.
  buffered = timeRanges();
  played = [];
  playHandler = async () => {};
  async play() {
    await this.playHandler();
    this.paused = false;
    this.played.push({ time: this.currentTime, muted: this.muted });
    this.emit('play'); this.emit('playing');
  }
  pause() { this.paused = true; this.emit('pause'); }
}
const mediaPlaylist = seconds => `#EXTM3U\n#EXT-X-TARGETDURATION:3\n${'#EXTINF:2.0,\ns.m4s\n'.repeat(seconds / 2)}#EXT-X-ENDLIST\n`;
class Player extends Events {
  loads = [];
  configs = [];
  unloads = 0;
  destroys = 0;
  live = false;
  range = { start: 10, end: 100 };
  attachHandler = async () => {};
  loadHandler = async () => {};
  async attach(video) { this.video = video; await this.attachHandler(); }
  configure(config) {
    this.configs.push(config);
    if (config.abr) this.abrEnabled = config.abr.enabled;
    if (config.preferredAudio) this.preferredAudio = config.preferredAudio;
  }
  tracks = [];
  selections = [];
  tracksError = null;
  getVariantTracks() { if (this.tracksError) throw this.tracksError; return this.tracks; }
  // Text tracks as Shaka lists them. Selecting one (or null) fires what Shaka
  // fires, and a load or an unload leaves the text off, as Shaka does.
  textTracks = [];
  textSelections = [];
  textError = null;
  getTextTracks() { if (this.textError) throw this.textError; return this.textTracks; }
  selectTextTrack(track) {
    this.textSelections.push(track ? track.id : null);
    for (const t of this.textTracks) t.active = !!track && t.id === track.id;
    this.emit('textchanged'); this.emit('trackschanged');
  }
  selectVariantTrack(track, clearBuffer, safeMargin) {
    this.selections.push({ track, clearBuffer, safeMargin });
    if (this.av) { this.activate(track); this.emit('variantchanged'); }
  }
  // Audio tracks as Shaka lists them. With av (see avStream) the audio and the
  // variants are one model, as in Shaka 5.3.7: a load starts on the audio the
  // preferred language and role mean, else the first, at the highest height,
  // and an audio switch keeps the playing height; audioResetsHeight makes it
  // drop to the lowest one instead, for a Shaka that did.
  audioTracks = [];
  audioSelections = [];
  audioError = null;
  av = false;
  abrEnabled = true;
  preferredAudio = null;
  audioResetsHeight = false;
  ignoresPreferredAudio = false;
  getAudioTracks() { if (this.audioError) throw this.audioError; return this.audioTracks; }
  selectAudioTrack(track) {
    const index = this.audioTracks.indexOf(track);
    if (index < 0) throw new Error('not a track of this player');
    this.audioSelections.push(index);
    if (!this.av) { this.audioTracks.forEach((a, i) => { a.active = i === index; }); this.emit('variantchanged'); this.emit('audiotrackschanged'); return; }
    const heights = this.tracks.map(v => v.height);
    const height = this.audioResetsHeight ? Math.min(...heights) : this.tracks.find(v => v.active).height;
    this.activate(this.tracks.find(v => v.audio === index && v.height === height));
    this.emit('variantchanged'); this.emit('audiotrackschanged');
  }
  activate(variant) {
    for (const v of this.tracks) v.active = v === variant;
    if (this.av) this.audioTracks.forEach((a, i) => { a.active = i === variant.audio; });
  }
  startVariants() {
    // Shaka takes the first preference that some track meets: its language and, when it names one, its role.
    let found = null;
    for (const want of this.ignoresPreferredAudio ? [] : this.preferredAudio || []) {
      found = this.audioTracks.find(a => (a.language || '').toLowerCase().split('-')[0] === want.language.toLowerCase().split('-')[0]
        && (!want.role || a.roles.includes(want.role)));
      if (found) break;
    }
    const audio = this.audioTracks.indexOf(found || this.audioTracks[0]);
    this.activate(this.tracks.find(v => v.audio === audio && v.height === Math.max(...this.tracks.map(x => x.height))));
  }
  isLive() { return this.live; }
  seekRange() { return this.range; }
  // What is buffered and the segments of each variant, as Shaka gives them;
  // see shortAudio.
  buffered = { audio: [], video: [] };
  manifest = null;
  getBufferedInfo() { return this.buffered; }
  getManifest() { return this.manifest; }
  // An HLS VOD, by how many seconds its video and each audio's media playlist
  // lists. Shaka 5.3.7 loads the video and the audio it starts on, and gives the
  // presentation the shorter one's length; see uneven.
  playlists = null;
  responseFilters = [];
  requestFilters = [];
  getNetworkingEngine() {
    return {
      registerResponseFilter: filter => this.responseFilters.push(filter),
      registerRequestFilter: filter => this.requestFilters.push(filter),
    };
  }
  // What Shaka 5.3.7 tells of a download: the request filters run for every
  // attempt as (type, request, context), and the player dispatches
  // downloadcompleted and downloadfailed with the fields on the event itself.
  retries = 0;
  retryStreaming() { this.retries++; }
  request(type, request) { for (const filter of this.requestFilters) filter(type, request, {}); }
  download(name, fields) { this.dispatchEvent(Object.assign(new Event(name), fields)); }
  respond(type, text) { for (const filter of this.responseFilters) filter(type, { data: new TextEncoder().encode(text).buffer }); }
  loadPlaylists() {
    const ends = [this.playlists.video, this.playlists.audio[this.audioTracks.findIndex(a => a.active)]];
    this.respond(0, '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8\n');
    for (const end of ends) this.respond(0, mediaPlaylist(end));
    this.range = { start: 0, end: Math.min(...ends) };
  }
  async load(url, start) {
    this.loads.push({ url, start });
    this.emit('manifestparsed');
    for (const t of this.textTracks) t.active = false;
    await this.loadHandler(this.loads.length);
    if (this.av) this.startVariants();
    if (this.playlists) this.loadPlaylists();
    this.video.currentTime = start ?? 0;
  }
  // An unload leaves the video paused and dispatches no pause event, as in Chrome.
  async unload() { this.unloads++; this.video.paused = true; for (const t of this.textTracks) t.active = false; }
  async destroy() { this.destroys++; }
}
async function harness(t, { live = false, source, onEvent, tracks, quality } = {}) {
  const { createPlayback } = await playbackModule;
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const clock = new Clock(), player = new Player(), video = new Video(), events = [];
  const context = { isDragging: false, isHidden: false,
    dragging() { return this.isDragging; }, hidden() { return this.isHidden; } };
  player.live = live;
  const playback = createPlayback({
    player, video, clock, context, ...(tracks && { tracks }), ...(quality && { quality }),
    source: source || (async () => ({ manifestURL: '/channel/master.m3u8', drmServers: {} })),
    onEvent: event => { events.push(event); if (onEvent) onEvent(event); },
  });
  t.after(() => playback.dispose());
  return { player, video, clock, context, events, playback,
    state: () => events.findLast(e => e.type === 'state').state };
}

// All lifecycle tests cross the same interface as the page, run the complete
// implementation, and control only its media/source/clock dependencies.
test('critical errors during initial load do not start a competing reconnect', async t => {
  const h = await harness(t), load = deferred();
  h.player.loadHandler = async () => {
    h.player.emit('error', { severity: 2 });
    await load.promise;
  };
  const started = h.playback.start();
  assert.equal(h.playback.start(), started, 'starting twice shares the same load');
  await settle(); await h.clock.advance(10000);
  assert.equal(h.player.unloads, 0);
  assert.equal(h.player.loads.length, 1);
  load.resolve(); await started;
  assert.deepEqual([h.state().ready, h.state().loading], [true, false]);
  assert.equal(h.video.paused, false);
});

test('pause during retry delay is honored, including subsequent failed retries', async t => {
  const h = await harness(t);
  await h.playback.start(); h.video.currentTime = 42;
  h.player.loadHandler = async attempt => { if (attempt <= 6) throw new Error('offline'); };
  h.player.emit('error', { severity: 2 });
  h.video.pause();
  await h.clock.advance(18000); // 1s recovery + 15s load retries + 2s recovery.
  assert.equal(h.player.unloads, 2);
  assert.equal(h.player.loads.length, 7);
  assert.equal(h.video.paused, true);
  assert.equal(h.video.currentTime, 42);
  assert.equal(h.video.played.length, 1, 'recovery must not autoplay after user pause');
  assert.deepEqual([h.state().ready, h.state().loading], [true, false]);
});

test('unload-induced pause does not cancel playback on a later retry', async t => {
  const h = await harness(t);
  await h.playback.start(); h.video.currentTime = 57;
  h.player.loadHandler = async attempt => { if (attempt <= 6) throw new Error('offline'); };
  h.player.emit('error', { severity: 2 });
  await h.clock.advance(18000);
  assert.equal(h.player.unloads, 2);
  assert.equal(h.video.paused, false);
  assert.equal(h.video.played.length, 2);
  assert.equal(h.video.played[1].time, 57);
  assert.ok(h.player.loads.slice(1).every(load => load.start === 57), 'Shaka receives the VOD start position on every retry');
});

test('initial load retries with backoff and reports failure without reconnecting', async t => {
  const h = await harness(t);
  h.player.loadHandler = async () => { throw new Error('origin offline'); };
  const started = h.playback.start(); await settle();
  for (const delay of [1000, 2000, 4000, 8000]) {
    const before = h.player.loads.length;
    await h.clock.advance(delay - 1);
    assert.equal(h.player.loads.length, before);
    await h.clock.advance(1);
    assert.equal(h.player.loads.length, before + 1);
  }
  await started;
  assert.equal(h.state().loading, false);
  assert.deepEqual(h.events.findLast(e => e.type === 'error'),
    { type: 'error', message: '影片載入失敗，請稍後再試。', detail: 'origin offline', retry: true });
  assert.equal(h.player.unloads, 0);
  assert.equal(h.clock.timers.size, 0);
});

test('a load rejected by Shaka says which kind of failure it was, and offers a retry unless the DRM can never work', async t => {
  const { loadFailure } = await playbackModule;
  const shaka = (category, code) => Object.assign(new Error(`Shaka Error ${code}`), { category, code, severity: 2 });
  const NO_DRM = '這個瀏覽器不支援這個頻道的內容保護（DRM），請換一個瀏覽器或裝置。';
  const LICENCE = '無法取得播放授權，請稍後再試。', NO_ANSWER = '連不上伺服器，請檢查網路後再試。';
  const BAD = '伺服器暫時無法回應，請稍後再試。', OTHER = '影片載入失敗，請稍後再試。';
  const table = [
    [shaka(6, 6000), NO_DRM, false], [shaka(6, 6001), NO_DRM, false], [shaka(6, 6002), NO_DRM, false],
    [shaka(6, 6012), NO_DRM, false], [shaka(6, 6007), LICENCE, true], [shaka(6, 6008), LICENCE, true],
    [shaka(1, 1002), NO_ANSWER, true], [shaka(1, 1003), NO_ANSWER, true], [shaka(1, 1001), BAD, true],
    [shaka(1, 1004), OTHER, true], [shaka(4, 4001), OTHER, true], [shaka(4, 6001), OTHER, true],
    [new Error('origin offline'), OTHER, true], [undefined, OTHER, true],
  ];
  for (const [err, message, retry] of table) assert.deepEqual(loadFailure(err), { message, retry }, String(err?.message));
  // Through the lifecycle: the error's own message is the small print.
  for (const [err, message, retry] of [[shaka(6, 6001), NO_DRM, false], [shaka(1, 1003), NO_ANSWER, true]]) {
    const h = await harness(t);
    h.player.loadHandler = async () => { throw err; };
    const started = h.playback.start(); await settle(); await h.clock.advance(15000); await started;
    assert.deepEqual(h.events.findLast(e => e.type === 'error'), { type: 'error', message, detail: err.message, retry });
  }
});

test('the first load reports that it is loading, and that it is retrying once an attempt failed', async t => {
  const h = await harness(t), second = deferred();
  h.video.playHandler = () => new Promise(() => {}); // autoplay never settles: loading must end without it
  h.player.loadHandler = async attempt => { if (attempt === 1) throw new Error('offline'); await second.promise; };
  assert.equal(h.events.length, 0);
  h.playback.start(); await settle();
  // The first attempt failed and the second waits for its delay.
  assert.deepEqual([h.state().loading, h.state().retrying, h.state().busy], [true, true, false]);
  await h.clock.advance(1000);
  assert.deepEqual([h.state().loading, h.state().retrying], [true, true]);
  second.resolve(); await settle();
  assert.deepEqual([h.state().ready, h.state().loading, h.state().retrying], [true, false, false]);
  // A page that goes away between two attempts is no longer loading or retrying.
  const gone = await harness(t);
  gone.player.loadHandler = async () => { throw new Error('offline'); };
  gone.playback.start(); await settle();
  assert.equal(gone.state().retrying, true);
  await gone.playback.dispose();
  assert.deepEqual([gone.state().loading, gone.state().retrying], [false, false]);
});

test('a load that needs no retry never says it is retrying', async t => {
  const h = await harness(t), load = deferred();
  h.player.loadHandler = () => load.promise;
  const started = h.playback.start(); await settle();
  assert.deepEqual([h.state().loading, h.state().retrying], [true, false]);
  load.resolve(); await started;
  assert.ok(h.events.filter(e => e.type === 'state').every(e => !e.state.retrying));
  assert.equal(h.state().loading, false);
});

test('a failed first load stops loading and retrying', async t => {
  const h = await harness(t);
  h.player.loadHandler = async () => { throw new Error('origin offline'); };
  const started = h.playback.start(); await settle(); await h.clock.advance(15000); await started;
  assert.deepEqual([h.state().loading, h.state().retrying], [false, false]);
  // The error reaches the page after the state that takes the spinner away.
  const last = h.events.findLast(e => e.type === 'error');
  assert.equal(h.events.slice(0, h.events.indexOf(last)).findLast(e => e.type === 'state').state.loading, false);
});

test('a source with nothing to play fails at once with its own words', async t => {
  const { SourceUnavailable } = await playbackModule;
  const h = await harness(t, { source: async () => { throw new SourceUnavailable('找不到這個頻道，或頻道已停止。'); } });
  await h.playback.start();
  assert.equal(h.player.loads.length, 0);
  assert.deepEqual(h.events.findLast(e => e.type === 'error'),
    { type: 'error', message: '找不到這個頻道，或頻道已停止。', detail: '', retry: true });
  assert.equal(h.state().loading, false);
  // Any other source failure is a load failure, with the cause as small print.
  const other = await harness(t, { source: async () => { throw new Error('no source'); } });
  await other.playback.start();
  assert.deepEqual(other.events.findLast(e => e.type === 'error'),
    { type: 'error', message: '影片載入失敗，請稍後再試。', detail: 'no source', retry: true });
  // A source that says why in its own words also gives the small print.
  const said = await harness(t, { source: async () => { throw new SourceUnavailable('連不上伺服器，請檢查網路後再試。', 'why'); } });
  await said.playback.start();
  assert.deepEqual(said.events.findLast(e => e.type === 'error'),
    { type: 'error', message: '連不上伺服器，請檢查網路後再試。', detail: 'why', retry: true });
});

test('a reload after an error counts as loading until it is over', async t => {
  const h = await harness(t), reload = deferred();
  await h.playback.start();
  assert.equal(h.state().loading, false);
  h.player.loadHandler = async attempt => { if (attempt === 2) throw new Error('offline'); await reload.promise; };
  h.player.emit('error', { severity: 2 });
  await h.clock.advance(1000);
  assert.deepEqual([h.state().loading, h.state().retrying], [true, true]);
  await h.clock.advance(1000); reload.resolve(); await settle();
  assert.deepEqual([h.state().ready, h.state().loading, h.state().retrying], [true, false, false]);
});

test('runtime recovery stops after six attempts and shows a retryable error', async t => {
  const h = await harness(t);
  await h.playback.start();
  h.player.loadHandler = async () => { throw new Error('offline'); };
  h.player.emit('error', { severity: 2 });
  await h.clock.advance(200000);
  assert.equal(h.player.unloads, 6);
  assert.equal(h.player.loads.length, 31);
  assert.equal(h.state().loading, false);
  assert.equal(h.events.findLast(e => e.type === 'error').message, '播放中斷，重試後仍然無法恢復。請檢查網路，或稍後再試。');
  assert.equal(h.events.findLast(e => e.type === 'error').retry, true);
  await h.clock.advance(60000);
  assert.equal(h.player.loads.length, 31);
});

for (const { time, expectedStart, expectedTime } of [
  { time: 45, expectedStart: 45, expectedTime: 45 },
  { time: 95, expectedStart: undefined, expectedTime: 99.5 },
]) test(`Live recovery at ${time}s preserves timeshift or returns to the guarded edge`, async t => {
  const h = await harness(t, { live: true });
  await h.playback.start(); h.video.currentTime = time;
  h.player.emit('error', { severity: 2 });
  await h.clock.advance(1000);
  assert.equal(h.player.loads[1].start, expectedStart);
  assert.equal(h.video.currentTime, expectedTime);
  assert.equal(h.video.paused, false);
  assert.equal(h.state().live, true);
});

test('stall recovery waits eight seconds and respects dragging', async t => {
  const h = await harness(t);
  await h.playback.start(); h.video.currentTime = 35;
  h.video.emit('waiting');
  assert.equal(h.state().busy, true);
  await h.clock.advance(7999); assert.equal(h.player.unloads, 0);
  h.context.isDragging = true;
  await h.clock.advance(2001); assert.equal(h.player.unloads, 0);
  h.context.isDragging = false;
  await h.clock.advance(2000);
  assert.equal(h.player.unloads, 1);
  assert.equal(h.video.currentTime, 35);
  assert.equal(h.state().busy, false);
});

test('Live stall first seeks to the edge, then reloads if playback remains stuck', async t => {
  const h = await harness(t, { live: true });
  await h.playback.start(); h.video.currentTime = 95;
  h.video.emit('waiting');
  await h.clock.advance(8000);
  assert.equal(h.player.unloads, 0);
  assert.equal(h.video.currentTime, 99.5);
  await h.clock.advance(8000);
  assert.equal(h.player.unloads, 1);
});

// What the video can report while the playhead stands still. Only the first
// says so.
const STILL = { waiting: h => h.video.emit('waiting'), nothing: () => {},
  'playing while the rate is 0': h => { h.video.emit('waiting'); h.video.emit('playing'); },
  // A seek to where there is nothing, which nothing will complete.
  'a seek that never ends': h => { h.video.seeking = true; h.video.emit('seeking'); h.video.emit('waiting'); } };
// The seconds at which h is reloaded while it is watched, each second.
async function reloadsWithin(h, seconds, each = () => {}) {
  const at = [];
  for (let s = 1, seen = h.player.unloads; s <= seconds; s++) {
    await h.clock.advance(1000);
    if (h.player.unloads !== seen) { seen = h.player.unloads; at.push(s); }
    each(s);
  }
  return at;
}
// h plays on for that many seconds, from where it is.
async function playOn(h, seconds) {
  for (let s = 0; s < seconds; s++) { h.video.currentTime += 1; h.video.emit('timeupdate'); await h.clock.advance(1000); }
}

test('playback that does not move for eight seconds is loaded again where it stood, whatever the video reports', async t => {
  for (const live of [true, false]) for (const [name, report] of Object.entries(STILL)) {
    const h = await harness(t, { live }), what = `${live ? 'live' : 'VOD'}, ${name}`;
    await h.playback.start();
    await h.clock.advance(1000); // past the first resync nudge of a live stream
    h.video.currentTime = 50; report(h);
    await h.clock.advance(7900);
    assert.equal(h.player.unloads, 0, `${what}: not before eight seconds`);
    await h.clock.advance(3100);
    assert.deepEqual([h.player.unloads, h.player.loads.at(-1).start, h.video.paused], [1, 50, false], what);
  }
});

test('playback that is paused, has ended or still moves is not stuck', async t => {
  const h = await harness(t);
  await h.playback.start(); h.video.currentTime = 35;
  await h.clock.advance(6000); h.video.pause(); await h.clock.advance(60000);
  await h.video.play(); await h.clock.advance(7000);
  assert.equal(h.player.unloads, 0, 'a pause starts the eight seconds again');
  h.video.emit('waiting'); await playOn(h, 40);
  assert.equal(h.player.unloads, 0, 'moving');
  h.video.ended = true; await h.clock.advance(60000);
  assert.equal(h.player.unloads, 0, 'ended');
});

test('a live stall that the edge does not end is reloaded, also when the jump there never completes', async t => {
  for (const moves of [false, true]) for (const seeks of [false, true]) {
    const h = await harness(t, { live: true }), name = `range moves ${moves}, seek hangs ${seeks}`;
    await h.playback.start(); await h.clock.advance(1000);
    h.video.currentTime = 99; h.video.emit('waiting');
    let jumps = 0, last = 99;
    const reloads = await reloadsWithin(h, 100, () => {
      if (moves) h.player.range = { start: h.player.range.start + 1, end: h.player.range.end + 1 };
      if (h.player.unloads) { // each reload goes to the edge, and nothing comes there
        if (h.player.unloads !== h.seen) { h.seen = h.player.unloads; h.behind = h.player.range.end - h.video.currentTime; assert.ok(h.behind <= 2, `${name}: reloaded ${h.behind} s behind`); }
        return;
      }
      if (h.video.currentTime !== last) { jumps++; last = h.video.currentTime; h.video.seeking = seeks; h.video.emit('waiting'); }
    });
    assert.equal(jumps, 1, `${name}: one jump`);
    assert.ok(reloads.length >= 3 && reloads[0] >= 16 && reloads[0] <= 20, `${name}: ${reloads}`);
  }
});

test('a live stream that is stuck at its edge is reloaded at once, there', async t => {
  const h = await harness(t, { live: true });
  await h.playback.start(); await h.clock.advance(1000);
  h.video.currentTime = 99.5; h.video.emit('waiting');
  await h.clock.advance(10000);
  assert.equal(h.player.unloads, 1);
  assert.ok(Math.abs(h.video.currentTime - 99.5) < 0.01);
});

test('after the jump to the edge, a place the viewer picks, or one reached by playing on, is kept by a reload', async t => {
  for (const [name, go] of Object.entries({
    seek: async h => { h.playback.seek(50); },
    'playing on': async h => { await playOn(h, 9); h.player.range = { start: 10, end: 150 }; },
  })) {
    const h = await harness(t, { live: true });
    await h.playback.start(); await h.clock.advance(1000);
    h.video.currentTime = 95; h.video.emit('waiting');
    await h.clock.advance(9000);
    assert.deepEqual([h.player.unloads, h.video.currentTime], [0, 99.5], `${name}: jumped`);
    await go(h);
    const at = h.video.currentTime;
    await h.clock.advance(11000);
    assert.deepEqual([h.player.unloads, h.player.loads.at(-1).start], [1, at], name);
  }
});

// A live session whose source lists segments up to `listed`, all buffered.
function lists(h, listed, { buffered = listed, type = 'video' } = {}) {
  const refs = end => Array.from({ length: end / 2 }, (_, i) => ({ getStartTime: () => i * 2, getEndTime: () => i * 2 + 2 }));
  const other = type === 'video' ? 'audio' : 'video';
  h.player.tracks = [{ id: 3, active: true }];
  h.player.manifest = { variants: [{ id: 3, [type]: { segmentIndex: refs(listed) }, [other]: { segmentIndex: refs(listed + 20) } }] };
  h.player.buffered = { [type]: [{ start: 0, end: buffered }], [other]: [{ start: 0, end: buffered }] };
}

test('a live stream whose source lists nothing more is waited for, not reloaded', async t => {
  for (const type of ['video', 'audio']) {
    const h = await harness(t, { live: true });
    await h.playback.start(); await h.clock.advance(1000);
    h.video.currentTime = 94.4; lists(h, 96, { type });
    await h.clock.advance(11000);
    assert.equal(h.state().busy, true, 'the spinner says that it waits');
    assert.deepEqual(await reloadsWithin(h, 300), [], type);
    assert.equal(h.video.currentTime, 94.4);
    assert.equal(h.events.filter(e => e.type === 'toast').length, 0);
    // It comes back: eight seconds for what is listed now to arrive.
    lists(h, 98, { type, buffered: 96 });
    await h.clock.advance(7000);
    assert.deepEqual([h.player.unloads, h.video.currentTime], [0, 94.4], `${type}: not while the next segment is fetched`);
    lists(h, 98, { type }); await playOn(h, 1);
    assert.equal(h.state().busy, false);
    await h.clock.advance(60000);
    assert.equal(h.player.unloads, 0, `${type}: it can stop again`);
    // More is listed and does not play.
    lists(h, 120, { type, buffered: 98 });
    await h.clock.advance(12000);
    assert.ok(h.player.unloads || h.video.currentTime > 99, `${type}: recovered`);
  }
});

// A live session of which the `type` list ends at `ended` and is buffered to
// `buffered`, and the other list ends at `other` and is buffered to there.
function listsApart(h, type, ended, other, buffered = ended) {
  const refs = end => Array.from({ length: end / 2 }, (_, i) => ({ getStartTime: () => i * 2, getEndTime: () => i * 2 + 2 }));
  const rest = type === 'video' ? 'audio' : 'video';
  h.player.tracks = [{ id: 3, active: true }];
  h.player.manifest = { variants: [{ id: 3, [type]: { segmentIndex: refs(ended) }, [rest]: { segmentIndex: refs(other) } }] };
  h.player.buffered = { [type]: [{ start: 0, end: buffered }], [rest]: [{ start: 0, end: other }] };
}

test('a live stream of which the audio or the video lists nothing more while the other goes on is waited for, not reloaded', async t => {
  for (const type of ['audio', 'video']) {
    const h = await harness(t, { live: true });
    await h.playback.start(); await h.clock.advance(1000);
    h.video.currentTime = 94.4;
    // The other list grows by a segment every 2 s and all of it is buffered.
    let other = 100;
    for (let s = 0; s < 120; s += 2) {
      listsApart(h, type, 96, other);
      await h.clock.advance(2000);
      other += 2;
    }
    assert.equal(h.state().busy, true, `${type}: the spinner says that it waits`);
    assert.deepEqual([h.player.unloads, h.video.currentTime], [0, 94.4], `${type}: not reloaded in two minutes`);
    assert.equal(h.events.filter(e => e.type === 'toast').length, 0, type);
    // It comes back. The patience counts from the last look that found the
    // list ended, here one second before more was listed.
    listsApart(h, type, 98, other, 96);
    await h.clock.advance(5000);
    assert.deepEqual([h.player.unloads, h.video.currentTime], [0, 94.4], `${type}: not while the next segment is fetched`);
    listsApart(h, type, 98, other); await playOn(h, 1);
    assert.equal(h.state().busy, false, type);
    // More of it is listed and does not play, and the other list goes on.
    const at = h.video.currentTime;
    for (let s = 0; s < 24; s += 2) {
      listsApart(h, type, 120, other, 98);
      await h.clock.advance(2000);
      other += 2;
    }
    assert.ok(h.player.unloads || h.video.currentTime !== at, `${type}: recovered`);
  }
});

// Segments of 2 s from `from` to `to`.
const twoSeconds = (from, to) => Array.from({ length: (to - from) / 2 }, (_, i) => ({ getStartTime: () => from + i * 2, getEndTime: () => from + i * 2 + 2 }));
// A session whose audio lists `audio` and whose video lists `video`, with
// what is buffered of each as [start, end].
function holed(h, { audio, video, buffered }) {
  h.player.tracks = [{ id: 3, active: true }];
  h.player.manifest = { variants: [{ id: 3, audio: { segmentIndex: audio }, video: { segmentIndex: video } }] };
  h.player.buffered = Object.fromEntries(Object.entries(buffered).map(([type, [start, end]]) => [type, [{ start, end }]]));
}

// A VOD of which the playing variant lists nothing, as Shaka gives one whose
// segments it all dropped while parsing.
const NOTHING_TO_PLAY = '這部影片沒有可以播放的內容。';
const listsNothing = h => holed(h, { audio: [], video: [], buffered: {} });
const errors = h => h.events.filter(e => e.type === 'error');

test('a VOD whose playing variant lists no segment says at once that it has nothing to play, and is not reloaded', async t => {
  const h = await harness(t);
  listsNothing(h);
  await h.playback.start();
  assert.deepEqual(errors(h), [{ type: 'error', message: NOTHING_TO_PLAY, detail: '', retry: false }]);
  assert.deepEqual([h.state().ready, h.events.some(e => e.type === 'loaded')], [false, false]);
  assert.deepEqual(await reloadsWithin(h, 125), []);
  assert.deepEqual([toasts(h).length, errors(h).length], [0, 1]);
});

test('a VOD with a segment in one list, and a live stream with none, get no error from the load', async t => {
  const vod = await harness(t);
  holed(vod, { audio: [], video: twoSeconds(0, 2), buffered: {} });
  await vod.playback.start();
  assert.deepEqual([vod.state().ready, errors(vod)], [true, []]);
  const live = await harness(t, { live: true });
  listsNothing(live);
  await live.playback.start();
  assert.deepEqual([live.state().ready, errors(live)], [true, []]);
});

test('a VOD that lists nothing once it is loaded again says so, and is not reloaded after that', async t => {
  const h = await harness(t);
  holed(h, { audio: twoSeconds(0, 100), video: twoSeconds(0, 100), buffered: { audio: [0, 56], video: [0, 56] } });
  h.player.loadHandler = async attempt => { if (attempt === 2) listsNothing(h); };
  await h.playback.start(); await h.clock.advance(1000);
  assert.deepEqual(errors(h), []);
  h.video.currentTime = 50;
  assert.equal((await reloadsWithin(h, 12)).length, 1);
  assert.deepEqual(errors(h), [{ type: 'error', message: NOTHING_TO_PLAY, detail: '', retry: false }]);
  const toasted = toasts(h).length;
  assert.deepEqual(await reloadsWithin(h, 125), []);
  // Something other than the page's own controls makes the element play.
  h.video.paused = false;
  assert.deepEqual(await reloadsWithin(h, 125), [], 'with the element playing');
  assert.deepEqual([h.player.loads.length, toasts(h).length, errors(h).length], [2, toasted, 1]);
});

test('a live stream whose audio is listed again only beyond the video it has buffered is sought there, and reloaded if it stands there too', async t => {
  const h = await harness(t, { live: true });
  // The audio's list and buffer have a hole from 56 to 216. The video is
  // buffered to 146, 90 s after the playhead.
  const at = (audio, audioBuffered, edge) => {
    holed(h, { audio, video: twoSeconds(0, edge), buffered: { audio: audioBuffered, video: [18, 146] } });
    h.player.range = { start: 0, end: edge - 2 };
  };
  await h.playback.start(); await h.clock.advance(1000);
  h.video.currentTime = 55.5;
  for (let edge = 180; edge < 224; edge += 2) { at(twoSeconds(0, 56), [18, 56], edge); await h.clock.advance(2000); }
  assert.deepEqual([h.player.unloads, h.state().awaitsSource], [0, true], 'while the audio lists nothing more');
  const back = [...twoSeconds(0, 56), ...twoSeconds(216, 218)];
  at(back, [18, 56], 260);
  // The last look that found the audio's list ended was one second earlier.
  assert.deepEqual(await reloadsWithin(h, 6), []);
  assert.equal(h.video.currentTime, 55.5, 'not before the patience is over');
  assert.deepEqual(await reloadsWithin(h, 1), []);
  // The seek range ends at 258, so the start of the returned audio is inside it
  // and behind the live edge.
  assert.deepEqual([h.video.currentTime, h.player.loads.length, toasts(h).length], [216, 1, 0]);
  // Nothing arrives there.
  assert.deepEqual(await reloadsWithin(h, 12), [8]);
  assert.deepEqual([h.player.loads.length, h.player.loads.at(-1).start], [2, 216]);
  assert.deepEqual(toasts(h).map(e => e.message), ['播放卡住，正在嘗試恢復…']);
});

test('a live stream is sought no further than its seek range reaches when its audio is listed again beyond it', async t => {
  const h = await harness(t, { live: true });
  await h.playback.start(); await h.clock.advance(1000);
  h.player.range = { start: 0, end: 210 };
  h.video.currentTime = 55.5;
  holed(h, { audio: [...twoSeconds(0, 56), ...twoSeconds(216, 218)], video: twoSeconds(0, 226), buffered: { audio: [18, 56], video: [18, 146] } });
  assert.deepEqual(await reloadsWithin(h, 9), []);
  assert.deepEqual([h.video.currentTime, h.player.loads.length, toasts(h).length], [209.5, 1, 0]);
});

test('a VOD that stands before a hole in its audio is reloaded where it stands, not sought past the hole', async t => {
  const h = await harness(t);
  await h.playback.start(); await h.clock.advance(1000);
  h.video.currentTime = 55.5;
  holed(h, { audio: [...twoSeconds(0, 56), ...twoSeconds(80, 100)], video: twoSeconds(0, 100), buffered: { audio: [0, 56], video: [0, 100] } });
  assert.deepEqual(await reloadsWithin(h, 12), [9]);
  assert.deepEqual([h.player.loads.at(-1).start, h.video.currentTime, toasts(h).length], [55.5, 55.5, 1]);
});

test('a live stream that stands outside its seek range goes to the edge and is then reloaded, whatever hole lies ahead there', async t => {
  const h = await harness(t, { live: true });
  await h.playback.start(); await h.clock.advance(1000);
  h.player.range = { start: 40, end: 100 };
  h.video.currentTime = 20;
  holed(h, { audio: [...twoSeconds(0, 56), ...twoSeconds(216, 218)], video: twoSeconds(0, 226), buffered: { audio: [0, 56], video: [0, 146] } });
  assert.deepEqual(await reloadsWithin(h, 9), []);
  assert.deepEqual([h.video.currentTime, toasts(h).length], [99.5, 0], 'at the edge');
  assert.equal((await reloadsWithin(h, 10)).length, 1);
  assert.ok(Math.abs(h.video.currentTime - 99.5) < 0.01);
  assert.equal(toasts(h).length, 1);
});

test('a live stream that waits for its source says so, and not while it is paused, once more is listed, or while the network is waited for', async t => {
  const told = h => h.events.filter(e => e.type === 'state').at(-1).state.awaitsSource;
  const h = await harness(t, { live: true });
  await h.playback.start(); await h.clock.advance(1000);
  // Both lists end at 96 and are buffered to there.
  h.video.currentTime = 94.4; listsApart(h, 'audio', 96, 96);
  await h.clock.advance(3000);
  assert.deepEqual([h.state().busy, h.state().awaitsSource, told(h)], [true, false, false], 'a wait of three seconds');
  await h.clock.advance(8000);
  assert.deepEqual([h.state().busy, h.state().awaitsSource, told(h)], [true, true, true], 'the whole source');
  // The viewer holds the progress bar: the spinner is not shown, nor the words.
  h.context.isDragging = true;
  await h.clock.advance(2000);
  assert.deepEqual([h.state().busy, h.state().awaitsSource, told(h)], [false, false, false], 'held');
  h.context.isDragging = false;
  await h.clock.advance(2000);
  assert.deepEqual([h.state().busy, h.state().awaitsSource, told(h)], [true, true, true], 'let go');
  // An unload pauses the element without a pause event.
  h.video.paused = true;
  await h.clock.advance(2000);
  assert.deepEqual([h.state().awaitsSource, told(h)], [false, false], 'paused without an event');
  h.video.paused = false;
  await h.clock.advance(2000);
  assert.deepEqual([h.state().awaitsSource, told(h)], [true, true]);
  h.video.paused = true; h.video.emit('pause');
  assert.deepEqual([h.state().awaitsSource, told(h)], [false, false], 'paused');
  h.video.paused = false; h.video.emit('play');
  await h.clock.advance(2000);
  assert.deepEqual([h.state().awaitsSource, told(h)], [true, true], 'played again at the same place, after the next look');
  // More is listed and not yet buffered: the next look does not answer 'source'.
  listsApart(h, 'audio', 98, 98, 96); h.player.buffered.video = [{ start: 0, end: 96 }];
  await h.clock.advance(2000);
  assert.deepEqual([h.state().busy, h.state().awaitsSource, told(h)], [true, false, false], 'more is listed');

  for (const type of ['audio', 'video']) {
    const one = await harness(t, { live: true });
    await one.playback.start(); await one.clock.advance(1000);
    one.video.currentTime = 94.4;
    for (let other = 100; other < 112; other += 2) { listsApart(one, type, 96, other); await one.clock.advance(2000); }
    assert.deepEqual([one.state().busy, one.state().awaitsSource, told(one)], [true, true, true], `${type} alone`);
    // The playhead moves: said no longer, before the next look.
    one.video.currentTime += 1; one.video.emit('timeupdate');
    assert.deepEqual([one.state().awaitsSource, told(one)], [false, false], `${type}: it plays on`);
    // The video reports that it waits again, before a look at the standstill.
    one.video.emit('waiting');
    assert.deepEqual([one.state().busy, one.state().awaitsSource, told(one)], [true, false, false], `${type}: it waits anew`);
  }

  const owed = await standing(t, { live: true, ahead: 1 });
  owed.player.request(SEGMENT, segmentRequest());
  await owed.clock.advance(12000);
  assert.deepEqual([owed.state().busy, owed.state().awaitsSource, owed.player.unloads], [true, false, 0], 'the network');
});

test('the words of a live stream that waits for its source stay while a segment request is on its way', async t => {
  const h = await harness(t, { live: true });
  await h.playback.start(); await h.clock.advance(1000);
  h.video.currentTime = 94.4; listsApart(h, 'audio', 96, 96);
  await h.clock.advance(11000);
  assert.equal(h.state().awaitsSource, true);
  const from = h.events.length;
  h.player.request(SEGMENT, segmentRequest());
  await h.clock.advance(12000);
  const told = h.events.slice(from).filter(e => e.type === 'state').map(e => e.state.awaitsSource);
  assert.deepEqual([...new Set(told)], [true], 'said at every state published in six looks');
  assert.deepEqual([h.state().busy, h.player.unloads], [true, 0]);
});

test('a viewer beyond what a live source makes is taken back once it makes more', async t => {
  const h = await harness(t, { live: true });
  await h.playback.start(); await h.clock.advance(1000);
  lists(h, 40); h.player.buffered = { video: [], audio: [] }; h.video.currentTime = 99.5; h.video.seeking = true; h.video.emit('seeking');
  assert.deepEqual(await reloadsWithin(h, 60), []);
  lists(h, 44);
  assert.equal((await reloadsWithin(h, 12)).length, 1);
});

test('a live stream that waits for its source still ends when its channel turns VOD', async t => {
  const h = await harness(t, { live: true });
  await h.playback.start(); await h.clock.advance(1000);
  h.video.currentTime = 95.6; lists(h, 96);
  await h.clock.advance(40000);
  h.player.live = false;
  await h.clock.advance(16000);
  assert.deepEqual([h.state().liveEnded, h.player.unloads], [true, 0]);
});

test('a reload that has nothing to play is followed by others, one at a time, and none gives up', async t => {
  const h = await harness(t);
  await h.playback.start(); h.video.currentTime = 35;
  // As in a browser with no data: play() is settled by data or an unload.
  let abort = null;
  const unload = h.player.unload.bind(h.player);
  h.player.unload = async () => { if (abort) abort(new Error('interrupted by a new load request')); await unload(); };
  h.video.playHandler = () => { h.video.paused = false; return new Promise((_, reject) => { abort = reject; }); };
  let loading = 0, most = 0;
  h.player.loadHandler = async () => { most = Math.max(most, ++loading); await new Promise(r => h.clock.setTimeout(r, 1500)); loading--; };
  const at = await reloadsWithin(h, 300, () => assert.equal(h.state().loading, loading > 0, 'loading says whether a reload is under way'));
  assert.deepEqual([at.length, most], [10, 1], `${at}`);
  assert.ok(at.slice(1).every((s, i) => s - at[i] >= (i ? 30 : 16)), `${at}`);
  assert.equal(h.events.filter(e => e.type === 'error').length, 0);
  assert.deepEqual([h.state().loading, h.video.currentTime], [false, 35]);
});

test('a reload that is slow or retried is not joined by one for a standstill', async t => {
  const h = await harness(t);
  await h.playback.start(); h.video.currentTime = 35;
  h.player.unload = async () => { h.player.unloads++; }; // and the video is not paused by it
  h.player.loadHandler = async () => { await new Promise(r => h.clock.setTimeout(r, 40000)); };
  h.player.emit('error', { severity: 2 });
  await h.clock.advance(39000);
  assert.deepEqual([h.player.unloads, h.player.loads.length], [1, 2]);
});

test('a play() that is given up late does not disturb the reload after it', async t => {
  const h = await harness(t);
  await h.playback.start(); h.video.currentTime = 35;
  const aborts = [];
  h.video.playHandler = () => { h.video.paused = false; return new Promise((_, reject) => { aborts.push(reject); }); };
  await reloadsWithin(h, 12);
  assert.equal(h.state().busy, true, 'the spinner shows while there is nothing to play yet');
  const at = await reloadsWithin(h, 240, s => { if (aborts.length > 1 && s % 5 === 0) aborts.shift()(new Error('interrupted')); });
  assert.ok(at.length >= 6 && at.slice(2).every((s, i) => s - at[i + 1] >= 30), `${at}`);
  assert.equal(h.events.filter(e => e.type === 'error').length, 0);
});

test('a VOD that stands at its very end is left there', async t => {
  const h = await harness(t);
  await h.playback.start(); h.video.currentTime = 99.95; h.video.emit('waiting');
  assert.deepEqual(await reloadsWithin(h, 120), []);
  h.video.currentTime = 98; // and before it, it is recovered
  assert.equal((await reloadsWithin(h, 12)).length, 1);
  for (const duration of [NaN, Infinity]) { // where the end is is not known
    const unknown = await harness(t);
    unknown.video.duration = duration;
    await unknown.playback.start(); unknown.video.currentTime = 35;
    assert.equal((await reloadsWithin(unknown, 12)).length, 1, `${duration}`);
  }
});

test('a live stream with listed segments still to fetch is recovered, however near their end', async t => {
  const h = await harness(t, { live: true });
  await h.playback.start(); await h.clock.advance(1000);
  h.video.currentTime = 94.4; lists(h, 98, { buffered: 96 });
  await h.clock.advance(11000);
  assert.equal(h.video.currentTime, 99.5);
});

test('a standstill neither hastens a reload that is due nor starts one after the last was given up', async t => {
  const h = await harness(t);
  await h.playback.start(); h.video.currentTime = 35; h.video.emit('waiting');
  await h.clock.advance(7500); h.player.emit('error', { severity: 2 });
  await h.clock.advance(900); assert.equal(h.player.unloads, 0);
  h.player.unload = async () => { h.player.unloads++; };
  h.player.loadHandler = async () => { throw new Error('offline'); };
  await h.clock.advance(400000);
  assert.deepEqual([h.player.unloads, h.events.filter(e => e.type === 'error').length], [6, 1]);
});

test('reloads that bring nothing to play come at longer intervals, until playback goes on or the viewer seeks', async t => {
  const h = await harness(t);
  await h.playback.start(); h.video.currentTime = 35; h.video.emit('waiting');
  const gaps = at => at.map((s, i) => s - (at[i - 1] || 0));
  const near = (got, want, what) => {
    assert.equal(got.length, want.length, `${what}: ${got}`);
    got.forEach((g, i) => assert.ok(g >= want[i] && g <= want[i] + 3, `${what}: ${got}, want ${want}`));
  };
  near(gaps(await reloadsWithin(h, 125)), [8, 16, 30, 30, 30], 'stuck');
  assert.equal(h.events.filter(e => e.type === 'error').length, 0, 'it never gives up');
  await playOn(h, 3);
  near(await reloadsWithin(h, 34), [30], 'the few seconds a reload can bring are not playing on');
  await playOn(h, 12);
  near(gaps(await reloadsWithin(h, 28)), [8, 16], 'after it played on');
  h.playback.seek(20);
  near(await reloadsWithin(h, 12), [8], 'after a seek of the viewer');
});

test('autoplay falls back to muted playback and notifies the page', async t => {
  const h = await harness(t);
  h.video.playHandler = async () => { if (!h.video.muted) throw Object.assign(new Error('gesture required'), { name: 'NotAllowedError' }); };
  await h.playback.start();
  assert.equal(h.video.paused, false); assert.equal(h.video.muted, true);
  assert.deepEqual(h.events.findLast(e => e.type === 'autoplay'), { type: 'autoplay', started: true, muted: true });
  assert.equal(h.player.unloads, 0);
});

test('blocked muted autoplay waits for a gesture instead of reloading', async t => {
  const h = await harness(t);
  h.video.playHandler = async () => { throw Object.assign(new Error('gesture required'), { name: 'NotAllowedError' }); };
  await h.playback.start(); await h.clock.advance(60000);
  assert.equal(h.video.paused, true); assert.equal(h.video.muted, false);
  assert.equal(h.events.findLast(e => e.type === 'autoplay').blocked, true);
  assert.equal(h.player.unloads, 0);
  h.video.playHandler = async () => {};
  const result = await h.playback.play();
  assert.equal(result.ok, true); assert.equal(h.video.paused, false);
});

test('Live becoming VOD changes streaming config and stops Live timers', async t => {
  const h = await harness(t, { live: true });
  await h.playback.start(); await h.clock.advance(400);
  h.player.live = false;
  await h.clock.advance(4600);
  assert.equal(h.state().live, false);
  assert.equal(h.player.configs.findLast(c => c.streaming).streaming.liveSync.enabled, false);
  const progressCount = h.events.filter(e => e.type === 'progress').length;
  await h.clock.advance(5000);
  assert.equal(h.events.filter(e => e.type === 'progress').length, progressCount);
});

// A live session at 95 of 100 whose channel has just turned VOD.
async function turnedSession(t, { poll = true } = {}) {
  const h = await harness(t, { live: true });
  await h.playback.start();
  h.video.currentTime = 95;
  h.player.live = false;
  if (poll) await h.clock.advance(5000);
  h.ended = () => ({ liveEnded: h.state().liveEnded, paused: h.video.paused, busy: h.state().busy, unloads: h.player.unloads });
  return h;
}
const LIVE_ENDED = { liveEnded: true, paused: true, busy: false, unloads: 0 };

test('a session stuck when its channel turned VOD ends instead of reloading, whatever the video reported', async t => {
  for (const [name, report] of Object.entries(STILL)) {
    const h = await turnedSession(t);
    assert.deepEqual([h.state().live, h.state().liveEnded], [false, false], `${name}: turning alone ends nothing`);
    report(h);
    await h.clock.advance(6000);
    assert.equal(h.state().liveEnded, false, `${name}: not before eight seconds`);
    await h.clock.advance(6000);
    assert.deepEqual(h.ended(), LIVE_ENDED, name);
    await h.clock.advance(120000);
    assert.deepEqual(h.ended(), LIVE_ENDED, `${name}: nothing more is tried`);
  }
});

test('a session that still plays when its channel turned VOD goes on to its end, and the end says the live stream is over', async t => {
  const h = await turnedSession(t);
  for (let at = 96; at < 126; at++) { h.video.currentTime = at; await h.clock.advance(1000); }
  assert.deepEqual([h.state().liveEnded, h.video.paused, h.player.unloads], [false, false, 0]);
  h.video.paused = true; h.video.emit('ended');
  assert.deepEqual(h.ended(), LIVE_ENDED);
  // The end can come before the next look at the mode.
  const early = await turnedSession(t, { poll: false });
  early.video.paused = true; early.video.emit('ended');
  assert.deepEqual(early.ended(), LIVE_ENDED);
  // A stream that was a VOD from the start just ends.
  const vod = await harness(t);
  await vod.playback.start(); vod.video.paused = true; vod.video.emit('ended');
  assert.equal(vod.state().liveEnded, false);
});

test('a critical error or a stall noticed before the mode ends the session too, without a reload', async t => {
  const failed = await turnedSession(t, { poll: false });
  failed.player.emit('error', { severity: 2 });
  await failed.clock.advance(1000);
  assert.deepEqual(failed.ended(), LIVE_ENDED);
  assert.equal(failed.events.filter(e => e.type === 'toast').length, 0, 'no retry is announced');
  const stalled = await harness(t, { live: true });
  await stalled.playback.start(); stalled.video.currentTime = 95;
  await playOn(stalled, 3); stalled.video.emit('waiting');
  // The mode is read every 5 s and the watchdog looks every 2 s: at 12 s the
  // stall is old enough, and the turn at 11 s has not been noticed yet.
  await stalled.clock.advance(8000); stalled.player.live = false;
  await stalled.clock.advance(1000);
  assert.equal(stalled.player.unloads, 0);
  assert.equal(stalled.state().liveEnded, true);
});

test('a channel that turns VOD while a reload is due ends the session instead', async t => {
  // The reload is due a second after the error; the mode is read every 5 s.
  for (const [name, errorAt] of [['noticed by the poll', 4200], ['not noticed yet', 1000]]) {
    const h = await harness(t, { live: true });
    await h.playback.start(); h.video.currentTime = 95;
    await h.clock.advance(errorAt);
    h.player.emit('error', { severity: 2 });
    await h.clock.advance(300); h.player.live = false;
    await h.clock.advance(2000);
    assert.deepEqual([h.state().liveEnded, h.video.paused, h.player.unloads, h.player.loads.length], [true, true, 0, 1], name);
    await h.clock.advance(60000);
    assert.deepEqual([h.player.unloads, h.player.loads.length], [0, 1], name);
  }
});

test('a paused, seeking or dragged session that turned VOD is not stuck', async t => {
  const h = await turnedSession(t);
  h.video.pause(); await h.clock.advance(20000);
  assert.equal(h.state().liveEnded, false, 'paused');
  h.video.paused = false; h.video.seeking = true;
  for (let at = 60; at < 80; at++) { h.video.currentTime = at; await h.clock.advance(1000); }
  assert.equal(h.state().liveEnded, false, 'seeking on');
  h.video.seeking = false; h.context.isDragging = true; await h.clock.advance(20000);
  assert.equal(h.state().liveEnded, false, 'dragged');
  h.context.isDragging = false; await h.clock.advance(12000);
  assert.equal(h.state().liveEnded, true);
});

test('a reload that finds the channel turned VOD shows the end and does not play at the old position', async t => {
  const h = await harness(t, { live: true });
  await h.playback.start(); h.video.currentTime = 50;
  h.player.loadHandler = async () => { h.player.live = false; };
  h.player.emit('error', { severity: 2 });
  await h.clock.advance(1000);
  assert.deepEqual([h.state().liveEnded, h.video.paused, h.player.unloads], [true, true, 1]);
  assert.deepEqual([h.video.played.length, h.state().live, h.state().loading], [1, false, false]);
  await h.clock.advance(60000);
  assert.equal(h.player.unloads, 1);
});

test('a VOD that a reload found is an ordinary VOD once the viewer plays it', async t => {
  const found = async () => {
    const h = await harness(t, { live: true });
    await h.playback.start(); h.video.currentTime = 50;
    h.player.loadHandler = async () => { h.player.live = false; };
    h.player.emit('error', { severity: 2 });
    await h.clock.advance(1000);
    assert.equal(h.state().liveEnded, true, 'the end is said first');
    h.playback.seek(30);
    assert.equal(h.state().face, 'play', 'the video is paused');
    await h.playback.play(); await playOn(h, 10);
    assert.deepEqual([h.state().liveEnded, h.player.unloads], [false, 1]);
    return h;
  };
  for (const [name, stop] of Object.entries({ ...STILL, 'a critical error': h => h.player.emit('error', { severity: 2 }) })) {
    const h = await found(), at = h.video.currentTime;
    stop(h); await h.clock.advance(name === 'a critical error' ? 2000 : 12000);
    assert.deepEqual([h.state().liveEnded, h.video.paused, h.player.unloads, h.player.loads.at(-1).start], [false, false, 2, at], name);
  }
  const end = await found();
  end.video.paused = true; end.video.emit('ended');
  assert.equal(end.state().liveEnded, false, 'its end is a VOD\'s');
  const short = await found();
  shortAudio(short.player); short.video.currentTime = 9.97; short.video.emit('waiting');
  await short.clock.advance(6000);
  assert.equal(short.state().audioOver, true, 'and a short audio is told');
});

test('a live session that is unloaded for a reload has not turned VOD', async t => {
  // Shaka's isLive() is false while nothing is loaded.
  const h = await harness(t, { live: true });
  await h.playback.start(); h.video.currentTime = 99.5;
  const unload = h.player.unload.bind(h.player);
  h.player.unload = async () => { h.player.live = false; await unload(); };
  h.player.loadHandler = async attempt => { if (attempt <= 6) throw new Error('offline'); h.player.live = true; };
  h.player.emit('error', { severity: 2 });
  await h.clock.advance(18000);
  assert.deepEqual([h.player.loads.length, h.state().live, h.state().liveEnded, h.video.paused], [7, true, false, false]);
  await h.clock.advance(5000);
  assert.equal(h.state().liveEnded, false);
});

test('watching from the start loads the VOD from its beginning and plays it as any other VOD', async t => {
  const h = await turnedSession(t);
  await h.clock.advance(12000);
  assert.equal(h.state().liveEnded, true);
  // The first load fails five times: the retry still plays.
  h.player.loadHandler = async attempt => { if (attempt <= 6) throw new Error('offline'); };
  h.playback.watchFromStart(); await settle();
  assert.deepEqual([h.state().liveEnded, h.state().loading], [false, true]);
  await h.clock.advance(18000);
  assert.deepEqual(h.player.loads.slice(1).map(l => l.start), Array(6).fill(undefined));
  assert.deepEqual([h.video.paused, h.video.currentTime, h.state().live, h.state().liveEnded], [false, 0, false, false]);
  // A stall of the VOD is recovered at its position, as for a VOD opened now.
  h.video.currentTime = 35; h.video.emit('waiting');
  await h.clock.advance(10000);
  assert.deepEqual([h.player.loads.at(-1).start, h.state().liveEnded, h.video.paused], [35, false, false]);
});

test('going back or playing on takes the end away, a seek forward does not, and a still playhead brings it back', async t => {
  const h = await turnedSession(t);
  await h.clock.advance(12000);
  h.playback.seek(100);
  assert.equal(h.state().liveEnded, true, 'forward');
  h.playback.seek(40);
  assert.deepEqual([h.state().liveEnded, h.video.currentTime, h.video.paused], [false, 40, true], 'back');
  await h.playback.play();
  await h.clock.advance(12000);
  assert.deepEqual(h.ended(), LIVE_ENDED, 'still again');
  await h.video.play();
  await h.clock.advance(6000);
  assert.equal(h.state().liveEnded, false, 'resumed by the system, and given its eight seconds again');
  while (!h.state().liveEnded) await h.clock.advance(100);
  await h.video.play(); // before the next look at the playhead
  await h.clock.advance(7500);
  assert.equal(h.state().liveEnded, false, 'also when resumed at once');
  await h.clock.advance(4500);
  assert.equal(h.state().liveEnded, true, 'eight, not longer each time');
});

// ── The play control and the Live button ────────────────────────────────────
const refusal = name => async () => { throw Object.assign(new Error('refused'), { name }); };
// A VOD that played to its end, as a browser reports it.
async function endedVOD(t, { paused = true } = {}) {
  const h = await harness(t);
  await h.playback.start();
  Object.assign(h.video, { currentTime: 100, ended: true, paused });
  h.video.emit('ended');
  return h;
}

test('a press on the play control pauses a playing video and plays a paused one where it is', async t => {
  const h = await harness(t);
  await h.playback.start(); h.video.currentTime = 42;
  assert.equal(await h.playback.toggle(), 'paused');
  assert.deepEqual([h.video.paused, h.video.played.length], [true, 1]);
  assert.equal(await h.playback.toggle(), 'played');
  assert.deepEqual([h.video.paused, h.video.played.length, h.video.played[1].time], [false, 2, 42]);
});

test('a press on the play control that the browser refuses did nothing, and one it allows muted played', async t => {
  for (const name of ['NotAllowedError', 'NotSupportedError']) {
    const h = await harness(t);
    await h.playback.start(); h.video.pause();
    h.video.playHandler = refusal(name);
    assert.equal(await h.playback.toggle(), 'none', name);
    assert.equal(h.video.paused, true, name);
  }
  const h = await harness(t);
  await h.playback.start(); h.video.pause();
  h.video.playHandler = async () => { if (!h.video.muted) await refusal('NotAllowedError')(); };
  assert.equal(await h.playback.toggle(), 'played');
  assert.deepEqual([h.video.paused, h.video.muted], [false, true]);
});

test('a press on the play control at the end of a finite stream plays it from the beginning, also when the video does not say it is paused', async t => {
  for (const paused of [true, false]) {
    const h = await endedVOD(t, { paused });
    let pauses = 0;
    h.video.addEventListener('pause', () => pauses++);
    assert.equal(await h.playback.toggle(), 'played');
    assert.deepEqual([h.video.played.length, h.video.played[1].time, h.video.currentTime, pauses], [2, 0, 0, 0]);
  }
  // A seek the video refuses is logged, and it plays from where it is.
  const h = await endedVOD(t);
  Object.defineProperty(h.video, 'currentTime', { get: () => 100, set() { throw new Error('refused'); } });
  assert.equal(await h.playback.toggle(), 'played');
  assert.equal(h.video.played[1].time, 100);
  assert.deepEqual(console.warn.mock.calls.map(c => c.arguments[0]), ['[replay seek failed]']);
});

test('a replay press that the browser allows only muted plays from the beginning, muted', async t => {
  const h = await endedVOD(t);
  h.video.playHandler = async () => { if (!h.video.muted) await refusal('NotAllowedError')(); };
  assert.equal(await h.playback.toggle(), 'played');
  assert.deepEqual([h.video.currentTime, h.video.muted, h.video.paused], [0, true, false]);
  assert.deepEqual(h.video.played.at(-1), { time: 0, muted: true });
});

test('a press on the replay face while a reload is still unloading rewinds and plays the element', async t => {
  const h = await endedVOD(t), gate = deferred();
  const unload = h.player.unload.bind(h.player);
  h.player.unload = async () => { await gate.promise; await unload(); h.video.ended = false; };
  h.player.emit('error', { severity: 2 });
  await h.clock.advance(1000);
  assert.deepEqual([h.state().loading, h.state().face, h.player.unloads, h.player.loads.length], [true, 'replay', 0, 1]);
  assert.equal(await h.playback.toggle(), 'played');
  assert.deepEqual([h.video.currentTime, h.video.paused, h.video.played.length, h.video.played[1].time], [0, false, 2, 0]);
  gate.resolve(); await settle();
  assert.deepEqual([h.player.loads.length, h.state().loading, h.video.paused], [2, false, false]);
});

test('a press on the play control after the live stream ended loads the VOD and plays it from its start', async t => {
  const h = await turnedSession(t);
  await h.clock.advance(12000);
  assert.deepEqual([h.state().liveEnded, h.state().face], [true, 'replay']);
  assert.equal(await h.playback.toggle(), 'none');
  await settle();
  assert.deepEqual([h.player.unloads, h.player.loads.length, h.player.loads[1].start], [1, 2, undefined]);
  assert.deepEqual([h.video.paused, h.video.currentTime, h.state().liveEnded, h.state().face], [false, 0, false, 'pause']);
  assert.equal(h.video.played.at(-1).time, 0);
});

// A stream playing at 42 s, or paused there, with a reload under way whose
// load waits for reload.resolve(). calls has the plays and pauses the element
// is asked for from then on, faces the face of each state since the error. Its
// play() stops the video being paused in the call itself, as a browser does.
async function reloading(t, { paused = false, live = false } = {}) {
  const h = await harness(t, { live });
  await h.playback.start(); h.video.currentTime = 42;
  if (paused) h.video.pause();
  h.reload = deferred();
  h.player.loadHandler = () => h.reload.promise;
  const from = h.events.length;
  h.faces = () => h.events.slice(from).filter(e => e.type === 'state').map(e => e.state.face);
  h.player.emit('error', { severity: 2 });
  await h.clock.advance(1000);
  assert.deepEqual([h.player.loads.length, h.state().loading, h.video.paused], [2, true, true]);
  h.calls = [];
  for (const name of ['play', 'pause']) {
    const original = h.video[name];
    h.video[name] = () => {
      h.calls.push(name);
      if (name === 'play') h.video.paused = false;
      return original.call(h.video);
    };
  }
  h.end = async () => { h.reload.resolve(); await settle(); };
  return h;
}

test('the play control keeps its face through a reload nobody presses it in', async t => {
  for (const [paused, face] of [[false, 'pause'], [true, 'play']]) {
    const h = await reloading(t, { paused });
    assert.equal(h.faces().length > 0, true);
    await h.end();
    assert.deepEqual([...new Set(h.faces())], [face]);
    assert.deepEqual([h.video.paused, h.state().loading, h.video.currentTime], [paused, false, 42]);
    assert.deepEqual(h.calls, paused ? [] : ['play']);
  }
});

test('each press on the play control while a reload loads flips what the load ends in, shows it at once and leaves the element alone', async t => {
  for (const paused of [false, true]) {
    for (const presses of [1, 2]) {
      const h = await reloading(t, { paused });
      let plays = !paused;
      for (let i = 0; i < presses; i++) {
        plays = !plays;
        const before = h.faces().length;
        assert.equal(await h.playback.toggle(), plays ? 'played' : 'paused');
        assert.deepEqual(h.faces().slice(before), [plays ? 'pause' : 'play']);
      }
      assert.deepEqual(h.calls, []);
      await h.end();
      const name = `paused ${paused}, ${presses} presses`;
      assert.deepEqual([h.video.paused, h.calls], [!plays, plays ? ['play'] : []], name);
      assert.deepEqual([h.state().loading, h.state().face], [false, plays ? 'pause' : 'play'], name);
      // The load has ended: a press is the element's again.
      assert.equal(await h.playback.toggle(), plays ? 'paused' : 'played', name);
      assert.equal(h.calls.at(-1), plays ? 'pause' : 'play', name);
    }
  }
});

test('the Live button while a paused live channel reloads makes the load end playing, and does nothing while the reload is to play', async t => {
  const h = await reloading(t, { paused: true, live: true });
  h.player.range = { start: 0, end: 0 }; // what Shaka gives with nothing loaded
  h.video.currentTime = 0;
  assert.equal(await h.playback.goLive(), 'played');
  assert.deepEqual([h.calls, h.state().face], [[], 'pause']);
  assert.equal(await h.playback.goLive(), 'none');
  h.player.range = { start: 10, end: 100 };
  await h.end();
  assert.deepEqual([h.calls, h.video.paused], [['play'], false]);
});

test('the Live button of a channel behind the edge seeks during a reload, and plays by the reload when that was to stay paused', async t => {
  for (const [paused, did] of [[false, 'moved'], [true, 'played']]) {
    const h = await reloading(t, { paused, live: true });
    h.video.currentTime = 42;
    assert.equal(await h.playback.goLive(), did);
    assert.deepEqual([h.video.currentTime, h.calls, h.state().face], [99.5, [], 'pause']);
    await h.end();
    assert.deepEqual([h.calls, h.video.paused], [['play'], false]);
  }
});

test('a disposed reload leaves the face to the element', async t => {
  const h = await reloading(t);
  assert.equal(h.state().face, 'pause');
  await h.playback.dispose();
  assert.equal(h.state().face, 'play');
});

test('a pause pressed while the play a reload started is pending is kept by the retry that follows', async t => {
  const h = await harness(t);
  await h.playback.start(); h.video.currentTime = 42;
  let abort;
  h.video.playHandler = () => { h.video.paused = false; return new Promise((_, reject) => { abort = reject; }); };
  h.player.emit('error', { severity: 2 });
  await h.clock.advance(1000);
  assert.deepEqual([h.player.loads.length, h.state().loading, h.state().face], [2, false, 'pause']);
  h.video.playHandler = async () => {};
  assert.equal(await h.playback.toggle(), 'paused');
  abort(Object.assign(new Error('interrupted'), { name: 'AbortError' })); // what a pause does to it
  await h.clock.advance(5000);
  assert.deepEqual([h.player.loads.length, h.video.paused, h.video.played.length], [3, true, 1]);
});

test('a recovery that gives up hands the play control back to the element', async t => {
  const h = await harness(t);
  await h.playback.start();
  h.player.loadHandler = async () => { throw new Error('offline'); };
  h.player.emit('error', { severity: 2 });
  await h.clock.advance(100000);
  assert.equal(h.state().face, 'pause', 'between two reloads');
  await h.clock.advance(100000);
  assert.equal(h.events.findLast(e => e.type === 'error').retry, true);
  assert.deepEqual([h.video.paused, h.state().face], [true, 'play']);
  assert.equal(await h.playback.toggle(), 'played');
  assert.deepEqual([h.video.paused, h.state().face], [false, 'pause']);
});

test('the VOD that follows an ended live stream loads under a pause button, also when the video was at its end', async t => {
  const h = await turnedSession(t);
  h.video.paused = true; h.video.ended = true; h.video.emit('ended');
  assert.equal(h.state().face, 'replay');
  const unload = h.player.unload.bind(h.player), reload = deferred();
  h.player.unload = async () => { await unload(); h.video.ended = false; };
  h.player.loadHandler = () => reload.promise;
  await h.playback.toggle(); await settle();
  assert.deepEqual([h.state().loading, h.state().face], [true, 'pause']);
  reload.resolve(); await settle();
  assert.deepEqual([h.video.paused, h.state().face], [false, 'pause']);
});

// In a browser the load itself pauses the element, so what plays afterwards is
// what the reload started.
test('a load that pauses the element still ends playing after a press for it: play, Live, or a play the page asks for', async t => {
  const presses = {
    'the play control': h => h.playback.toggle(), 'the Live button': h => h.playback.goLive(), play: h => h.playback.play(false),
  };
  for (const [name, press] of Object.entries(presses)) {
    const h = await reloading(t, { paused: true, live: name === 'the Live button' });
    await press(h);
    h.video.pause();
    const { length } = h.video.played;
    h.reload.resolve(); await settle();
    assert.deepEqual([h.video.paused, h.video.played.length], [false, length + 1], name);
  }
});

test('the last press holds through the retries of a reload, and an error meanwhile does not undo it', async t => {
  for (const [name, paused, presses, plays] of [
    ['none, playing', false, 0, true], ['none, paused', true, 0, false], ['play', true, 1, true], ['play, pause', true, 2, false],
    ['pause', false, 1, false], ['pause, play', false, 2, true],
  ]) {
    const h = await harness(t);
    await h.playback.start(); h.video.currentTime = 42;
    if (paused) h.video.pause();
    h.player.loadHandler = async attempt => { if (attempt <= 6) throw new Error('offline'); };
    h.player.emit('error', { severity: 2 });
    await h.clock.advance(1000);
    for (let i = 0; i < presses; i++) await h.playback.toggle();
    h.player.emit('error', { severity: 2 });
    await h.clock.advance(17000); // The rest of the load's retries and the second reload.
    assert.deepEqual([h.player.unloads, h.player.loads.length, h.video.paused], [2, 7, !plays], name);
  }
  // Between two reloads: the first has failed, the second waits for its delay.
  const h = await harness(t);
  await h.playback.start();
  h.player.loadHandler = async attempt => { if (attempt <= 6) throw new Error('offline'); };
  h.player.emit('error', { severity: 2 });
  await h.clock.advance(16500);
  assert.deepEqual([h.player.unloads, h.player.loads.length, h.state().face], [1, 6, 'pause']);
  assert.equal(await h.playback.toggle(), 'paused');
  await h.clock.advance(1500);
  assert.deepEqual([h.player.loads.length, h.video.paused], [7, true]);
});

test('a reload reads from the element whether it plays, whatever was pressed in an earlier one', async t => {
  const h = await reloading(t);
  await h.playback.toggle();
  await h.end();
  assert.equal(h.video.paused, true);
  await h.video.play(); // by the system's controls
  h.player.emit('error', { severity: 2 });
  await h.clock.advance(1000);
  assert.deepEqual([h.player.loads.length, h.video.paused], [3, false]);
  h.video.pause();
  h.player.emit('error', { severity: 2 });
  await h.clock.advance(1000);
  assert.deepEqual([h.player.loads.length, h.video.paused], [4, true]);
});

test('a pause pressed while the VOD of an ended live stream loads is kept', async t => {
  const h = await turnedSession(t);
  await h.clock.advance(12000);
  h.video.pause();
  const reload = deferred();
  h.player.loadHandler = () => reload.promise;
  h.playback.watchFromStart(); await settle();
  assert.equal(await h.playback.toggle(), 'paused');
  reload.resolve(); await settle();
  assert.deepEqual([h.player.loads.length, h.state().loading, h.video.paused], [2, false, true]);
});

test('a VOD found by the reload of a paused live stream plays when the viewer asks for it from its start', async t => {
  const h = await harness(t, { live: true });
  await h.playback.start(); h.video.pause();
  h.player.loadHandler = async () => { h.player.live = false; };
  h.player.emit('error', { severity: 2 });
  await h.clock.advance(1000);
  assert.deepEqual([h.state().liveEnded, h.video.paused, h.video.played.length], [true, true, 1]);
  await h.playback.toggle(); await settle();
  assert.deepEqual([h.state().liveEnded, h.video.paused, h.video.currentTime, h.video.played.length], [false, false, 0, 2]);
});

test('a second recovery that starts while the play of the first is pending reads the element again', async t => {
  const h = await harness(t);
  await h.playback.start(); h.video.currentTime = 42;
  h.player.emit('error', { severity: 2 });
  h.video.playHandler = () => new Promise(() => {});
  await h.clock.advance(1000);
  assert.deepEqual([h.player.loads.length, h.state().loading, h.video.paused], [2, false, true]);
  h.video.playHandler = async () => {};
  h.player.emit('error', { severity: 2 });
  await h.clock.advance(2000);
  assert.deepEqual([h.player.loads.length, h.video.paused], [3, true]);
});

// A live session whose seek range is 300 to 400, playing `at` seconds into it.
async function liveSession(t, at) {
  const h = await harness(t, { live: true });
  h.player.range = { start: 300, end: 400 };
  await h.playback.start();
  h.video.currentTime = 300 + at;
  // The position, whether it is paused, and how often it was started.
  h.at = () => [h.video.currentTime, h.video.paused, h.video.played.length];
  return h;
}

test('the Live button goes to the edge when behind it, plays a paused channel, and does nothing while playing at the edge', async t => {
  const playing = await liveSession(t, 60);
  assert.equal(await playing.playback.goLive(), 'moved');
  assert.deepEqual(playing.at(), [399.5, false, 1]);
  const paused = await liveSession(t, 60);
  paused.video.pause();
  assert.equal(await paused.playback.goLive(), 'played');
  assert.deepEqual(paused.at(), [399.5, false, 2]);
  assert.equal(paused.video.played[1].time, 399.5, 'the seek comes first');
  // Paused a moment ago, still at the edge: there is nowhere to seek, and it plays.
  const edge = await liveSession(t, 95);
  edge.video.pause();
  assert.equal(await edge.playback.goLive(), 'played');
  assert.deepEqual(edge.at(), [395, false, 2]);
  const states = edge.events.length;
  assert.equal(await edge.playback.goLive(), 'none');
  assert.deepEqual([edge.at(), edge.events.length], [[395, false, 2], states]);
  // Behind is what the button shows: more than ten seconds.
  const { timeDisplay } = await timelineModule;
  for (const [at, did] of [[90, 'none'], [89.5, 'moved']]) {
    const h = await liveSession(t, at);
    assert.equal(timeDisplay(h.playback.timeline()).behind, did === 'moved');
    assert.equal(await h.playback.goLive(), did);
  }
});

test('the Live button does not play when the seek is refused, and says it moved when only the play is', async t => {
  const noSeek = await liveSession(t, 60);
  noSeek.video.pause();
  Object.defineProperty(noSeek.video, 'currentTime', { get: () => 360, set() { throw new Error('refused'); } });
  assert.equal(await noSeek.playback.goLive(), 'none');
  assert.deepEqual(noSeek.at(), [360, true, 1]);
  const noPlay = await liveSession(t, 60);
  noPlay.video.pause(); noPlay.video.playHandler = refusal('NotAllowedError');
  assert.equal(await noPlay.playback.goLive(), 'moved');
  assert.deepEqual(noPlay.at(), [399.5, true, 1]);
  // One the browser allows muted plays, as for the play control.
  noPlay.video.playHandler = async () => { if (!noPlay.video.muted) await refusal('NotAllowedError')(); };
  assert.equal(await noPlay.playback.goLive(), 'played');
  assert.deepEqual([noPlay.at(), noPlay.video.muted], [[399.5, false, 2], true]);
});

test('the Live button of a finite stream, of a channel that became one, or without a seek range does nothing', async t => {
  const vod = await harness(t);
  await vod.playback.start(); vod.video.currentTime = 20; vod.video.pause();
  assert.equal(await vod.playback.goLive(), 'none');
  assert.deepEqual([vod.video.currentTime, vod.video.paused], [20, true]);
  const turned = await liveSession(t, 60);
  turned.video.pause(); turned.player.live = false;
  await turned.clock.advance(5000);
  assert.equal(await turned.playback.goLive(), 'none');
  assert.deepEqual(turned.at(), [360, true, 1]);
  const unread = await liveSession(t, 60);
  unread.video.pause(); unread.player.seekRange = () => { throw new Error('no range'); };
  assert.equal(await unread.playback.goLive(), 'none');
  assert.deepEqual(unread.at(), [360, true, 1]);
});

test('the face of the play control: pause while playing, play while paused, replay at the end of a finite stream until the position leaves it', async t => {
  const h = await harness(t), { video } = h;
  const face = () => h.state().face;
  h.playback.start(); await Promise.resolve();
  assert.equal(face(), 'play', 'before anything is loaded');
  await settle();
  assert.equal(face(), 'pause');
  video.pause();
  assert.equal(face(), 'play');
  await video.play();
  assert.equal(face(), 'pause');
  // At the end it is a replay, whatever `paused` says.
  Object.assign(video, { currentTime: 100, ended: true });
  video.emit('ended');
  assert.equal(face(), 'replay');
  video.pause();
  assert.equal(face(), 'replay');
  // Each of these events alone tells of a position that left the end or reached it.
  for (const type of ['seeking', 'seeked', 'timeupdate']) {
    video.ended = false; video.emit(type);
    assert.equal(face(), 'play', `${type} away from the end`);
    video.ended = true; video.emit(type);
    assert.equal(face(), 'replay', `${type} to the end`);
  }
  // A stream that turns out to be live loses it.
  h.player.live = true;
  await h.clock.advance(5000);
  assert.deepEqual([h.state().live, face()], [true, 'play']);
});

test('a live stream at ended offers no replay, and one that ended does until the viewer goes back', async t => {
  const live = await harness(t, { live: true });
  await live.playback.start();
  assert.equal(live.state().face, 'pause', 'playing');
  live.video.pause();
  assert.equal(live.state().face, 'play', 'paused');
  await live.video.play();
  live.video.ended = true; live.video.emit('ended');
  assert.equal(live.state().face, 'pause');
  live.video.pause();
  assert.equal(live.state().face, 'play');
  const h = await turnedSession(t);
  await h.clock.advance(12000);
  assert.deepEqual([h.state().liveEnded, h.video.ended, h.state().face], [true, false, 'replay']);
  h.playback.seek(40);
  assert.deepEqual([h.state().liveEnded, h.state().face], [false, 'play']);
});

test('an event of the video that leaves the face as it was publishes no state by itself', async t => {
  const h = await harness(t);
  await h.playback.start();
  const states = () => h.events.filter(e => e.type === 'state').length;
  for (const paused of [false, true]) {
    if (paused) h.video.pause();
    const before = states();
    for (const type of ['timeupdate', 'seeking', 'seeked', 'timeupdate']) h.video.emit(type);
    assert.equal(states(), before, `paused ${paused}`);
  }
  // One that changes it publishes one, before the progress that goes with it.
  h.video.ended = true;
  const before = h.events.length;
  h.video.emit('timeupdate'); h.video.emit('timeupdate');
  assert.deepEqual(h.events.slice(before).map(e => e.type), ['state', 'progress', 'progress']);
});

// A VOD of 100 s playing es, whose segments end at 10 s, beside an en that has
// them all. A DASH source's last segment is stretched to the end of the VOD by
// Shaka, an HLS source's is not.
function shortAudio(player, { stretched = true, tracks = 2, ends = 10 } = {}) {
  const refs = (end, last) => Array.from({ length: end / 2 }, (_, i) => {
    const endTime = last && i === end / 2 - 1 ? last : i * 2 + 2;
    return { getStartTime: () => i * 2, getEndTime: () => endTime };
  });
  player.av = true;
  player.audioTracks = [audioTrack('es'), audioTrack('en')].slice(0, tracks);
  player.tracks = player.audioTracks.map((a, i) => ({ id: 7 + i, height: 90, bandwidth: 1, language: a.language, audio: i, active: i === 0 }));
  player.audioTracks[0].active = true;
  player.manifest = { variants: [{ id: 8, audio: { segmentIndex: refs(100) } },
    { id: 7, audio: { segmentIndex: refs(ends, stretched && 100) } }] };
  player.buffered = { audio: [{ start: 0, end: ends + 0.05 }], video: [{ start: 0, end: 40 }] };
}
const rebufferingGoal = h => h.player.configs.findLast(c => c.streaming?.rebufferingGoal !== undefined).streaming.rebufferingGoal;

test('an audio that stops long before the VOD plays to its last second, and the page then says so instead of reloading', async t => {
  for (const stretched of [true, false]) {
    const h = await harness(t);
    shortAudio(h.player, { stretched });
    await h.playback.start();
    h.video.currentTime = 4; h.player.emit('buffering', { buffering: true });
    assert.equal(rebufferingGoal(h), 10);
    await h.clock.advance(2000);
    // Shaka 5.3.7 never lets go of a playback it holds once the goal is 0.
    assert.equal(rebufferingGoal(h), 0.5, 'Shaka no longer waits for ten seconds that never come');
    const configured = h.player.configs.length;
    await h.clock.advance(4000);
    assert.equal(h.state().audioOver, false, 'standing still before its end is another matter');
    for (let at = 5; at < 10; at += 0.7) {
      h.video.currentTime = at; h.video.emit('timeupdate');
      await h.clock.advance(700);
      assert.equal(h.state().audioOver, false, `playing at ${at}`);
    }
    for (const at of [9.1, 9.4, 9.7]) {
      h.video.currentTime = at; h.video.emit('timeupdate');
      await h.clock.advance(1000);
      assert.equal(h.state().audioOver, false, `still playing at ${at}`);
    }
    h.video.currentTime = 9.97; h.video.emit('waiting');
    await h.clock.advance(4000);
    assert.equal(h.state().audioOver, true);
    await h.clock.advance(120000);
    assert.deepEqual([h.state().audioOver, h.player.unloads, h.video.paused, h.video.currentTime], [true, 0, false, 9.97]);
    assert.equal(h.player.configs.length, configured, 'Shaka is told once');
    // The other audio plays on from here, and waits as any VOD does.
    h.player.buffered.audio = [{ start: 0, end: 40 }];
    h.playback.chooseAudio((await tracksModule).audioKeys(h.player.audioTracks)[1]);
    assert.equal(h.state().audioOver, false);
    await h.clock.advance(2000);
    assert.equal(rebufferingGoal(h), 10);
  }
});

test('a viewer beyond the end of a short audio is told too, until they seek or pause', async t => {
  const h = await harness(t);
  shortAudio(h.player);
  await h.playback.start();
  h.video.currentTime = 50; h.video.seeking = true;
  await h.clock.advance(4000);
  assert.equal(h.state().audioOver, true);
  h.playback.seek(3);
  assert.equal(h.state().audioOver, false);
  h.video.seeking = false; h.video.currentTime = 50;
  await h.clock.advance(4000);
  assert.equal(h.state().audioOver, true);
  h.video.pause();
  assert.equal(h.state().audioOver, false);
  // An HLS audio has no segment there, so Shaka buffers nothing of it.
  const hls = await harness(t);
  shortAudio(hls.player, { stretched: false });
  hls.player.buffered.audio = [];
  await hls.playback.start();
  hls.video.currentTime = 50; hls.video.seeking = true;
  await hls.clock.advance(4000);
  assert.equal(hls.state().audioOver, true);
});

test('a short audio still plays to its end after a reload', async t => {
  const h = await harness(t);
  shortAudio(h.player);
  h.player.startVariants = () => {};
  await h.playback.start();
  h.video.currentTime = 4;
  await h.clock.advance(2000);
  h.player.emit('error', { severity: 2 });
  await h.clock.advance(1000);
  assert.deepEqual([h.player.unloads, rebufferingGoal(h)], [1, 10]);
  await h.clock.advance(2000);
  assert.equal(rebufferingGoal(h), 0.5);
});

test('a live stream whose audio stops is not told to have run out of it, nor is one that turned VOD', async t => {
  const h = await harness(t, { live: true });
  shortAudio(h.player);
  h.player.range = { start: 0, end: 100 };
  h.player.startVariants = () => {};
  await h.playback.start();
  h.video.currentTime = 9.95; h.video.emit('waiting');
  await h.clock.advance(6000);
  assert.deepEqual([h.state().audioOver, rebufferingGoal(h)], [false, 2]);
  await h.clock.advance(6000);
  assert.deepEqual([h.state().audioOver, h.player.unloads], [false, 1], 'recovered as any live stall');
  const turned = await turnedSession(t);
  shortAudio(turned.player);
  turned.video.currentTime = 9.95;
  await turned.clock.advance(6000);
  assert.equal(turned.state().audioOver, false);
  await turned.clock.advance(6000);
  assert.deepEqual(turned.ended(), LIVE_ENDED);
});

test('a stall that is not the end of a short audio is recovered as before', async t => {
  const cases = {
    'audio still to come': h => { h.player.activate(h.player.tracks[1]); h.player.buffered.audio = [{ start: 0, end: 10 }]; },
    'the only audio': h => shortAudio(h.player, { tracks: 1 }),
    'audio that ends with the VOD': h => shortAudio(h.player, { ends: 90 }),
    'nothing known of the audio': h => { h.player.manifest = null; },
    'an audio with a hole it plays past': h => { h.player.manifest.variants[1].audio.segmentIndex.push({ getStartTime: () => 19, getEndTime: () => 100 }); },
  };
  for (const [name, change] of Object.entries(cases)) {
    const h = await harness(t);
    shortAudio(h.player);
    h.player.startVariants = () => {};
    change(h);
    await h.playback.start();
    h.video.currentTime = h.player.buffered.audio[0].end - 0.1; h.video.emit('waiting');
    await h.clock.advance(12000);
    assert.deepEqual([rebufferingGoal(h), h.state().audioOver, h.player.unloads], [10, false, 1], name);
  }
});

test('a VOD that stands short of the end of its short audio, with more of that audio listed, is reloaded and not told the audio ran out', async t => {
  const h = await harness(t);
  const { createSupply } = await supplyModule;
  // es is listed to 40 s and buffered to 36, the video is buffered to 60.
  shortAudio(h.player, { stretched: false, ends: 40 });
  h.player.buffered = { audio: [{ start: 0, end: 36 }], video: [{ start: 0, end: 60 }] };
  await h.playback.start();
  h.video.currentTime = 35.9; h.video.buffered = timeRanges([0, 36]);
  const supply = createSupply({ player: h.player, video: h.video });
  assert.equal(supply.audioEnd(10), null, 'the next segment of the audio is still to come');
  h.video.emit('waiting');
  const reloads = await reloadsWithin(h, 12, s => {
    assert.equal(h.state().audioOver, false, `${s} s: not told`);
    assert.equal(rebufferingGoal(h), 10, `${s} s: ten seconds ahead are still asked for`);
  });
  assert.deepEqual([reloads, h.player.loads.at(-1).start], [[8], 35.9], 'reloaded where it stood');
  assert.equal(toasts(h)[0]?.message.startsWith('播放卡住，正在嘗試恢復…'), true);
});

test('a VOD whose playing variant has no audio stream of its own is reloaded when it stands, and not told the audio ran out', async t => {
  const { createSupply } = await supplyModule;
  // The shape of muxed HLS: the variant has its video alone. With one audio
  // track listed and with two.
  for (const languages of [['es'], ['es', 'en']]) {
    const h = await harness(t), what = `audio tracks: ${languages.length}`;
    h.player.audioTracks = languages.map(audioTrack);
    h.player.tracks = [{ id: 7, active: true }];
    h.player.manifest = { variants: [{ id: 7, audio: null, video: { segmentIndex: references([0, 36], [36, 100]) } }] };
    h.player.buffered = { audio: [], video: [{ start: 0, end: 36 }] };
    await h.playback.start();
    h.video.currentTime = 35.9; h.video.buffered = timeRanges([0, 36]);
    const supply = createSupply({ player: h.player, video: h.video });
    assert.equal(supply.audioEnd(10), null, what);
    h.video.emit('waiting');
    const reloads = await reloadsWithin(h, 12, s => {
      assert.equal(h.state().audioOver, false, `${what}, ${s} s: not told`);
      assert.equal(rebufferingGoal(h), 10, `${what}, ${s} s`);
    });
    assert.deepEqual([reloads, h.player.loads.at(-1).start], [[8], 35.9], `${what}: reloaded where it stood`);
    assert.equal(toasts(h)[0]?.message.startsWith('播放卡住，正在嘗試恢復…'), true, what);
  }
});

test('AV resync waits for a playback-ready event or a hidden video', async t => {
  const h = await harness(t, { live: true });
  await h.playback.start(); h.video.currentTime = 40;
  await h.clock.advance(400);
  assert.equal(h.video.currentTime, 40.001);
  h.player.range = { start: 0, end: 400 };
  await playOn(h, 299);
  h.video.currentTime = 40.001; await h.clock.advance(600);
  assert.equal(h.video.currentTime, 40.001, 'visible playback is not nudged by the periodic timer');
  h.context.isHidden = true; h.playback.visibilityChanged();
  await h.clock.advance(0);
  assert.ok(Math.abs(h.video.currentTime - 40.002) < 1e-8);
});

for (const stage of ['source', 'attach', 'load', 'load retry delay', 'recovery delay', 'unload', 'recovery load', 'autoplay', 'running Live timers']) {
  test(`dispose during ${stage} stops all work and late completions`, { timeout: 2000 }, async t => {
    const pending = deferred();
    const h = await harness(t, { live: true, source: stage === 'source'
      ? () => pending.promise : undefined });
    if (stage === 'attach') h.player.attachHandler = () => pending.promise;
    if (stage === 'load') h.player.loadHandler = () => pending.promise;
    if (stage === 'load retry delay') h.player.loadHandler = async () => { throw new Error('offline'); };
    if (stage === 'autoplay') h.video.playHandler = () => pending.promise;
    const started = h.playback.start(); await settle();
    if (['recovery delay', 'unload', 'recovery load', 'running Live timers'].includes(stage)) {
      await started;
      if (stage !== 'running Live timers') {
        if (stage === 'unload') h.player.unload = async () => { h.player.unloads++; await pending.promise; };
        if (stage === 'recovery load') h.player.loadHandler = () => pending.promise;
        h.player.emit('error', { severity: 2 });
        if (stage !== 'recovery delay') await h.clock.advance(1000);
      }
    }
    const loads = h.player.loads.length, played = h.video.played.length;
    await h.playback.dispose();
    const count = h.events.length;
    assert.equal(h.player.loads.length, loads, 'dispose must not start another load');
    assert.deepEqual([h.state().loading, h.state().retrying, h.state().busy], [false, false, false]); assert.equal(h.clock.timers.size, 0);
    assert.equal(h.player.destroys, 1);
    assert.equal(h.player.registrations.size, 0); assert.equal(h.video.registrations.size, 0);
    // A completed media call can settle, but the module cannot emit, reload,
    // recreate timers, or call play again after the page has gone away.
    pending.resolve({ manifestURL: '/late', drmServers: {} });
    await settle();
    assert.equal(h.player.loads.length, loads, 'late completion must not start another load');
    assert.equal(h.player.registrations.size, 0); assert.equal(h.video.registrations.size, 0);
    await started; await h.clock.advance(400000);
    h.player.emit('error', { severity: 2 }); h.video.emit('waiting');
    h.playback.visibilityChanged(); await h.playback.start(); await h.playback.dispose();
    assert.equal(h.events.length, count); assert.equal(h.player.loads.length, loads);
    assert.equal(h.clock.timers.size, 0); assert.equal(h.player.destroys, 1);
    assert.equal(h.video.played.length, played + (stage === 'autoplay' ? 1 : 0));
  });
}


// ── The player page, whole ──────────────────────────────────────────────────
// pageHarness runs all of static/player/page.js on a document built from
// player.html's own <body>, with a fake playback in place of playback.mjs (the
// real taps.mjs and keys.mjs). A test sends playback events in and reads the
// DOM, or sends DOM events in and reads the calls playback received. The page
// starts the way a browser starts it: the script runs, the health request is
// answered, DOMContentLoaded is dispatched. Nothing here calls a page function.
const PLAYER_HTML = fs.readFileSync(`${__dirname}/static/player.html`, 'utf8');
const PLAYER_BODY = PLAYER_HTML.slice(PLAYER_HTML.indexOf('<body>') + 6, PLAYER_HTML.indexOf('<script type="module"'));

// The page's colours, sizes and shadows are custom properties declared once in
// :root. A test that pins a value reads the CSS with each var(--token) replaced
// by the value :root gives it, and without the :root block itself, so a value
// is asserted where a rule uses it and cannot be satisfied by the declaration.
const RAW_PAGE_CSS = PLAYER_HTML.match(/<style>([\s\S]*?)<\/style>/)[1];
const ROOT_BLOCK = /\n:root \{([\s\S]*?)\n\}\n/;
const rootTokens = css => new Map([...css.match(ROOT_BLOCK)[1].replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(m => [m[1], m[2].trim()]));
const resolveTokens = css => {
  const tokens = rootTokens(css);
  return css.replace(ROOT_BLOCK, '\n').replace(/var\((--[\w-]+)\)/g, (use, name) => tokens.has(name) ? tokens.get(name) : use);
};
const pageCSS = () => resolveTokens(RAW_PAGE_CSS);

// What the page's markup attributes set on an element, besides the attribute.
const MARKUP_PROPS = {
  id: (e, v) => { e.id = v; }, class: (e, v) => v.split(/\s+/).forEach(c => e.classList.add(c)),
  hidden: e => { e.hidden = true; }, disabled: e => { e.disabled = true; }, title: (e, v) => { e.title = v; }, value: (e, v) => { e.value = v; },
  type: (e, v) => { e.type = v; }, tabindex: (e, v) => { e.tabIndex = Number(v); },
  style: (e, v) => v.split(';').filter(Boolean).forEach(d => { const [k, x] = d.split(':'); e.style[k.trim()] = x.trim(); }),
};
// Builds elements from markup: tag, attributes and nesting come from the text.
// Enough for player.html (no entities, no '>' inside an attribute); returns a
// root holding the top-level elements.
function parseMarkup(html, make) {
  const root = make('#root'), open = [root], VOID = new Set(['path', 'input']);
  for (const [, close, tag, attrs, selfClosed, text] of html.matchAll(/<!--[\s\S]*?-->|<(\/?)([a-z][\w-]*)([^>]*?)(\/?)>|([^<]+)/g)) {
    if (text !== undefined) { if (text.trim()) open.at(-1).textContent += text.trim(); continue; }
    if (!tag) continue; // a comment
    if (close) { open.pop(); continue; }
    const el = make(tag);
    for (const [, name, value = ''] of attrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) {
      el.setAttribute(name, value);
      MARKUP_PROPS[name]?.(el, value);
    }
    open.at(-1).appendChild(el);
    if (!selfClosed && !VOID.has(tag)) open.push(el);
  }
  return root;
}

// An element matches a comma-separated list of #id, .class and tag selectors.
const matchesSelector = (el, selector) => selector.split(',').some(part => {
  const s = part.trim();
  return s[0] === '#' ? el.id === s.slice(1) : s[0] === '.' ? el.classList.contains(s.slice(1)) : el.tag === s;
});
const NO_BUBBLE = new Set(['pause', 'play', 'volumechange', 'webkitbeginfullscreen', 'webkitendfullscreen',
  'enterpictureinpicture', 'leavepictureinpicture', 'pointerenter', 'pointerleave', 'mouseleave']);
// What document and window are: handlers by type, the capture ones apart.
function eventTarget() {
  const target = { handlers: {}, captured: {} };
  target.addEventListener = (type, fn, options) => {
    const into = options === true || options?.capture ? target.captured : target.handlers;
    (into[type] ||= []).push(fn);
  };
  return target;
}

async function pageHarness(t, {
  health = { title: 'Channel One', running: true, manifest_url: '/v1/channels/c1/manifest.m3u8', drm: { playready: false, widevine: false } },
  healthFails = false, healthResponse = null, supported = true, ready = true, pip = false, real = false, deferStart = false, refusePlay = false, liveSource = false,
  storage = mapStorage(), textTracks = () => [], audioTracks = () => [], search = '', languages = ['zh-Hant'],
} = {}) {
  const { SourceUnavailable } = await playbackModule, timeline = await timelineModule;
  const i18n = await i18nModule;
  const { createSurfaceTaps } = await tapsModule, { createShortcuts } = await keysModule;
  const clock = new Clock(), frames = [], warnings = [], players = [], calls = [];
  const window = eventTarget(), document = eventTarget();
  // The page chooses its language as it starts and fills its markup's keys;
  // a test that sets another one leaves the default behind it.
  t.after(() => i18n.setLanguage('zh-Hant'));
  Object.assign(document, { title: '', documentElement: { lang: '' }, hidden: false, activeElement: null, fullscreenElement: null,
    pictureInPictureElement: null, pictureInPictureEnabled: pip });
  const ids = new Map();
  const pageEl = tag => {
    const e = fakeEl(tag), classes = new Set();
    let html = '';
    Object.assign(e, { isFakeEl: true, tagName: tag.toUpperCase(), style: {}, tabIndex: -1, id: '', title: '',
      isContentEditable: false, clientWidth: 0, rect: { left: 0, top: 0, width: 0, height: 0 }, captures: [],
      classList: { add: x => classes.add(x), remove: x => classes.delete(x), contains: x => classes.has(x),
        toggle(x, on) { if (on === undefined ? !classes.has(x) : on) classes.add(x); else classes.delete(x); } },
      focus() { document.activeElement = e; },
      contains(n) { for (let x = n; x; x = x.parent) if (x === e) return true; return false; },
      closest(selector) { for (let x = e; x && x.isFakeEl; x = x.parent) if (matchesSelector(x, selector)) return x; return null; },
      querySelectorAll(selector) {
        const out = [];
        const walk = n => n.children.forEach(c => { if (matchesSelector(c, selector)) out.push(c); walk(c); });
        walk(e);
        return out;
      },
      getBoundingClientRect: () => e.rect,
      getAttributeNames: () => Object.keys(e.attrs),
      // The title attribute is the title property, as in a browser.
      setAttribute(k, v) { e.attrs[k] = String(v); if (k === 'title') e.title = String(v); },
      setPointerCapture(id) { e.captures.push(['set', id]); },
      releasePointerCapture(id) { e.captures.push(['release', id]); },
      removeEventListener(type, fn) {
        e.handlers[type] = (e.handlers[type] || []).filter(x => x !== fn);
        e.listeners[type] = e.handlers[type].at(-1);
      },
    });
    Object.defineProperties(e, {
      className: { get: () => [...classes].join(' '), set: v => { classes.clear(); v.split(/\s+/).filter(Boolean).forEach(c => classes.add(c)); }, configurable: true },
      firstElementChild: { get: () => e.children[0] || null },
      innerHTML: { get: () => html, configurable: true,
        set(v) { html = v; e.children = []; if (v) parseMarkup(v, pageEl).children.forEach(c => e.appendChild(c)); } },
    });
    return e;
  };
  const body = parseMarkup(PLAYER_BODY, pageEl);
  const index = n => { if (n.id) ids.set(n.id, n); n.children.forEach(index); };
  index(body);
  body.parent = document;
  const el = id => {
    if (!ids.has(id)) throw new Error(`player.html declares no element with id ${id}`);
    return ids.get(id);
  };
  document.getElementById = el;
  document.querySelectorAll = () => { const out = []; const walk = n => n.children.forEach(c => { out.push(c); walk(c); }); walk(body); return out; };
  document.createElement = pageEl;

  // Events go the way a browser sends them: capturing handlers of window and
  // document, then the target and its ancestors, then document and window.
  const fire = (target, type, init = {}) => {
    if (typeof target === 'string') target = el(target);
    const event = { type, target, defaultPrevented: false, stopped: false,
      preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; }, ...init };
    const chain = [];
    if (target !== window && target !== document) for (let n = target; n && n.isFakeEl; n = n.parent) chain.push(n);
    if (target !== window) chain.push(document);
    chain.push(window);
    for (const n of [window, document]) if (chain.includes(n)) for (const fn of [...(n.captured[type] || [])]) fn.call(n, event);
    for (const [i, n] of chain.entries()) {
      if (i && (NO_BUBBLE.has(type) || init.bubbles === false)) break;
      for (const fn of [...(n.handlers[type] || [])]) fn.call(n, event);
      if (event.stopped) break;
    }
    return event;
  };

  // The video: media properties and methods, and the events a real one sends.
  const video = el('video');
  let muted = false, volume = 1;
  Object.defineProperties(video, {
    muted: { get: () => muted, set(v) { if (v !== muted) { muted = v; fire(video, 'volumechange'); } }, configurable: true },
    volume: { get: () => volume, set(v) { if (v !== volume) { volume = v; fire(video, 'volumechange'); } }, configurable: true },
  });
  Object.assign(video, { paused: true, ended: false, seeking: false, readyState: 4, currentTime: 0, duration: 100, pauses: 0, buffered: { length: 0, end: () => 0 },
    async play() { video.paused = false; fire(video, 'play'); fire(video, 'playing'); },
    pause() { video.paused = true; video.pauses++; fire(video, 'pause'); },
  });
  if (pip) video.requestPictureInPicture = async () => { calls.push(['requestPictureInPicture']); };

  // The fake playback: it records what the page asks of it, and the test
  // sends it events through the page's own onEvent.
  let options = null, playbackLive = false;
  const did = { toggle: 'none', goLive: 'none' };
  const leaves = result => {
    if (result === 'played') video.paused = false;
    if (result === 'paused') video.pause();
    return result;
  };
  const playbackFake = {
    SourceUnavailable,
    createPlayback(o) {
      options = o;
      return {
        // Only the numbers the test set: the fake Shaka's range, the fake video
        // and the live flag of the last state event. No rule of the bar.
        timeline() {
          try {
            const range = playbackLive ? players[0].seekRange() : { start: 0, end: video.duration };
            const buffered = video.buffered;
            return { live: playbackLive, start: range.start, end: range.end, position: video.currentTime,
              bufferedEnd: buffered.length ? buffered.end(buffered.length - 1) : null };
          } catch (_) { return null; }
        },
        async start() { calls.push(['start']); },
        async play(hint) { calls.push(['play', hint]); if (!refusePlay) video.paused = false; return { ok: !refusePlay }; },
        // They return what the test set in did, and leave the video as that says.
        async toggle() { calls.push(['toggle']); return leaves(did.toggle); },
        async goLive() { calls.push(['goLive']); return leaves(did.goLive); },
        async watchFromStart() { calls.push(['watchFromStart']); },
        seek(to) { calls.push(['seek', to]); video.currentTime = to; },
        chooseQuality(height) { calls.push(['chooseQuality', height]); },
        chooseText(id) { calls.push(['chooseText', id]); },
        chooseAudio(key) { calls.push(['chooseAudio', key]); },
        toggleText() { calls.push(['toggleText']); },
        visibilityChanged() { calls.push(['visibilityChanged']); },
        dispose() { calls.push(['dispose']); return Promise.resolve(); },
      };
    },
  };
  const playback = {
    calls, did,
    get options() { return options; },
    emit: event => { if (event.type === 'state') playbackLive = event.state.live; options.onEvent(event); },
    seeks: () => calls.filter(c => c[0] === 'seek').map(c => c[1]),
    plays: () => calls.filter(c => c[0] === 'play'),
    toggles: () => calls.filter(c => c[0] === 'toggle'),
  };

  const health$ = deferred(), fetched = [];
  // A later health request gets what answerHealth last set: null fails it.
  let laterHealth;
  const answerHealth = h => { laterHealth = h; };
  const shaka = { polyfill: { installAll() {} },
    Player: class extends Player { static isBrowserSupported() { return supported; } constructor() { super(); this.live = liveSource; players.push(this); this.textTracks = textTracks(); this.audioTracks = audioTracks(); } } };
  const navigator = { languages, mediaSession: { handlers: {}, setActionHandler(action, fn) { this.handlers[action] = fn; } } };
  const location = { pathname: '/player/c1', search, reloads: 0, reload() { this.reloads++; } };
  const page = domHarness('player/page.js', {
    document, window, location, navigator, shaka,
    imports: { './playback.mjs': real ? await playbackModule : playbackFake, './taps.mjs': { createSurfaceTaps }, './keys.mjs': { createShortcuts }, './timeline.mjs': timeline, './menufit.mjs': await menufitModule, './controls.mjs': await controlsModule, './i18n.mjs': i18n, '../shared/lang.mjs': await langModule },
    fetch: url => {
      fetched.push(url);
      if (fetched.length === 1 || laterHealth === undefined) return health$.promise;
      return laterHealth === null ? Promise.reject(new Error('offline')) : Promise.resolve({ ok: true, json: async () => laterHealth });
    },
    localStorage: storage, performance: { now: () => clock.now() },
    setTimeout: (fn, delay) => clock.setTimeout(fn, delay), clearTimeout: id => clock.clearTimeout(id),
    requestAnimationFrame: fn => frames.push(fn),
    console: { warn: (...a) => warnings.push(a), error() {}, log() {} },
    HTMLElement: { [Symbol.hasInstance]: x => !!x?.isFakeEl }, Element: { [Symbol.hasInstance]: x => !!x?.isFakeEl },
  });
  const pg = {
    el, fire, clock, document, window, location, navigator, video, storage, playback, fetched, warnings, answerHealth, page,
    get shakaPlayer() { return players[0]; },
    runFrames() { frames.splice(0).forEach(fn => fn(clock.now())); },
    async settle() { await settle(); if (real) for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); await settle(); },
    async start() {
      if (healthFails) health$.reject(new Error('offline'));
      else if (healthResponse) health$.resolve(healthResponse);
      else health$.resolve({ ok: true, json: async () => health });
      fire(document, 'DOMContentLoaded');
      await pg.settle();
      // The first load finished, as it has by the time a viewer presses anything;
      // a test of the page before that passes ready: false.
      if (ready && supported && !healthFails && !real) playback.emit({ type: 'state', state: { ...LOADING, ready: true } });
    },
  };
  t.after(() => fire(window, 'pagehide'));
  if (!deferStart) await pg.start();
  return pg;
}

// Every change of one class on an element, as true (added) or false (removed).
function watchClass(el, name) {
  const log = [], list = el.classList;
  for (const op of ['add', 'remove', 'toggle']) {
    const original = list[op];
    list[op] = (...args) => {
      const before = list.contains(name);
      const result = original(...args);
      if (list.contains(name) !== before) log.push(list.contains(name));
      return result;
    };
  }
  return log;
}
// Every write to a property of an element, in order.
function watchWrites(el, prop) {
  let value = el[prop];
  const writes = [];
  Object.defineProperty(el, prop, { get: () => value, set(v) { writes.push(v); value = v; }, configurable: true });
  return writes;
}
const LOADING = { live: false, ready: false, face: 'play', busy: false, loading: false, retrying: false };
// How often the page asked for a play or a pause: a press on the play control
// goes to toggle, and a page that played or paused by itself counts too.
const presses = pg => pg.playback.toggles().length + pg.playback.plays().length + pg.video.pauses;

// The control-row regression remains separate from playback's lifecycle seam.
test('pointer release applies its final position before a queued frame', async t => {
  const pg = await pageHarness(t);
  pg.el('prog-wrap').rect = { left: 0, width: 1000 };
  const pointer = more => ({ pointerId: 1, pointerType: 'mouse', ...more });
  pg.fire('prog-wrap', 'pointerdown', pointer({ button: 0, clientX: 100 }));
  pg.fire('prog-wrap', 'pointermove', pointer({ clientX: 800 }));
  pg.fire('prog-wrap', 'pointerup', pointer({ clientX: 900 }));
  pg.runFrames();
  assert.deepEqual(pg.playback.seeks(), [10, 90]);
});

test('the spinner shows while loading or stalled, with a line of text once a load is being retried', async t => {
  const pg = await pageHarness(t);
  const spinner = pg.el('spinner'), msg = pg.el('spinner-msg'), writes = watchWrites(msg, 'textContent');
  const state = more => pg.playback.emit({ type: 'state', state: { ...LOADING, ...more } });
  const seen = () => [spinner.classList.contains('show'), msg.textContent];
  state({ loading: true });
  assert.deepEqual(seen(), [true, '']);
  state({ loading: true, retrying: true });
  assert.deepEqual(seen(), [true, '正在重新連線…']);
  // The line is a live region: the same words are not written twice, or they
  // would be read out twice.
  state({ loading: true, retrying: true });
  assert.deepEqual(writes, ['正在重新連線…']);
  state({});
  assert.deepEqual(seen(), [false, '']);
  state({ busy: true });
  assert.deepEqual(seen(), [true, '']);
  state({ busy: true, awaitsSource: true });
  assert.deepEqual(seen(), [true, '正在等待直播內容…']);
  state({ loading: true, retrying: true, awaitsSource: true });
  assert.deepEqual(seen(), [true, '正在重新連線…'], 'a load that is retried is said first');
  state({ busy: true });
  assert.deepEqual(seen(), [true, '']);
  // A pause leaves the spinner to the state that came with it: a reload goes on while paused.
  state({ loading: true });
  pg.playback.emit({ type: 'pause' });
  assert.equal(spinner.classList.contains('show'), true);
  assert.match(PLAYER_HTML, /<div id="spinner-msg" role="status"><\/div>/);
  assert.match(PLAYER_HTML, /#spinner-msg:empty \{ display: none; \}/);
});

test('an error shows its sentence, the cause as small print, and clears both when playback recovers', async t => {
  const pg = await pageHarness(t);
  const box = pg.el('error-box'), msg = pg.el('error-msg'), detail = pg.el('error-detail'), retry = pg.el('btn-retry');
  const shown = () => [msg.textContent, detail.textContent, retry.hidden, box.classList.contains('show')];
  pg.playback.emit({ type: 'error', message: '影片載入失敗，請稍後再試。', detail: 'Shaka Error 1001' });
  assert.deepEqual(shown(), ['影片載入失敗，請稍後再試。', 'Shaka Error 1001', false, true]);
  pg.playback.emit({ type: 'recovering' });
  assert.deepEqual(shown(), ['', '', false, false]);
  // An error with nothing to add leaves the small print empty, and CSS takes the empty line away.
  pg.playback.emit({ type: 'error', message: '連線中斷' });
  assert.deepEqual([detail.textContent, retry.hidden], ['', false]);
  // A browser Shaka does not support gets its sentence and no retry button.
  const unsupported = await pageHarness(t, { supported: false });
  assert.deepEqual([unsupported.el('error-msg').textContent, unsupported.el('error-detail').textContent,
    unsupported.el('btn-retry').hidden, unsupported.el('error-box').classList.contains('show')],
  ['此瀏覽器不支援 Shaka Player，請改用 Chrome 或 Edge。', '', true, true]);
  assert.match(PLAYER_HTML, /#error-detail:empty \{ display: none; \}/);
  assert.match(PLAYER_HTML, /<div id="error-msg"><\/div>\n    <div id="error-detail"><\/div>/);
});

test('a channel the gateway is not running is reported as such instead of being loaded', async t => {
  const { SourceUnavailable } = await playbackModule;
  const source = async more => (await pageHarness(t, more)).playback.options.source();
  // What the gateway answers for an id it does not run: where it would play, and running false.
  await assert.rejects(source({ health: { channel_id: 'nope', running: false, manifest_url: '/v1/channels/nope/manifest.mpd', drm: { playready: true, widevine: true } } }),
    err => err instanceof SourceUnavailable && err.message === '找不到這個頻道，或頻道已停止。');
  // Compared as JSON: the object comes from another realm.
  assert.equal(JSON.stringify(await source({ health: { running: true, manifest_url: '/m.mpd', drm: { playready: false, widevine: true } } })),
    JSON.stringify({ manifestURL: '/m.mpd', drmServers: { 'com.widevine.alpha': '/v1/channels/c1/license/widevine' } }));
  // No answer at all (the fetch failed) is a load failure, not a missing channel.
  await assert.rejects(source({ healthFails: true }),
    err => err instanceof SourceUnavailable && err.message === '連不上伺服器，請檢查網路後再試。' && err.detail === 'offline');
  // An answer that is no health response is the gateway failing, not the network.
  const bad = '伺服器暫時無法回應，請稍後再試。';
  // The small print is the cause, so each of these reads differently.
  for (const [healthResponse, detail] of [
    [{ ok: false, status: 503, json: async () => ({ running: true, manifest_url: '/m.mpd', drm: {} }) }, 'health 回應 HTTP 503'],
    [{ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } }, 'Unexpected token <'],
    [{ ok: true, status: 200, json: async () => null }, 'health 回應不是 JSON 物件'],
  ]) {
    await assert.rejects(source({ healthResponse }),
      err => err instanceof SourceUnavailable && err.message === bad && err.detail === detail);
  }
  await assert.rejects(source({ health: { running: true, drm: {} } }),
    err => err instanceof SourceUnavailable && err.message === bad && err.detail === 'health 回應沒有 manifest_url');
});

test('the page words a failed health request by whether anything answered', async t => {
  const pg = await pageHarness(t);
  assert.equal(pg.page.healthFailureMessage(false), '連不上伺服器，請檢查網路後再試。');
  assert.equal(pg.page.healthFailureMessage(true), '伺服器暫時無法回應，請稍後再試。');
});

test('the error box offers a retry unless playback says the browser can never play the channel', async t => {
  const pg = await pageHarness(t), retry = pg.el('btn-retry');
  const drm = '這個瀏覽器不支援這個頻道的內容保護（DRM），請換一個瀏覽器或裝置。';
  pg.playback.emit({ type: 'error', message: drm, detail: 'Shaka Error 6001', retry: false });
  assert.deepEqual([pg.el('error-msg').textContent, pg.el('error-detail').textContent, retry.hidden], [drm, 'Shaka Error 6001', true]);
  pg.playback.emit({ type: 'recovering' });
  pg.playback.emit({ type: 'error', message: '連不上伺服器，請檢查網路後再試。', detail: 'Shaka Error 1002', retry: true });
  assert.deepEqual([pg.el('error-box').classList.contains('show'), retry.hidden], [true, false]);
  // The reason a health request failed reaches the viewer as the first load's error.
  const down = await pageHarness(t, { healthFails: true, real: true });
  assert.deepEqual([down.el('error-msg').textContent, down.el('error-detail').textContent, down.el('btn-retry').hidden],
    ['連不上伺服器，請檢查網路後再試。', 'offline', false]);
  const refused = await pageHarness(t, { healthResponse: { ok: false, status: 500, json: async () => ({}) }, real: true });
  assert.deepEqual([refused.el('error-msg').textContent, refused.el('error-detail').textContent],
    ['伺服器暫時無法回應，請稍後再試。', 'health 回應 HTTP 500']);
});

const tapsModule = import('./static/player/taps.mjs');

// Taps the video surface the way a device sends them, and reports what they
// did: the toggles (a play or a pause), the seeks, the toast texts, whether the
// unmute happened before any timer fired (browsers can refuse an unmute outside
// the gesture), and how the bars' tap-run class changed.
async function tapTheSurface(t, { hint, muted = hint, paused = false, reveal = false, clicks = 1, gap = 100, touch = false, xs = [] }) {
  const pg = await pageHarness(t), video = pg.video, overlay = pg.el('overlay');
  pg.el('wrap').clientWidth = 1000;
  video.paused = paused; video.currentTime = 100; video.muted = !!muted;
  if (hint) pg.playback.emit({ type: 'autoplay', started: true, muted: true });
  const tapRun = watchClass(overlay, 'tap-run'), toasts = watchWrites(pg.el('seek-toast'), 'textContent');
  const finger = touch || reveal;
  let unmutedInGesture = false;
  for (let i = 0; i < clicks; i++) {
    if (i) await pg.clock.advance(gap);
    if (reveal && i === 0) overlay.classList.add('hidden');
    pg.fire('wrap', 'pointerdown', { pointerType: finger ? 'touch' : 'mouse' });
    if (finger) pg.fire('wrap', 'touchstart');
    pg.fire(video, 'click', { clientX: xs[i] ?? 900 });
    if (i === 0) unmutedInGesture = !video.muted;
  }
  await pg.clock.advance(5000);
  let at = 100;
  const seeks = pg.playback.seeks().map(to => { const delta = to - at; at = to; return delta; });
  return { toggles: presses(pg), seeks, toasts, muted: video.muted, unmutedInGesture, tapRun };
}

test('a surface click with the unmute hint up unmutes instead of pausing', async t => {
  const r = await tapTheSurface(t, { hint: true });
  assert.equal(r.muted, false); assert.equal(r.toggles, 0); assert.equal(r.unmutedInGesture, true);
});

test('a surface click leaves a mute the viewer chose alone', async t => {
  const r = await tapTheSurface(t, { hint: false, muted: true });
  assert.equal(r.muted, true); assert.equal(r.toggles, 1);
});

test('the tap that reveals hidden controls also unmutes while the hint is up', async t => {
  const r = await tapTheSurface(t, { hint: true, reveal: true });
  assert.equal(r.muted, false); assert.equal(r.toggles, 0);
});

test('a surface click on a paused video with the hint up resumes it with sound', async t => {
  for (const reveal of [false, true]) {
    const r = await tapTheSurface(t, { hint: true, paused: true, reveal });
    assert.equal(r.muted, false); assert.equal(r.toggles, 1);
  }
});

test('a double click with the hint up unmutes on the first click and seeks', async t => {
  const r = await tapTheSurface(t, { hint: true, clicks: 2 });
  assert.equal(r.muted, false); assert.deepEqual(r.seeks, [10]); assert.equal(r.toggles, 0);
  assert.equal(r.unmutedInGesture, true);
});

test('without the hint a tap that reveals controls still only reveals them', async t => {
  const r = await tapTheSurface(t, { hint: false, muted: false, reveal: true });
  assert.equal(r.toggles, 0);
});

test('every tap after a double tap skips ten more seconds and none of them pauses', async t => {
  for (const [clicks, toast] of [[2, '快轉 10 秒'], [3, '快轉 20 秒'], [4, '快轉 30 秒'], [5, '快轉 40 秒']]) {
    for (const reveal of [false, true]) {
      const r = await tapTheSurface(t, { hint: false, clicks, gap: 200, touch: true, reveal });
      assert.deepEqual(r.seeks, Array(clicks - 1).fill(10), `${clicks} taps`);
      assert.equal(r.toggles, 0, `${clicks} taps`);
      assert.equal(r.toasts.at(-1), toast);
    }
  }
  // The left half goes back, and says so.
  const back = await tapTheSurface(t, { hint: false, clicks: 3, gap: 200, touch: true, xs: [100, 100, 100] });
  assert.deepEqual(back.seeks, [-10, -10]); assert.equal(back.toasts.at(-1), '倒退 20 秒');
});

test('a finger gets longer than a mouse to make its second tap', async t => {
  const finger = await tapTheSurface(t, { hint: false, clicks: 4, gap: 300, touch: true });
  assert.deepEqual(finger.seeks, [10, 10, 10]); assert.equal(finger.toggles, 0);
  // Two mouse clicks that far apart are two clicks: pause, then play.
  const mouse = await tapTheSurface(t, { hint: false, clicks: 2, gap: 300 });
  assert.deepEqual(mouse.seeks, []); assert.equal(mouse.toggles, 2);
});

test("the bars let a finger's run of taps through, and take taps again once it is over", async t => {
  const run = await tapTheSurface(t, { hint: false, clicks: 3, gap: 200, touch: true, reveal: true });
  assert.equal(run.tapRun[0], true); assert.equal(run.tapRun.at(-1), false);
  assert.ok(!run.tapRun.slice(0, -1).includes(false), 'the bars come back only when the run is over');
  const mouse = await tapTheSurface(t, { hint: false, clicks: 3, gap: 100 });
  assert.ok(!mouse.tapRun.includes(true), 'a mouse can still reach the bars mid-run');
  const css = pageCSS();
  assert.match(css, /#overlay\.tap-run #top-bar,\n#overlay\.tap-run #bottom-bar \{ pointer-events: none; \}/);
  // A finger also gets a taller progress strip that keeps the track in place.
  const coarse = css.match(/@media \(pointer: coarse\) \{\n  #prog-wrap \{([^}]*)\}/)[1];
  assert.match(coarse, /height: 44px;/); assert.match(coarse, /margin-top: -24px;/);
  // #center is positioned and would otherwise cover the part that reaches above the bar.
  assert.match(coarse, /position: relative;/);
});


test('a tap run: one tap toggles after its wait, a run ends, and the other side starts over', async () => {
  const { createSurfaceTaps, DOUBLE_TAP_MOUSE, DOUBLE_TAP_TOUCH, RUN_WINDOW } = await tapsModule;
  const clock = new Clock();
  const log = [];
  const taps = createSurfaceTaps({
    setTimeout: (fn, delay) => clock.setTimeout(fn, delay), clearTimeout: id => clock.clearTimeout(id),
    onToggle: () => log.push('toggle'), onSkip: (side, count) => log.push(`skip ${side} x${count}`),
  });
  for (const [touch, wait] of [[false, DOUBLE_TAP_MOUSE], [true, DOUBLE_TAP_TOUCH]]) {
    taps.tap({ side: 1, touch, toggles: true });
    await clock.advance(wait - 1); assert.deepEqual(log, []);
    await clock.advance(1); assert.deepEqual(log.splice(0), ['toggle']);
  }
  // A tap that only revealed the controls does not toggle, and can still start a run.
  taps.tap({ side: 1, touch: true, toggles: false });
  await clock.advance(DOUBLE_TAP_TOUCH); assert.deepEqual(log, []);
  taps.tap({ side: 1, touch: true, toggles: false });
  taps.tap({ side: 1, touch: true, toggles: true });
  assert.deepEqual(log.splice(0), ['skip 1 x1']);
  // The run stays open for RUN_WINDOW after its last tap; the other side starts at one.
  await clock.advance(RUN_WINDOW - 1);
  taps.tap({ side: 1, touch: true, toggles: true });
  taps.tap({ side: -1, touch: true, toggles: true });
  taps.tap({ side: -1, touch: true, toggles: true });
  assert.deepEqual(log.splice(0), ['skip 1 x2', 'skip -1 x1', 'skip -1 x2']);
  // Once it has closed, a tap is a tap again.
  await clock.advance(RUN_WINDOW);
  taps.tap({ side: 1, touch: true, toggles: true });
  await clock.advance(DOUBLE_TAP_TOUCH);
  assert.deepEqual(log, ['toggle']);
});

test('a touch that reveals the controls keeps the bars out of its way until it turns out not to be a tap', async t => {
  // A fresh page, its controls hidden; the viewer touches (or clicks) the video.
  const hiddenPage = async () => {
    const pg = await pageHarness(t);
    pg.el('overlay').classList.add('hidden');
    pg.inert = () => pg.el('overlay').classList.contains('tap-run');
    pg.down = pointerType => pg.fire('wrap', 'pointerdown', { pointerType });
    pg.tap = () => pg.fire('video', 'click', { clientX: 900 });
    pg.toggles = () => presses(pg);
    return pg;
  };
  // A mouse reveals nothing special: its click is an ordinary tap that toggles.
  let pg = await hiddenPage();
  pg.down('mouse');
  assert.equal(pg.inert(), false);
  pg.tap(); await pg.clock.advance(5000);
  assert.equal(pg.toggles(), 1);
  // A touch on hidden controls only reveals them, and the bars stay inert
  // until its tap run is over.
  pg = await hiddenPage();
  pg.down('touch');
  assert.equal(pg.inert(), true);
  pg.tap(); await pg.clock.advance(5000);
  assert.equal(pg.toggles(), 0);
  assert.equal(pg.inert(), false);
  // A touch that never becomes a click gives the bars back, 300 ms after it ends.
  pg = await hiddenPage();
  pg.down('touch'); pg.fire(pg.window, 'pointerup', { pointerId: 1 });
  await pg.clock.advance(299);
  assert.equal(pg.inert(), true);
  await pg.clock.advance(1);
  assert.equal(pg.inert(), false);
  // While the tap run it started is open the bars stay inert; the run gives them back itself.
  pg = await hiddenPage();
  pg.down('touch'); pg.tap(); pg.fire(pg.window, 'pointerup', { pointerId: 1 });
  await pg.clock.advance(300);
  assert.equal(pg.inert(), true);
  await pg.clock.advance(100);
  assert.equal(pg.inert(), false);
  // With the controls already showing, a touch is aimed at what it lands on.
  pg = await hiddenPage();
  pg.el('overlay').classList.remove('hidden');
  pg.down('touch');
  assert.equal(pg.inert(), false);
  pg.tap(); await pg.clock.advance(5000);
  assert.equal(pg.toggles(), 1);
});


// standstill.mjs: what a playhead that stands still means, on its own. The
// video, the clock, the link watch and the supply are plain values.
async function judged() {
  const { createStandstill } = await import('./static/player/standstill.mjs');
  const facts = { ahead: 0, owes: false, listedEnd: null };
  const h = { facts, time: 0, held: false, playsOn: 0, listed: 0,
    video: { paused: false, ended: false, seeking: false, currentTime: 50, duration: 1000 } };
  h.s = createStandstill({
    video: h.video, held: () => h.held, now: () => h.time, onPlaysOn: () => h.playsOn++,
    link: { owes: () => facts.owes },
    supply: { ahead: () => facts.ahead, listedEnd: () => { h.listed++; return facts.listedEnd; } },
  });
  h.judge = more => h.s.judge({ live: false, open: true, audioEnd: null, needs: 10, ...more });
  // The verdict that many milliseconds later.
  h.after = (ms, more) => { h.time += ms; return h.judge(more); };
  // How long from a first look until the playhead counts as stuck.
  h.stuckAfter = () => { for (let ms = 0; ms <= 60000; ms += 1000) { if (h.judge() === 'stuck') return ms; h.time += 1000; } return null; };
  return h;
}

test('standstill counts from the look that first saw the place, and waits longer after each reload', async () => {
  const h = await judged(), { s, video } = h;
  const look = ms => { h.time += ms; s.noticed(); };
  look(0);
  assert.deepEqual([h.after(3000), h.after(3000), h.after(1999), h.after(1)], [null, null, null, 'stuck']);
  s.reset(); look(0); look(6000);
  h.held = true; assert.equal(h.after(5000), null, 'held');
  h.held = false; assert.equal(h.after(0), 'stuck', 'the time counted while it was held');
  s.reloading(); // sixteen seconds now, of which eleven have passed
  assert.deepEqual([h.after(4999), h.after(1)], [null, 'stuck'], 'all of the time counted while it was held');
  video.paused = true; assert.equal(h.after(0), null, 'paused');
  video.paused = false; assert.equal(h.after(0), null, 'a pause seen starts it again');
  assert.deepEqual([h.after(15999), h.after(1)], [null, 'stuck']);
  video.ended = true; assert.equal(h.after(9000), null);
  video.ended = false; s.reset();
  // A computer that slept between two looks while it played is not stuck.
  look(0); video.currentTime = 51; assert.equal(h.after(3600000), null);
  for (const want of [8000, 16000, 30000, 30000]) { assert.equal(h.stuckAfter(), want); s.reloading(); s.restart(); }
  // Moving for less than eight seconds, or by a seek, is not playing on.
  look(0); video.currentTime += 7; look(7000);
  video.seeking = true; video.currentTime += 500; look(60000); video.seeking = false;
  video.currentTime += 300; look(500);
  assert.deepEqual([h.playsOn, h.stuckAfter()], [0, 30000]);
  video.currentTime += 1; look(1000);
  assert.deepEqual([h.playsOn, h.stuckAfter()], [1, 8000]);
  s.reloading(); s.reset(); assert.equal(h.stuckAfter(), 8000);
});

test('the audio that ran out is told after two seconds, whether or not anything else may be judged', async () => {
  const h = await judged();
  h.video.currentTime = 9;
  const over = { audioEnd: 10, open: false };
  assert.deepEqual([h.judge(over), h.after(1999, over), h.after(1, over), h.after(60000, over)], [null, null, 'audioOver', 'audioOver']);
  assert.equal(h.after(0, { audioEnd: 10 }), 'audioOver', 'before the network and before stuck');
  h.facts.owes = true;
  assert.equal(h.after(0, { audioEnd: 10 }), 'audioOver');
  h.held = true;
  assert.equal(h.after(0, over), null, 'held');
  h.held = false; h.video.paused = true;
  assert.equal(h.after(0, over), null, 'paused');
  // More than a second before that end is an ordinary standstill, and while
  // nothing may be judged it is not looked at.
  const before = await judged();
  before.video.currentTime = 8.999;
  assert.deepEqual([before.judge(over), before.after(60000, over)], [null, null]);
  assert.equal(before.after(0, { audioEnd: 10 }), null, 'the first look');
  assert.equal(before.after(8000, { audioEnd: 10 }), 'stuck');
});

test('nothing is looked at while no stream is open or a reload is due', async () => {
  const h = await judged();
  h.facts.owes = true;
  assert.deepEqual([h.judge({ open: false }), h.after(60000, { open: false })], [null, null]);
  h.facts.owes = false;
  assert.equal(h.after(0), null, 'the first look');
  assert.equal(h.after(8000, { open: false }), null);
  assert.equal(h.after(0), 'stuck');
});

test('the network is waited for before the playhead counts as stuck', async () => {
  const h = await judged();
  h.facts.owes = true; h.facts.ahead = 9.999;
  assert.equal(h.judge(), null, 'it has not stood yet');
  assert.equal(h.after(60000), 'link', 'however long it has stood');
  h.facts.owes = false;
  assert.equal(h.after(60000), null, 'the time counts from here');
  assert.deepEqual([h.after(7999), h.after(1)], [null, 'stuck']);
  h.facts.owes = true;
  assert.equal(h.after(0, { needs: 9.999 }), 'stuck', 'enough ahead to play on');
  h.facts.ahead = 1.999;
  assert.equal(h.after(0, { needs: 2 }), 'link');
  // The look after a 'link' has no place to compare and asks nothing, unless
  // a notice came in between.
  const next = () => h.after(2000, { needs: 2 });
  assert.deepEqual([next(), next(), next()], [null, 'link', null]);
  assert.equal(next(), 'link');
  h.s.noticed();
  assert.deepEqual([next(), next()], ['link', null]);
});

test('a live source that lists nothing more is waited for while the playhead stands there', async () => {
  const h = await judged(), live = { live: true };
  h.facts.listedEnd = 52;
  assert.deepEqual([h.judge(live), h.after(7999, live)], [null, null]);
  assert.equal(h.listed, 0, 'the list is read once the playhead is stuck');
  assert.equal(h.after(1, live), 'source');
  // While it waits the source is asked at every look, held or not.
  assert.deepEqual([h.after(2000, live), h.after(2000, live)], ['source', 'source']);
  h.held = true;
  assert.equal(h.after(2000, live), 'source');
  h.held = false;
  h.facts.listedEnd = null;
  assert.equal(h.after(2000, live), null, 'there is more, which is not stuck yet');
  h.facts.listedEnd = 54;
  assert.equal(h.after(0, live), null, 'more is listed at the same place: it no longer waits');
  assert.deepEqual([h.after(7999, live), h.after(1, live)], [null, 'stuck']);
  h.facts.listedEnd = 52;
  assert.equal(h.after(0, live), 'source', 'nothing more than it waited at');
  // Another place is waited at anew, whatever was listed before.
  h.video.currentTime = 53; h.facts.listedEnd = 60;
  assert.deepEqual([h.after(2000, live), h.after(8000, live)], [null, 'source']);
  // After a 'source' the time counts from the next look.
  h.facts.listedEnd = 62;
  assert.deepEqual([h.after(0, live), h.after(7999, live), h.after(1, live)], [null, null, 'stuck']);
  const vod = await judged();
  vod.facts.listedEnd = 52;
  vod.judge();
  assert.deepEqual([vod.after(8000), vod.listed], ['stuck', 0], 'a VOD has no source to wait for');
});

test('a VOD that stands at its very end is not stuck there, a live stream is', async () => {
  for (const [live, duration, at, want] of [
    [false, 100, 99.501, null], [false, 100, 99.5, 'stuck'], [true, 100, 99.9, 'stuck'],
    [false, NaN, 99.9, 'stuck'], [false, Infinity, 99.9, 'stuck'],
  ]) {
    const h = await judged();
    h.video.duration = duration; h.video.currentTime = at;
    h.judge({ live });
    assert.equal(h.after(8000, { live }), want, `${live} ${duration} ${at}`);
  }
});

test('the spinner is called for once the playhead has stood for a second, whatever was restarted', async () => {
  const h = await judged(), { s, video } = h;
  const shows = ms => { h.time += ms; return s.shows(); };
  assert.deepEqual([shows(0), shows(999), shows(1)], [false, false, true]);
  h.held = true; assert.equal(shows(0), false, 'held');
  h.held = false; s.restart(); assert.equal(shows(0), true);
  s.reset(); assert.equal(shows(0), true);
  video.currentTime = 51;
  assert.deepEqual([shows(0), shows(999), shows(1)], [false, false, true], 'it moved');
  video.paused = true; assert.equal(shows(5000), false);
  video.paused = false; assert.deepEqual([shows(999), shows(1)], [false, true], 'a pause starts the second again');
  video.ended = true; assert.equal(shows(5000), false);
  video.ended = false; assert.equal(shows(999), false);
  // It has a stopwatch of its own: asking it starts none for the verdict.
  assert.equal(h.after(60000), null);
});

// What playback does about each verdict.
test('playback tells of an audio that ran out, shows that it waits for the network or a source, and reloads a stuck stream', async t => {
  const ran = await harness(t);
  shortAudio(ran.player);
  await ran.playback.start();
  ran.video.currentTime = 9.97;
  await ran.clock.advance(4000);
  assert.deepEqual([ran.state().audioOver, ran.player.unloads], [true, 0], 'audioOver');

  // 'link': a buffering that ends has taken the spinner away just before the
  // look, and the playhead moved too lately for the 500 ms watch to say so.
  const owed = await standing(t, { ahead: 5 });
  owed.player.request(SEGMENT, segmentRequest());
  await owed.clock.advance(2900); // 3.9 s
  owed.video.currentTime = 36;
  owed.player.emit('buffering', { buffering: true });
  owed.player.emit('buffering', { buffering: false });
  assert.equal(owed.state().busy, false);
  await owed.clock.advance(100);
  assert.deepEqual([owed.state().busy, owed.player.unloads], [true, 0], 'link');
  const said = owed.events.length;
  await owed.clock.advance(8000);
  assert.deepEqual([owed.events.length, owed.player.unloads], [said, 0], 'a spinner that shows is not asked for again while the network is waited for');

  // 'source': each verdict is a look, from which what is listed next is given
  // its eight seconds.
  const source = await harness(t, { live: true });
  await source.playback.start(); await source.clock.advance(1000);
  source.video.currentTime = 94.4; lists(source, 96);
  await source.clock.advance(19000); // 20 s: waiting since the look at 10 s
  assert.deepEqual([source.state().busy, source.player.unloads, source.video.currentTime], [true, 0, 94.4], 'source');
  lists(source, 98, { buffered: 96 });
  await source.clock.advance(7999);
  assert.equal(source.video.currentTime, 94.4);
  await source.clock.advance(1);
  assert.equal(source.video.currentTime, 99.5, 'eight seconds after the last look that waited, at 20 s');

  const stuck = await standing(t, { ahead: 5 });
  await stuck.clock.advance(2000);
  assert.equal(stuck.state().busy, true);
  const told = stuck.events.length;
  await stuck.clock.advance(3000);
  assert.equal(stuck.events.length, told, 'a spinner that shows is not asked for again');
  await reloaded(stuck, 'stuck');
});

test('the goal of a VOD is set before the look that judges it', async t => {
  const h = await harness(t);
  shortAudio(h.player, { ends: 90 });
  h.player.startVariants = () => {};
  await h.playback.start();
  h.video.currentTime = 4; h.video.buffered = timeRanges([0, 9]);
  h.player.request(SEGMENT, segmentRequest());
  await h.clock.advance(9000);
  // The audio turns out short: from the next look on, five seconds ahead are
  // enough to play on, so the segment on its way explains nothing any more.
  shortAudio(h.player);
  await h.clock.advance(6999);
  assert.deepEqual([rebufferingGoal(h), h.player.unloads], [0.5, 0]);
  await h.clock.advance(1);
  assert.equal(h.player.unloads, 1, 'eight seconds from the last look the network explained, at 8 s');
});

// supply.mjs: what there is to play around the playhead, on its own.
const supplyModule = import('./static/player/supply.mjs');
// Segments from [start, end] pairs, as a segmentIndex gives them.
const references = (...pairs) => pairs.map(([start, end]) => ({ getStartTime: () => start, getEndTime: () => end }));
// The supply of a fake player that plays variant 7 of a video of 100 s, and
// what console.warn was told.
async function supplyOf(t) {
  const { createSupply } = await supplyModule;
  const warn = t.mock.method(console, 'warn', () => {});
  const player = new Player(), video = new Video();
  player.tracks = [{ id: 7, active: true }];
  player.audioTracks = [audioTrack('es'), audioTrack('en')];
  return { player, video, warned: () => warn.mock.calls, supply: createSupply({ player, video }) };
}

test('the supply says how many seconds are buffered ahead of the playhead', async t => {
  const h = await supplyOf(t);
  h.video.currentTime = 10;
  for (const [what, ranges, want] of [
    ['nothing buffered', [], 0],
    ['around the playhead', [[0, 25]], 15],
    ['a range that starts just ahead of it', [[10.0999, 15]], 5],
    ['a range that starts further ahead', [[10.1001, 15]], 0],
    ['a range that ends at it', [[0, 10]], 0],
    ['a range behind it', [[0, 9.999]], 0],
    ['the second range', [[0, 4], [8, 14]], 4],
  ]) {
    h.video.buffered = timeRanges(...ranges);
    assert.equal(h.supply.ahead(), want, what);
  }
  assert.equal(h.warned().length, 0);
});

test('the supply says where the playing audio runs out', async t => {
  const h = await supplyOf(t);
  const audio = (segments, buffered = [{ start: 0, end: 10 }]) => {
    h.player.manifest = { variants: [{ id: 8, audio: { segmentIndex: references([0, 100]) } }, { id: 7, audio: { segmentIndex: segments } }] };
    h.player.buffered = { audio: buffered, video: [] };
    return h.supply.audioEnd(10);
  };
  h.video.currentTime = 4;
  for (const [what, segments, want] of [
    ['no segment further on', references([0, 10]), 10],
    ['the next one ten seconds further on', references([0, 10], [20, 100]), null],
    ['the next one further than that', references([0, 10], [20.001, 100]), 10],
    ['a next segment that starts half a millisecond before the end of what is buffered', references([0, 10], [9.9995, 100]), null],
    ['one that starts two milliseconds before it is not the next', references([0, 10], [9.998, 100]), 10],
  ]) assert.equal(audio(segments), want, what);
  assert.equal(audio(references([0, 10]), [{ start: 0, end: 10 }, { start: 15, end: 30 }]), 10, 'what starts ahead of the playhead is not counted');
  // Beyond the end of an HLS audio nothing is buffered, and the segments say where it ends.
  h.video.currentTime = 50;
  assert.equal(audio(references([0, 2], [2, 10]), []), 10);
  assert.equal(audio(references([0, 2], [2, 45], [51, 100]), []), null);
  assert.equal(audio(references(), []), null);
  h.video.currentTime = 4;
  const there = () => audio(references([0, 10]));
  h.player.audioTracks = [audioTrack('es')];
  assert.equal(there(), null, 'the only audio');
  h.player.audioTracks = [audioTrack('es'), audioTrack('en')];
  h.player.tracks = [{ id: 7, active: false }];
  assert.equal(there(), null, 'no active track');
  h.player.tracks = [{ id: 9, active: true }];
  assert.equal(there(), null, 'no variant with that id');
  h.player.tracks = [{ id: 7, active: true }];
  h.player.buffered = { audio: [{ start: 0, end: 10 }], video: [] };
  for (const [what, manifest] of [
    ['no manifest', null],
    ['no audio in the variant', { variants: [{ id: 7 }] }],
    ['a stream without segmentIndex', { variants: [{ id: 7, audio: {} }] }],
  ]) {
    h.player.manifest = manifest;
    assert.equal(h.supply.audioEnd(10), null, what);
  }
  assert.equal(h.warned().length, 0, 'what is not there is no failure');
});

test('an audio whose last segment is a few hundredths of a second runs out where it is buffered to', async t => {
  // An encoder may end a track with a segment of one or two audio frames. The
  // times are those of a real one: Shaka stretches its end to the video's.
  const h = await supplyOf(t);
  h.video.currentTime = 29.43;
  h.player.manifest = { variants: [{ id: 7, audio: { segmentIndex: references([0, 28.032], [28.032, 29.888], [29.888, 100]) } }] };
  h.player.buffered = { audio: [{ start: 0, end: 29.909333 }], video: [] };
  assert.equal(h.supply.audioEnd(10), 29.909333);
  assert.equal(h.warned().length, 0);
});

test('the supply says where the list ends once all of it is buffered or behind the playhead', async t => {
  const h = await supplyOf(t);
  const stream = end => ({ segmentIndex: references([0, 50], [50, end]) });
  const listed = variant => {
    h.player.manifest = { variants: [{ id: 7, ...variant }] };
    h.player.buffered = { video: [{ start: 0, end: 96 }], audio: [{ start: 0, end: 96 }] };
    return h.supply.listedEnd();
  };
  h.video.currentTime = 94;
  assert.equal(listed({ video: stream(96), audio: stream(116) }), 96, 'the video');
  assert.equal(listed({ video: stream(116), audio: stream(96) }), 96, 'the audio');
  assert.equal(listed({ video: stream(96.5), audio: stream(116) }), 96.5, 'half a second is not more');
  assert.equal(listed({ video: stream(96.501), audio: stream(116) }), null, 'more than that is');
  assert.equal(listed({ audio: stream(96) }), 96, 'a variant without video');
  assert.equal(listed({ video: { segmentIndex: [] }, audio: stream(96) }), 96, 'a stream that lists nothing');
  assert.equal(listed({ video: {}, audio: stream(96) }), null, 'a stream without segmentIndex');
  assert.equal(listed({ video: stream(96), audio: {} }), 96, 'an audio without segmentIndex, the video');
  assert.equal(listed({ video: stream(116), audio: {} }), null, 'an audio without segmentIndex, more video');
  // Both lists are buffered to their ends, and one ends before the other.
  const apart = (video, audio) => {
    h.player.manifest = { variants: [{ id: 7, video: stream(video), audio: stream(audio) }] };
    h.player.buffered = { video: [{ start: 0, end: video }], audio: [{ start: 0, end: audio }] };
    return h.supply.listedEnd();
  };
  assert.equal(apart(116, 96), 96, 'the audio ends first');
  assert.equal(apart(96, 116), 96, 'the video ends first');
  // A playhead beyond the list, with nothing of it buffered there.
  h.video.currentTime = 99;
  h.player.manifest = { variants: [{ id: 7, video: stream(99.4) }] };
  h.player.buffered = { video: [], audio: [] };
  assert.equal(h.supply.listedEnd(), 99.4);
  h.video.currentTime = 94;
  h.player.manifest = { variants: [{ id: 7, video: stream(96) }] };
  h.player.buffered = { video: [{ start: 0, end: 95 }, { start: 97, end: 200 }], audio: [] };
  assert.equal(h.supply.listedEnd(), null, 'what starts ahead of the playhead is not counted');
  const there = () => listed({ video: stream(96) });
  h.player.tracks = [{ id: 7, active: false }];
  assert.equal(there(), null, 'no active track');
  h.player.tracks = [{ id: 9, active: true }];
  assert.equal(there(), null, 'no variant with that id');
  h.player.tracks = [{ id: 7, active: true }];
  h.player.manifest = null;
  assert.equal(h.supply.listedEnd(), null, 'no manifest');
  assert.equal(h.warned().length, 0, 'what is not there is no failure');
});

test('the supply reads the variant that is playing, not the first of the manifest', async t => {
  const h = await supplyOf(t);
  const variant = (id, videoEnd, audioNext) => ({ id, video: { segmentIndex: references([0, videoEnd]) },
    audio: { segmentIndex: references([0, audioNext], [audioNext, 100]) } });
  h.player.tracks = [{ id: 2, active: false }, { id: 3, active: true }];
  h.player.manifest = { variants: [variant(2, 80, 30), variant(3, 40, 90)] };
  h.player.buffered = { video: [{ start: 0, end: 80 }], audio: [{ start: 0, end: 30 }] };
  h.video.currentTime = 20;
  assert.equal(h.supply.listedEnd(), 40);
  assert.equal(h.supply.audioEnd(10), 30);
});

test('the supply says where the lists go on after a hole ahead of the playhead', async t => {
  const h = await supplyOf(t);
  const stream = pairs => ({ segmentIndex: references(...pairs) });
  const whole = [[0, 10], [10, 100]];
  const goesOnAt = start => [[0, 10], [start, 100]];
  const resumes = (variant, buffered = [{ start: 0, end: 10 }]) => {
    h.player.manifest = { variants: [{ id: 7, ...variant }] };
    h.player.buffered = { video: buffered, audio: buffered };
    return h.supply.resumesAt();
  };
  const both = (video, audio, buffered) => resumes({ video: stream(video), audio: stream(audio) }, buffered);
  h.video.currentTime = 9.5;
  for (const [what, video, audio, want] of [
    ['a hole in the audio', whole, goesOnAt(30), 30],
    ['a hole in the video', goesOnAt(30), whole, 30],
    ['a hole in both, the audio later', goesOnAt(30), goesOnAt(40), 40],
    ['a hole in both, the video later', goesOnAt(40), goesOnAt(30), 40],
    ['no hole', whole, whole, null],
    ['0.4 s on', whole, goesOnAt(10.4), null],
    ['half a second on', whole, goesOnAt(10.5), null],
    ['0.6 s on', whole, goesOnAt(10.6), 10.6],
    ['a segment that starts before what is buffered ends and ends later, then a hole', whole, [[0, 9], [9, 20], [30, 100]], null],
    ['a segment that ends 0.3 s after what is buffered, then a hole', whole, [[0, 10.3], [30, 100]], 30],
    ['a segment that ends 0.6 s after what is buffered, then a hole', whole, [[0, 10.6], [30, 100]], null],
  ]) assert.equal(both(video, audio), want, what);
  assert.equal(both(whole, goesOnAt(30), [{ start: 0, end: 10 }, { start: 30, end: 40 }]), 30, 'what starts ahead of the playhead is not counted');
  h.video.currentTime = 9;
  assert.equal(both(whole, goesOnAt(30)), 30, 'a second buffered ahead of the playhead');
  h.video.currentTime = 8.9;
  assert.equal(both(whole, goesOnAt(30)), null, 'more than a second buffered ahead of the playhead');
  assert.equal(both(goesOnAt(30), goesOnAt(40), [{ start: 0, end: 10 }]), null, 'more than a second of both');
  h.player.buffered = { video: [{ start: 0, end: 9.5 }], audio: [{ start: 0, end: 10 }] };
  h.player.manifest = { variants: [{ id: 7, video: stream(goesOnAt(30)), audio: stream(goesOnAt(40)) }] };
  assert.equal(h.supply.resumesAt(), 30, 'more than a second of the audio alone: the video\'s hole is the one that counts');
  h.video.currentTime = 9.5;
  assert.equal(resumes({ video: {}, audio: stream(goesOnAt(30)) }), 30, 'a video without segmentIndex');
  assert.equal(resumes({ video: stream(goesOnAt(30)), audio: {} }), 30, 'an audio without segmentIndex');
  assert.equal(resumes({ audio: stream(goesOnAt(30)) }), 30, 'a variant without video');
  h.video.currentTime = 50;
  const behind = [[0, 10], [20, 30], [60, 100]];
  assert.equal(both(behind, behind), 60, 'the playhead beyond what is buffered');
  assert.equal(both(behind, behind, []), 60, 'nothing buffered');
  const inside = [[0, 10], [48, 52], [52, 100]];
  assert.equal(both(inside, inside, []), null, 'the playhead inside a listed segment, nothing buffered');
  h.video.currentTime = 9.5;
  const there = () => resumes({ audio: stream(goesOnAt(30)) });
  h.player.tracks = [{ id: 7, active: false }];
  assert.equal(there(), null, 'no active track');
  h.player.tracks = [{ id: 9, active: true }];
  assert.equal(there(), null, 'no variant with that id');
  h.player.tracks = [{ id: 7, active: true }];
  h.player.manifest = null;
  assert.equal(h.supply.resumesAt(), null, 'no manifest');
  assert.equal(h.warned().length, 0, 'what is not there is no failure');
});

test('the supply says whether the playing variant has nothing to play', async t => {
  const h = await supplyOf(t);
  const none = () => ({ segmentIndex: references() }), one = () => ({ segmentIndex: references([0, 2]) });
  for (const [what, variant, want] of [
    ['a variant without any segmentIndex', { video: {}, audio: {} }, false],
    ['both lists empty', { video: none(), audio: none() }, true],
    ['the video empty, the audio with a segment', { video: none(), audio: one() }, false],
    ['the audio empty, the video with a segment', { video: one(), audio: none() }, false],
    ['only a video list, empty', { video: none() }, true],
  ]) {
    h.player.manifest = { variants: [{ id: 7, ...variant }] };
    assert.equal(h.supply.playsNothing(), want, what);
  }
  h.player.manifest = null;
  assert.equal(h.supply.playsNothing(), false, 'no manifest');
  h.player.tracks = [{ id: 2, active: false }, { id: 3, active: true }];
  h.player.manifest = { variants: [{ id: 2, video: none(), audio: none() }, { id: 3, video: one(), audio: one() }] };
  assert.equal(h.supply.playsNothing(), false, 'the playing variant, not the first of the manifest');
  assert.equal(h.warned().length, 0, 'what is not there is no failure');
});

test('a read of the supply that throws answers that it cannot say, and is reported once until a load starts over', async t => {
  const h = await supplyOf(t);
  h.video.buffered = { length: 1, start() { throw new Error('buffered'); } };
  h.player.tracksError = new Error('tracks');
  const ask = () => [h.supply.ahead(), h.supply.audioEnd(10), h.supply.listedEnd(), h.supply.resumesAt(), h.supply.playsNothing()];
  const said = () => h.warned().map(c => [c.arguments[0], c.arguments[1].message]);
  const once = [['[buffered ahead failed]', 'buffered'], ['[audio end failed]', 'tracks'], ['[listed end failed]', 'tracks'], ['[resumes at failed]', 'tracks'], ['[plays nothing failed]', 'tracks']];
  for (let i = 0; i < 3; i++) assert.deepEqual(ask(), [0, null, null, null, false]);
  assert.deepEqual(said(), once);
  h.supply.unloaded();
  ask(); ask();
  assert.deepEqual(said(), [...once, ...once]);
});

test('a load that starts over lets playback report a failing read again', async t => {
  const h = await harness(t, { live: true });
  await h.playback.start(); await h.clock.advance(1000);
  h.video.currentTime = 99.5; lists(h, 96);
  h.player.getBufferedInfo = () => { throw new Error('buffered info'); };
  const said = () => console.warn.mock.calls.filter(c => c.arguments[0] === '[listed end failed]').length;
  await h.clock.advance(9000);
  assert.deepEqual([h.player.unloads, said()], [1, 1]);
  h.video.currentTime = 99.5;
  await h.clock.advance(30000);
  assert.deepEqual([h.player.unloads, said()], [2, 2]);
});

// The spinner and the network. The playhead is what tells whether playback
// plays: the video says 'playing' and 'canplay' while Shaka holds its rate at 0.
test('the spinner shows once the playhead has stood for a second, whatever the video reports, and goes when it moves', async t => {
  const h = await harness(t);
  await h.playback.start(); h.video.currentTime = 35;
  assert.equal(h.state().busy, false);
  await h.clock.advance(1000);
  assert.equal(h.state().busy, false, 'not yet a second');
  await h.clock.advance(500);
  assert.equal(h.state().busy, true);
  h.video.currentTime = 36; h.video.emit('timeupdate');
  assert.equal(h.state().busy, false, 'it moved');
  await playOn(h, 4);
  assert.equal(h.state().busy, false, 'and goes on moving');
  await h.clock.advance(1500);
  assert.equal(h.state().busy, true, 'it stands again');
  h.video.pause();
  assert.equal(h.state().busy, false, 'a pause ends it');
  await h.video.play(); await h.clock.advance(2000);
  assert.equal(h.state().busy, true);
  h.video.ended = true; h.video.emit('ended');
  assert.equal(h.state().busy, false, 'so does the end');
});

test('a wait the video reported is not ended by it playing or seeking, only by the playhead moving', async t => {
  const h = await harness(t);
  await h.playback.start(); h.video.currentTime = 35;
  h.video.emit('waiting');
  assert.equal(h.state().busy, true);
  for (const type of ['canplay', 'playing', 'seeked']) {
    h.video.emit(type);
    assert.equal(h.state().busy, true, type);
  }
  await h.clock.advance(3000);
  assert.equal(h.state().busy, true);
  h.video.currentTime = 36; h.video.emit('timeupdate');
  assert.equal(h.state().busy, false);
});

test('a playhead that stands while paused, ended or held shows no spinner', async t => {
  const paused = await harness(t);
  await paused.playback.start(); paused.video.currentTime = 35; paused.video.pause();
  await paused.clock.advance(20000);
  assert.equal(paused.state().busy, false, 'paused');
  const ended = await harness(t);
  await ended.playback.start(); ended.video.currentTime = 35; ended.video.ended = true;
  await ended.clock.advance(20000);
  assert.equal(ended.state().busy, false, 'ended');
  ended.video.ended = false; ended.video.emit('play'); await ended.clock.advance(500);
  assert.equal(ended.state().busy, false, 'and nothing of it is left once it plays again');
  const held = await harness(t);
  await held.playback.start(); held.video.currentTime = 35; held.context.isDragging = true;
  const before = held.events.length;
  await held.clock.advance(20000);
  assert.equal(held.state().busy, false, 'held by the viewer');
  assert.equal(held.events.length, before, 'and the page is told nothing meanwhile');
  // A playhead that stood while paused has not stood since before: playing again starts the second anew.
  await paused.video.play(); await paused.clock.advance(500);
  assert.equal(paused.state().busy, false);
  await paused.clock.advance(1500);
  assert.equal(paused.state().busy, true);
});

// What Shaka reports of the network, and a playhead that stands.
const SEGMENT = 1, MANIFEST = 0;
const NETWORK = 1, BAD_STATUS = 1001, HTTP_ERROR = 1002, TIMEOUT = 1003;
const segmentRequest = () => ({ uris: ['/s.m4s'] });
const critical = (code, category = NETWORK) => ({ severity: 2, category, code });
// A segment that got no answer, and the error Shaka raises once it has given up on it.
function lose(h, code) {
  const request = segmentRequest();
  h.player.request(SEGMENT, request);
  h.player.download('downloadfailed', { requestType: SEGMENT, request, error: { code }, aborted: false });
  h.player.emit('error', critical(code));
}
const toasts = h => h.events.filter(e => e.type === 'toast');
// Playback that stands with `ahead` seconds buffered in front of it.
async function standing(t, { live = false, ahead }) {
  const h = await harness(t, { live });
  await h.playback.start();
  await h.clock.advance(1000);
  h.video.currentTime = live ? 95 : 35;
  h.video.buffered = timeRanges([h.video.currentTime - 5, h.video.currentTime + ahead]);
  return h;
}
// Said of h while it waits for the network: it is neither reloaded nor
// complained of, however long it takes.
async function waitsFor(h, what, seconds = [8, 8, 44]) {
  for (const s of seconds) {
    assert.deepEqual(await reloadsWithin(h, s), [], what);
    assert.deepEqual([h.player.loads.length, toasts(h).length, h.state().busy, h.events.filter(e => e.type === 'error').length], [1, 0, true, 0], what);
  }
}
const reloaded = async (h, what) => {
  assert.equal((await reloadsWithin(h, 12)).length, 1, what);
  assert.equal(toasts(h)[0]?.message.startsWith('播放卡住，正在嘗試恢復…'), true, what);
};

test('a VOD that stands with less than ten seconds ahead while a segment is on its way waits for it, without a reload or a message', async t => {
  for (const ahead of [0, 5, 9.5]) {
    const h = await standing(t, { ahead });
    h.player.request(SEGMENT, segmentRequest());
    await waitsFor(h, `${ahead} s ahead`);
  }
});

test('a VOD that has ten seconds ahead is reloaded after eight seconds though a segment is on its way, as is one that waits for nothing', async t => {
  for (const ahead of [10, 25]) {
    const h = await standing(t, { ahead });
    h.player.request(SEGMENT, segmentRequest());
    await reloaded(h, `${ahead} s ahead`);
  }
  const idle = await standing(t, { ahead: 5 });
  await reloaded(idle, 'nothing on its way');
});

test('a live stream waits for a segment while it has less than two seconds ahead, and is recovered at two', async t => {
  const waits = await standing(t, { live: true, ahead: 1.5 });
  waits.player.request(SEGMENT, segmentRequest());
  await waitsFor(waits, 'live, 1.5 s ahead');
  assert.equal(waits.video.currentTime, 95, 'and is not taken to the edge');
  const goes = await standing(t, { live: true, ahead: 2 });
  goes.player.request(SEGMENT, segmentRequest());
  await goes.clock.advance(12000);
  assert.equal(goes.video.currentTime, 99.5, 'taken to the edge first');
  goes.video.buffered = timeRanges([98, 101.5]); // two seconds ahead of the edge as well
  await goes.clock.advance(12000);
  assert.equal(goes.player.unloads, 1, 'then reloaded');
});

test('the time a standstill counts as stuck is only what the network did not explain', async t => {
  const h = await standing(t, { ahead: 5 });
  const stamps = [], unload = h.player.unload.bind(h.player);
  h.player.unload = async () => { stamps.push(h.clock.now()); return unload(); };
  const first = segmentRequest(), second = segmentRequest();
  h.player.request(SEGMENT, first); h.player.request(SEGMENT, second);
  await h.clock.advance(4000);
  h.player.download('downloadcompleted', { requestType: SEGMENT, request: first });
  await h.clock.advance(13500); // 17.5 s: the looks are at the even seconds
  assert.deepEqual(stamps, [], 'one of two requests is still on its way');
  h.player.download('downloadcompleted', { requestType: SEGMENT, request: second });
  await h.clock.advance(20000);
  // The last look the network explained is the one at 16 s.
  assert.equal(stamps.length, 1);
  assert.ok(stamps[0] >= 24000 && stamps[0] <= 27000, `${stamps}`);
});

test('a segment that got no answer is waited for with nothing on its way, until one arrives; an answer of any other kind is not', async t => {
  const cases = [
    [HTTP_ERROR, false, true], [TIMEOUT, false, true],
    [HTTP_ERROR, true, false], [TIMEOUT, true, false], [7001, true, false], [BAD_STATUS, false, false], [1004, false, false],
  ];
  for (const [code, aborted, waits] of cases) {
    const h = await standing(t, { ahead: 5 }), request = segmentRequest(), what = `${code}${aborted ? ', aborted' : ''}`;
    h.player.request(SEGMENT, request);
    h.player.download('downloadfailed', { requestType: SEGMENT, request, error: { code }, aborted });
    if (!waits) { await reloaded(h, what); continue; }
    await waitsFor(h, what);
    h.player.download('downloadcompleted', { requestType: SEGMENT, request: segmentRequest() });
    await reloaded(h, `${what}, then a segment came`);
  }
});

test('a request for a manifest is not a segment on its way, and its end changes nothing for one', async t => {
  const flying = await standing(t, { ahead: 5 });
  flying.player.request(MANIFEST, segmentRequest());
  await reloaded(flying, 'on its way');
  const failed = await standing(t, { ahead: 5 }), request = segmentRequest();
  failed.player.request(MANIFEST, request);
  failed.player.download('downloadfailed', { requestType: MANIFEST, request, error: { code: HTTP_ERROR }, aborted: false });
  await reloaded(failed, 'failed');
  const h = await standing(t, { ahead: 5 }), lost = segmentRequest();
  h.player.request(SEGMENT, lost);
  h.player.download('downloadfailed', { requestType: SEGMENT, request: lost, error: { code: TIMEOUT }, aborted: false });
  await waitsFor(h, 'a segment got no answer', [30]);
  h.player.download('downloadcompleted', { requestType: MANIFEST, request: segmentRequest() });
  await waitsFor(h, 'a manifest came', [30]);
});

test('a reload forgets what the last load waited for', async t => {
  for (const lost of [false, true]) {
    const h = await standing(t, { ahead: 5 }), request = segmentRequest();
    h.player.request(SEGMENT, request);
    if (lost) h.player.download('downloadfailed', { requestType: SEGMENT, request, error: { code: TIMEOUT }, aborted: false });
    await waitsFor(h, 'before', [20]);
    h.player.emit('error', { severity: 2 });
    await h.clock.advance(2000);
    assert.equal(h.player.unloads, 1);
    // Nothing is on its way of the new load, and what was buffered is under what it waits for.
    h.video.buffered = timeRanges([30, 40]);
    assert.equal((await reloadsWithin(h, 20)).length, 1, lost ? 'no answer' : 'on its way');
  }
});

test('a critical network error after the load asks the stream again, after a second and then every two, and never gives up', async t => {
  for (const code of [HTTP_ERROR, TIMEOUT]) {
    const h = await harness(t);
    await h.playback.start(); h.video.currentTime = 35;
    assert.equal(h.state().busy, false);
    lose(h, code);
    assert.equal(h.state().busy, true, 'the spinner shows at once');
    lose(h, code); // while one is pending
    await h.clock.advance(999); assert.equal(h.player.retries, 0);
    await h.clock.advance(1); assert.equal(h.player.retries, 1);
    lose(h, code);
    await h.clock.advance(1999); assert.equal(h.player.retries, 1);
    await h.clock.advance(1); assert.equal(h.player.retries, 2);
    lose(h, code);
    await h.clock.advance(1999); assert.equal(h.player.retries, 2);
    await h.clock.advance(1); assert.equal(h.player.retries, 3);
    // A segment that came is a link that works: the next asking is after a second again.
    h.player.download('downloadcompleted', { requestType: MANIFEST, request: segmentRequest() });
    lose(h, code);
    await h.clock.advance(1000); assert.equal(h.player.retries, 3, 'a manifest is no segment');
    await h.clock.advance(1000); assert.equal(h.player.retries, 4);
    h.player.download('downloadcompleted', { requestType: SEGMENT, request: segmentRequest() });
    lose(h, code);
    await h.clock.advance(999); assert.equal(h.player.retries, 4);
    await h.clock.advance(1); assert.equal(h.player.retries, 5);
    for (let i = 0; i < 20; i++) { lose(h, code); await h.clock.advance(2000); }
    assert.equal(h.player.retries, 25);
    assert.deepEqual([h.player.unloads, toasts(h).length, h.events.filter(e => e.type === 'error').length], [0, 0, 0], `${code}`);
  }
});

test('a segment that gets no answer before the first picture is asked for again, though the start still waits to play', async t => {
  const h = await harness(t);
  // A video with nothing to show yet: play() settles only when it plays.
  h.video.playHandler = () => { h.video.paused = false; return new Promise(() => {}); };
  h.playback.start(); await settle();
  lose(h, 1002);
  await h.clock.advance(1000); assert.equal(h.player.retries, 1);
  for (let i = 0; i < 30; i++) { lose(h, i % 2 ? 1002 : 1003); await h.clock.advance(2000); }
  assert.equal(h.player.retries, 31, 'for as long as it takes');
  assert.deepEqual([h.player.unloads, toasts(h).length, h.events.filter(e => e.type === 'error').length], [0, 0, 0]);
  // Any other error during the start is left to the start, as before.
  h.player.emit('error', critical(1001));
  await h.clock.advance(2000);
  assert.deepEqual([h.player.retries, h.player.unloads], [31, 0]);
});
test('every other critical error is still reloaded for, and a network error that only warns is not asked for again', async t => {
  const cases = [critical(BAD_STATUS), critical(1004), critical(HTTP_ERROR, 4), { severity: 2 }, critical(TIMEOUT, 3)];
  for (const detail of cases) {
    const h = await harness(t);
    await h.playback.start(); h.video.currentTime = 35;
    h.player.emit('error', detail);
    await h.clock.advance(1000);
    assert.deepEqual([h.player.unloads, h.player.retries, h.player.loads.at(-1).start], [1, 0, 35], JSON.stringify(detail));
    assert.equal(toasts(h)[0].message, '播放發生錯誤，正在重試… 1 秒後重試…');
  }
  const h = await harness(t);
  await h.playback.start();
  h.player.emit('error', { severity: 1, category: NETWORK, code: HTTP_ERROR });
  await h.clock.advance(5000);
  assert.deepEqual([h.player.unloads, h.player.retries, toasts(h).length], [0, 0, 0]);
});

test('a reload cancels the asking for the stream that is pending, and starts it from a second again', async t => {
  const h = await harness(t);
  await h.playback.start(); h.video.currentTime = 35;
  h.player.emit('error', critical(HTTP_ERROR));
  await h.clock.advance(1000); assert.equal(h.player.retries, 1);
  h.player.emit('error', critical(HTTP_ERROR)); // asks in two seconds
  h.player.emit('error', { severity: 2, category: 3, code: 3016 }); // a reload, in one
  await h.clock.advance(5000);
  assert.deepEqual([h.player.unloads, h.player.retries], [1, 1]);
  h.player.emit('error', critical(HTTP_ERROR));
  await h.clock.advance(1000);
  assert.equal(h.player.retries, 2);
});

// linkwatch.mjs: the network's part of a standstill, on its own.
test('the link watch owes an answer while a request is on its way or the last one got none, and forgets what never ended', async () => {
  const { createLinkWatch } = await import('./static/player/linkwatch.mjs');
  let time = 0;
  const w = createLinkWatch({ now: () => time }), a = {}, b = {};
  assert.equal(w.owes(), false);
  w.started(a);
  assert.equal(w.owes(), true, 'on its way');
  w.started(b); w.completed(a);
  assert.equal(w.owes(), true, 'another is still on its way');
  w.completed(b);
  assert.equal(w.owes(), false, 'it came');
  // No answer: owed until one comes.
  for (const code of [1002, 1003]) {
    w.started(a); w.failed(a, code, false);
    assert.equal(w.owes(), true, `${code}`);
    w.started(b); w.completed(b);
    assert.equal(w.owes(), false, `${code}, then one came`);
  }
  // An answer of another kind, or a request Shaka dropped itself, is not owed.
  for (const [code, aborted] of [[1001, false], [1004, false], [7001, true], [1002, true], [1003, true]]) {
    w.started(a); w.failed(a, code, aborted);
    assert.equal(w.owes(), false, `${code}${aborted ? ', aborted' : ''}`);
  }
  // A failure that ends the last request of its kind does not hide an earlier one that got no answer.
  w.started(a); w.failed(a, 1002, false); w.started(b); w.failed(b, 1001, false);
  assert.equal(w.owes(), true, 'the last answer to be had was bad, the one before none');
  w.reset();
  assert.equal(w.owes(), false);
  w.started(a); w.failed(a, 1002, false); w.started(b);
  w.reset();
  assert.equal(w.owes(), false, 'a load starts over');
  // A request whose end was never told is forgotten after ten minutes.
  w.started(a); time += 599000;
  assert.equal(w.owes(), true, '9 minutes 59 seconds are not ten minutes');
  time += 1001;
  assert.equal(w.owes(), false);
  w.started(b); time += 599999; w.started(a);
  assert.equal(w.owes(), true, 'each counts from its own start');
  time += 2;
  assert.equal(w.owes(), true, 'the newer is still on its way');
});

// A segment is given the time the link needs: Shaka's limit on a whole
// request is lifted, and the playback goes on waiting for what is on its way.
// What every configure call said about retryParameters, merged as Shaka does.
const retryParametersOf = h => Object.assign({}, ...h.player.configs.map(c => c.streaming?.retryParameters));
test('the player is told, before the first load, that a segment request has no time limit, and nothing later says otherwise', async t => {
  const sessions = {
    'a live stream': async () => { const h = await harness(t, { live: true }); await h.playback.start(); return h; },
    'a VOD': async () => { const h = await harness(t); await h.playback.start(); return h; },
    'a live stream that turns VOD': async () => {
      const h = await harness(t, { live: true });
      await h.playback.start(); await h.clock.advance(400);
      h.player.live = false; await h.clock.advance(4600);
      assert.equal(h.state().live, false);
      return h;
    },
    'a reload': async () => {
      const h = await harness(t);
      await h.playback.start(); h.video.currentTime = 35;
      h.player.emit('error', { severity: 2 });
      await h.clock.advance(5000);
      assert.equal(h.player.unloads, 1);
      return h;
    },
  };
  for (const [name, session] of Object.entries(sessions)) {
    const h = await harness(t, { live: name.startsWith('a live') });
    let atFirstLoad = null;
    h.player.loadHandler = async () => { atFirstLoad ??= retryParametersOf(h); };
    await h.playback.start();
    assert.deepEqual(atFirstLoad, { timeout: 0 }, `${name}: configured before the first load`);
    const later = await session();
    assert.equal(retryParametersOf(later).timeout, 0, name);
    for (const [i, c] of later.player.configs.entries()) {
      const timeout = c.streaming?.retryParameters?.timeout;
      assert.ok(timeout === undefined || timeout === 0, `${name}: configure call ${i} sets the timeout to ${timeout}`);
    }
  }
});

test('a VOD that stands with a segment on its way for minutes is not reloaded until the link watch forgets the request after ten', async t => {
  const h = await standing(t, { ahead: 5 });
  h.player.request(SEGMENT, segmentRequest());
  await waitsFor(h, 'a segment of 9 minutes', [120, 180, 240]); // after 2, 5 and 9 minutes
  const at = await reloadsWithin(h, 100);
  assert.ok(at.length > 0, 'reloaded after the request was forgotten');
  assert.ok(at[0] > 60 && at[0] <= 80, `the request has been on its way for ten minutes at 60 s from here: ${at}`);
  assert.equal(toasts(h)[0]?.message.startsWith('播放卡住，正在嘗試恢復…'), true);
});

// timeline.mjs: the bar's rules, on its own.
test('the timeline rules: fractions, times, labels and the time text', async t => {
  const tl = await timelineModule;
  const live = (position, more) => ({ live: true, start: 300, end: 420, position, bufferedEnd: null, ...more });
  const vod = (position, end, more) => ({ live: false, start: 0, end, position, bufferedEnd: null, ...more });
  assert.equal(tl.LIVE_BEHIND_THRESHOLD, 10);
  assert.deepEqual([9.5, 10, 10.5].map(tl.atLiveEdge), [true, true, false]);
  // Position: from the start of the range, kept inside it when live.
  assert.deepEqual([300, 360, 420, 250, 500].map(p => tl.positionFraction(live(p))), [0, 0.5, 1, 0, 1]);
  assert.deepEqual([0, 30, 120, 200].map(p => tl.positionFraction(vod(p, 120))), [0, 0.25, 1, 1]);
  // A range or duration with no length has no fraction; neither has one that is not finite.
  assert.equal(tl.positionFraction(live(300, { end: 300 })), 0);
  assert.equal(tl.positionFraction(live(350, { end: 200 })), 0);
  assert.equal(tl.positionFraction(vod(30, 0)), 0);
  assert.equal(tl.positionFraction(vod(30, Infinity)), 0);
  // Buffer.
  assert.deepEqual([null, 300, 360, 420, 900, 100].map(b => tl.bufferFraction(live(350, { bufferedEnd: b }))), [0, 0, 0.5, 1, 1, 0]);
  assert.equal(tl.bufferFraction(vod(0, 100, { bufferedEnd: 25 })), 0.25);
  assert.equal(tl.bufferFraction(vod(0, 0, { bufferedEnd: 25 })), 0);
  assert.equal(tl.bufferFraction(live(350, { end: 300, bufferedEnd: 350 })), 0);
  // The media time a fraction means.
  assert.deepEqual([0, 0.5, 1].map(f => tl.timeAt(live(350), f)), [300, 360, 420]);
  assert.deepEqual([0, 0.5, 1].map(f => tl.timeAt(vod(0, 80), f)), [0, 40, 80]);
  // The tooltip: 9.5 seconds behind the edge is at it, 10.5 is not.
  const edge = f => tl.labelAt(live(350), f);
  assert.deepEqual([edge(1), edge(1 - 9.5 / 120), edge(1 - 10.5 / 120), edge(0)], ['LIVE', 'LIVE', '-0:11', '-2:00']);
  assert.equal(tl.labelAt(live(350, { end: 300 }), 0.5), 'LIVE');
  assert.deepEqual([0, 0.5, 1].map(f => tl.labelAt(vod(0, 3725), f)), ['0:00', '31:02', '1:02:05']);
  assert.equal(tl.labelAt(vod(0, 0), 0.5), '0:00');
  // The time text, and whether a live viewer is behind.
  assert.deepEqual(tl.timeDisplay(live(410.5)), { text: '', behind: false });
  assert.deepEqual(tl.timeDisplay(live(409.5)), { text: '-0:11', behind: true });
  assert.deepEqual(tl.timeDisplay(live(430)), { text: '', behind: false });
  assert.deepEqual(tl.timeDisplay(vod(65, 125)), { text: '1:05 / 2:05', behind: null });
  assert.deepEqual(tl.timeDisplay(vod(65, NaN)), { text: '1:05 / 0:00', behind: null });
  assert.deepEqual([0, 59.9, 60, 3600, NaN, Infinity].map(tl.fmt), ['0:00', '0:59', '1:00', '1:00:00', '0:00', '0:00']);
});

const keysModule = import('./static/player/keys.mjs');
const noFocus = { tag: '', type: '', editable: false, tabbed: false, menuItem: false };
const keydown = (key, more = {}) => ({ key, repeat: false, ctrlKey: false, metaKey: false, altKey: false, ...more });

test('a held key: seeks pace themselves, the volume keeps stepping, the rest act once', async () => {
  const { createShortcuts, HELD_SEEK_INTERVAL } = await keysModule;
  let now = 1000;
  const shortcuts = createShortcuts({ now: () => now });
  const runs = (key, repeat) => shortcuts.read(keydown(key, { repeat }), noFocus).run;
  // The press seeks; its repeats seek again only once the interval has passed
  // since the last seek, and a held J or L is paced like the arrows.
  for (const key of ['ArrowRight', 'ArrowLeft', 'j', 'L']) {
    assert.equal(runs(key, false), true);
    now += HELD_SEEK_INTERVAL - 1; assert.equal(runs(key, true), false, key);
    now += 1; assert.equal(runs(key, true), true, key);
    now += HELD_SEEK_INTERVAL - 1; assert.equal(runs(key, true), false, key);
    now += HELD_SEEK_INTERVAL;
  }
  // Separate presses are never dropped, however fast.
  assert.equal(runs('ArrowRight', false), true); assert.equal(runs('ArrowRight', false), true);
  for (const key of [' ', 'k', 'm', 'f', 'i', 'c', 'Escape', '5']) {
    assert.equal(runs(key, false), true, key); assert.equal(runs(key, true), false, key);
  }
  for (const key of ['ArrowUp', 'ArrowDown']) assert.equal(runs(key, true), true, key);
});

test('the shortcuts name their action, and leave keys with Ctrl, Meta or Alt to the browser', async () => {
  const { createShortcuts } = await keysModule;
  const shortcuts = createShortcuts({ now: () => 0 });
  const names = { ' ': 'toggle', k: 'toggle', K: 'toggle', ArrowLeft: 'back', J: 'back', ArrowRight: 'forward', l: 'forward',
    ArrowUp: 'louder', ArrowDown: 'quieter', M: 'mute', f: 'fullscreen', i: 'pip', C: 'subtitles', Escape: 'closeMenu' };
  for (const [key, action] of Object.entries(names)) {
    assert.equal(shortcuts.read(keydown(key), noFocus).action, action, key);
    for (const mod of ['ctrlKey', 'metaKey', 'altKey']) {
      assert.equal(shortcuts.read(keydown(key, { [mod]: true }), noFocus), null, `${mod}+${key}`);
    }
    // Shift only picks the capital letter, except on the arrows: see the long seeks below.
    if (!key.startsWith('ArrowL') && !key.startsWith('ArrowR')) {
      assert.equal(shortcuts.read(keydown(key, { shiftKey: true }), noFocus).action, action);
    }
  }
  for (let digit = 0; digit <= 9; digit++) {
    assert.deepEqual(shortcuts.read(keydown(String(digit)), noFocus), { action: 'seekTo', value: digit, run: true });
  }
  // '/' and ':' sit on either side of the digits.
  for (const key of ['Home', 'End', 'Enter', 'Tab', 'x', 'F5', '10', '/', ':', undefined]) {
    assert.equal(shortcuts.read(keydown(key), noFocus), null, String(key));
  }
});

test('Shift with a left or right arrow picks the long seek, and only Shift does', async () => {
  const { createShortcuts } = await keysModule;
  const shortcuts = createShortcuts({ now: () => 0 });
  const action = (key, mods) => shortcuts.read(keydown(key, mods), noFocus)?.action ?? null;
  assert.equal(action('ArrowLeft', { shiftKey: true }), 'backLong');
  assert.equal(action('ArrowRight', { shiftKey: true }), 'forwardLong');
  assert.equal(action('ArrowLeft'), 'back');
  assert.equal(action('ArrowRight'), 'forward');
  // Up and down keep the volume, and J and L stay the plain seek in either case.
  assert.equal(action('ArrowUp', { shiftKey: true }), 'louder');
  assert.equal(action('ArrowDown', { shiftKey: true }), 'quieter');
  assert.equal(action('J', { shiftKey: true }), 'back');
  assert.equal(action('L', { shiftKey: true }), 'forward');
  // Ctrl, Alt and Meta leave the arrows to the browser, with Shift or without.
  for (const key of ['ArrowLeft', 'ArrowRight']) {
    for (const mod of ['ctrlKey', 'altKey', 'metaKey']) {
      assert.equal(action(key, { [mod]: true }), null, `${mod}+${key}`);
      assert.equal(action(key, { [mod]: true, shiftKey: true }), null, `${mod}+Shift+${key}`);
    }
  }
});

test('a held Shift arrow is paced like the plain one, and the long seek keeps the rules of the focus', async () => {
  const { createShortcuts, HELD_SEEK_INTERVAL } = await keysModule;
  let now = 1000;
  const shortcuts = createShortcuts({ now: () => now });
  for (const key of ['ArrowRight', 'ArrowLeft']) {
    const runs = repeat => shortcuts.read(keydown(key, { repeat, shiftKey: true }), noFocus).run;
    assert.equal(runs(false), true);
    now += HELD_SEEK_INTERVAL - 1; assert.equal(runs(true), false, key);
    now += 1; assert.equal(runs(true), true, key);
    now += HELD_SEEK_INTERVAL;
  }
  const taken = (key, focus) => shortcuts.read(keydown(key, { shiftKey: true }), { ...noFocus, ...focus }) !== null;
  for (const focus of [{ tag: 'TEXTAREA' }, { tag: 'SELECT' }, { tag: 'INPUT', type: 'text' }, { editable: true },
    { tag: 'INPUT', type: 'range', tabbed: true }]) {
    assert.equal(taken('ArrowRight', focus), false, JSON.stringify(focus));
  }
  assert.equal(taken('ArrowRight', { tag: 'INPUT', type: 'range' }), true);
  assert.equal(taken('ArrowLeft', { tag: 'BUTTON', tabbed: true }), true);
});

test('a control keeps its keys only when the viewer walked to it with Tab', async () => {
  const { createShortcuts } = await keysModule;
  const shortcuts = createShortcuts({ now: () => 0 });
  const taken = (key, focus) => shortcuts.read(keydown(key), { ...noFocus, ...focus }) !== null;
  const button = { tag: 'BUTTON', type: 'button' }, slider = { tag: 'INPUT', type: 'range' };
  // Clicked with the mouse, a button or the volume slider is not in the way.
  for (const key of [' ', 'k', 'm', 'ArrowLeft', 'ArrowUp', '5']) {
    assert.equal(taken(key, button), true, key); assert.equal(taken(key, slider), true, key);
  }
  // Reached with Tab, a button keeps Space and the slider its arrows; the rest
  // still work.
  assert.equal(taken(' ', { ...button, tabbed: true }), false);
  assert.equal(taken('k', { ...button, tabbed: true }), true);
  assert.equal(taken('ArrowRight', { ...button, tabbed: true }), true);
  for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) assert.equal(taken(key, { ...slider, tabbed: true }), false, key);
  for (const key of [' ', 'k', 'm']) assert.equal(taken(key, { ...slider, tabbed: true }), true, key);
  // An item of the open quality menu is chosen with Space however the menu was opened.
  assert.equal(taken(' ', { ...button, menuItem: true }), false);
  assert.equal(taken('k', { ...button, menuItem: true }), true);
  // Anything the viewer types into keeps every key.
  for (const focus of [{ tag: 'INPUT', type: 'text' }, { tag: 'TEXTAREA' }, { tag: 'SELECT' }, { tag: 'DIV', editable: true }]) {
    for (const key of [' ', 'k', 'ArrowLeft', '5']) assert.equal(taken(key, focus), false, `${focus.tag} ${key}`);
  }
});
// A page with the keyboard on it. press(key, ...) sends a keydown and reports
// what it did, read where the page leaves each effect, and whether the page
// kept the key from the browser. The shortcuts are the real keys.mjs.
async function keyboardPage(t, { live = false, tabbed = false, muted = false } = {}) {
  const pg = await pageHarness(t, { pip: true });
  const wrap = pg.el('wrap'), overlay = pg.el('overlay'), menu = pg.el('qual-menu'), video = pg.video;
  let fullscreens = 0;
  wrap.requestFullscreen = async () => { fullscreens++; };
  video.currentTime = 50; video.duration = 200; video.volume = 0.5; video.muted = muted;
  pg.playback.emit({ type: 'state', state: { ...LOADING, ready: true, live } });
  if (tabbed) pg.fire(wrap, 'keydown', keydown('Tab'));
  const toggles = () => presses(pg);
  const pips = () => pg.playback.calls.filter(c => c[0] === 'requestPictureInPicture').length;
  pg.press = (key, { target = wrap, repeat = false, prevented = false, ...mods } = {}) => {
    overlay.classList.add('hidden');
    const was = { toggles: toggles(), seeks: pg.playback.seeks().length, time: video.currentTime, volume: video.volume,
      muted: video.muted, fullscreens, pips: pips(), menu: menu.classList.contains('open') };
    const e = pg.fire(target, 'keydown', { ...keydown(key, { repeat, ...mods }), defaultPrevented: prevented });
    const did = [];
    if (toggles() > was.toggles) did.push('togglePlay');
    let at = was.time;
    for (const to of pg.playback.seeks().slice(was.seeks)) { did.push(`seek ${to - at}`); at = to; }
    const louder = Math.round((video.volume - was.volume) * 100) / 100;
    if (louder) did.push(`volume ${louder}`);
    if (video.muted !== was.muted) did.push(`mute ${video.muted}`);
    if (fullscreens > was.fullscreens) did.push('fullscreen');
    if (pips() > was.pips) did.push('pip');
    if (was.menu && !menu.classList.contains('open')) did.push('menu closed');
    if (!overlay.classList.contains('hidden')) did.push('controls shown');
    return { did, prevented: !prevented && e.defaultPrevented };
  };
  return pg;
}

test('the page runs each shortcut once and keeps the key from the browser', async t => {
  const page = await keyboardPage(t);
  const expected = {
    ' ': ['togglePlay', 'controls shown'], k: ['togglePlay', 'controls shown'],
    ArrowLeft: ['seek -10', 'controls shown'], l: ['seek 10', 'controls shown'],
    ArrowUp: ['volume 0.05', 'controls shown'], ArrowDown: ['volume -0.05', 'controls shown'],
    m: ['mute true', 'controls shown'], f: ['fullscreen'], i: ['pip'],
    5: ['seek 50', 'controls shown'],
  };
  for (const [key, did] of Object.entries(expected)) {
    assert.deepEqual(page.press(key), { did, prevented: true }, key);
  }
  // Escape closes the menu and stays the browser's: it also leaves fullscreen.
  page.fire('qual-btn', 'click');
  assert.equal(page.el('qual-menu').classList.contains('open'), true);
  assert.deepEqual(page.press('Escape'), { did: ['menu closed', 'controls shown'], prevented: false });
  // A held Space does nothing more, and still must not scroll the page or click a button.
  assert.deepEqual(page.press(' ', { repeat: true }), { did: [], prevented: true });
  // A key the quality menu already handled, one with a modifier and one that is
  // not a shortcut are all left alone.
  assert.deepEqual(page.press('ArrowDown', { prevented: true }), { did: [], prevented: false });
  assert.deepEqual(page.press('f', { metaKey: true }), { did: [], prevented: false });
  assert.deepEqual(page.press('Home'), { did: [], prevented: false });
  // M flips the mute either way.
  assert.deepEqual((await keyboardPage(t, { muted: true })).press('m').did, ['mute false', 'controls shown']);
  // Text the viewer is editing keeps its keys.
  const editable = page.document.createElement('div');
  editable.isContentEditable = true;
  assert.deepEqual(page.press('k', { target: editable }), { did: [], prevented: false });
  // A live channel's tenths are of its seek range, as Home and End on the bar
  // are: 5 is the middle of 300 to 420.
  const live = await keyboardPage(t, { live: true });
  live.shakaPlayer.range = { start: 300, end: 420 };
  assert.deepEqual(live.press('5').did, ['seek 310', 'controls shown']);
  assert.deepEqual(live.playback.seeks(), [360]);
});

test('Shift with the left and right arrows seeks 60 seconds, shows it, and plain arrows keep their 10', async t => {
  const page = await keyboardPage(t);
  const toast = () => page.el('seek-toast').textContent;
  assert.deepEqual(page.press('ArrowRight', { shiftKey: true }), { did: ['seek 60', 'controls shown'], prevented: true });
  assert.equal(toast(), '快轉 60 秒');
  assert.deepEqual(page.press('ArrowLeft', { shiftKey: true }), { did: ['seek -60', 'controls shown'], prevented: true });
  assert.equal(toast(), '倒退 60 秒');
  assert.deepEqual(page.press('ArrowRight'), { did: ['seek 10', 'controls shown'], prevented: true });
  assert.equal(toast(), '快轉 10 秒');
  assert.deepEqual(page.press('ArrowLeft'), { did: ['seek -10', 'controls shown'], prevented: true });
  assert.equal(toast(), '倒退 10 秒');
  // Ctrl, Alt and Meta are the browser's whatever Shift does.
  for (const mod of ['ctrlKey', 'altKey', 'metaKey']) {
    for (const shiftKey of [false, true]) {
      for (const key of ['ArrowLeft', 'ArrowRight']) {
        assert.deepEqual(page.press(key, { [mod]: true, shiftKey }), { did: [], prevented: false }, `${mod} ${shiftKey} ${key}`);
      }
    }
  }
  // A held key repeats at the plain arrows' pace, and the volume keys ignore Shift.
  assert.deepEqual(page.press('ArrowRight', { shiftKey: true, repeat: true }), { did: [], prevented: true });
  page.clock.advance(200);
  assert.deepEqual(page.press('ArrowRight', { shiftKey: true, repeat: true }), { did: ['seek 60', 'controls shown'], prevented: true });
  assert.deepEqual(page.press('ArrowUp', { shiftKey: true }).did, ['volume 0.05', 'controls shown']);
  // A menu that took the key, and text being edited, keep it from the long seek too.
  assert.deepEqual(page.press('ArrowRight', { shiftKey: true, prevented: true }), { did: [], prevented: false });
  const field = page.document.createElement('input');
  field.type = 'text';
  assert.deepEqual(page.press('ArrowLeft', { shiftKey: true, target: field }), { did: [], prevented: false });
  const slider = page.document.createElement('input');
  slider.type = 'range';
  assert.deepEqual(page.press('ArrowLeft', { shiftKey: true, target: slider }).did, ['seek -60', 'controls shown']);
});

// The real playback on the fake Shaka: where a seek of the arrows lands.
async function arrowLanding(t, { live, at, key, shiftKey = false }) {
  const pg = await pageHarness(t, { real: true, liveSource: live });
  pg.shakaPlayer.range = { start: 300, end: 400 };
  pg.video.duration = 200;
  pg.video.currentTime = at;
  pg.fire(pg.el('wrap'), 'keydown', { ...keydown(key, { shiftKey }) });
  return pg.video.currentTime;
}

test('the long seek stops at the start and the end of what can be played, live and VOD', async t => {
  assert.equal(await arrowLanding(t, { live: false, at: 50, key: 'ArrowRight', shiftKey: true }), 110);
  assert.equal(await arrowLanding(t, { live: false, at: 50, key: 'ArrowLeft', shiftKey: true }), 0);
  assert.equal(await arrowLanding(t, { live: false, at: 170, key: 'ArrowRight', shiftKey: true }), 200);
  assert.equal(await arrowLanding(t, { live: false, at: 170, key: 'ArrowRight' }), 180);
  assert.equal(await arrowLanding(t, { live: false, at: 5, key: 'ArrowLeft' }), 0);
  assert.equal(await arrowLanding(t, { live: true, at: 340, key: 'ArrowLeft', shiftKey: true }), 300);
  assert.equal(await arrowLanding(t, { live: true, at: 320, key: 'ArrowRight', shiftKey: true }), 380);
  assert.equal(await arrowLanding(t, { live: true, at: 350, key: 'ArrowRight', shiftKey: true }), 399.5);
  assert.equal(await arrowLanding(t, { live: true, at: 380, key: 'ArrowRight' }), 390);
});

test('Space after a mouse click on a control pauses; after Tab it is the control\'s', async t => {
  for (const tabbed of [false, true]) {
    const page = await keyboardPage(t, { tabbed });
    const button = page.el('btn-play'), slider = page.el('vol-slider');
    assert.deepEqual(page.press(' ', { target: button }).did, tabbed ? [] : ['togglePlay', 'controls shown']);
    assert.equal(page.press(' ', { target: button }).prevented, !tabbed);
    assert.deepEqual(page.press('ArrowRight', { target: slider }), tabbed
      ? { did: [], prevented: false } : { did: ['seek 10', 'controls shown'], prevented: true });
    assert.deepEqual(page.press('k', { target: slider }).did, ['togglePlay', 'controls shown']);
    // A quality menu item is chosen with Space either way.
    page.playback.emit({ type: 'quality', view: { items: [{ label: '自動', height: null, checked: true }], badge: '', pinned: false, buttonLabel: 'x' } });
    assert.deepEqual(page.press(' ', { target: page.el('qual-menu').children[0] }), { did: [], prevented: false });
  }
  // The quality button opens its menu on Space only for a viewer who tabbed to it.
  for (const tabbed of [false, true]) {
    for (const key of [' ', 'Enter', 'ArrowDown']) {
      const page = await keyboardPage(t, { tabbed });
      const e = page.fire('qual-btn', 'keydown', keydown(key));
      const opens = key !== ' ' || tabbed;
      assert.equal(page.el('qual-menu').classList.contains('open'), opens, `${key} tabbed=${tabbed}`);
      if (opens) assert.equal(e.defaultPrevented, true, `${key} tabbed=${tabbed}`);
    }
  }
});

test('leaving PiP from the return button moves the focus to the PiP button', async t => {
  for (const onReturn of [true, false]) {
    const pg = await pageHarness(t, { pip: true });
    const wrap = pg.el('wrap'), back = pg.el('btn-pip-return'), other = pg.el('btn-fs');
    // The return button stops being displayed with the placeholder, and loses the focus with it.
    const remove = wrap.classList.remove;
    wrap.classList.remove = name => { remove(name); if (name === 'pip' && pg.document.activeElement === back) pg.document.activeElement = null; };
    wrap.classList.add('pip');
    (onReturn ? back : other).focus();
    pg.fire(pg.video, 'leavepictureinpicture');
    assert.equal(wrap.classList.contains('pip'), false);
    assert.equal(pg.document.activeElement, onReturn ? pg.el('btn-pip') : other);
  }
});

test('the controls stay readable on a bright frame and share one focus ring', () => {
  const html = fs.readFileSync(`${__dirname}/static/player.html`, 'utf8');
  const css = pageCSS();
  const rule = selector => {
    const at = css.indexOf(`\n${selector} {`);
    assert.ok(at >= 0, selector);
    return css.slice(at, css.indexOf('}', at));
  };
  // The shade is taller than the bar and darker at the bottom, without growing
  // the bar or taking the clicks above it.
  const shade = rule('#bottom-bar::before');
  for (const part of ['content: "";', 'position: absolute;', 'left: 0; right: 0; bottom: 0;', 'height: 120px;',
    'linear-gradient(to top, rgba(0,0,0,.85) 0%, transparent 100%)', 'pointer-events: none;', 'z-index: -1;']) {
    assert.ok(shade.includes(part), part);
  }
  const bar = rule('#bottom-bar');
  assert.ok(bar.includes('position: relative;') && bar.includes('z-index: 0;'), 'the shade must stay behind the bar\'s own controls');
  assert.ok(!bar.includes('background'), 'one shade, not two');
  assert.match(rule('#time-disp'), /\n  color: #fff;/);
  const track = rule('#prog-track');
  // Pinned by value; the contrast test below says what the values must reach.
  assert.ok(track.includes('background: rgba(255,255,255,.4);') && track.includes('box-shadow: 0 0 0 1px rgba(0,0,0,.5);'));
  // One ring, white between two dark edges, and nothing that takes it away.
  const ring = rule('#wrap :focus-visible');
  for (const part of ['outline: 2px solid #fff;', 'outline-offset: 2px;', 'box-shadow: 0 0 0 5px rgba(0,0,0,.65);']) assert.ok(ring.includes(part), part);
  assert.ok(!/outline:\s*(none|0)/.test(css), 'no control may drop the focus ring');
  assert.equal(css.match(/:focus-visible/g).length, 3, 'the ring, the menu item\'s inset and its highlight');
  assert.match(css, /\n#wrap \.qi:focus-visible \{ outline-offset: -2px; box-shadow: none; \}\n/);
  // Every control is inside #wrap, where the ring applies.
  const body = html.slice(html.indexOf('<body'));
  assert.ok(body.search(/<(button|input|a) |tabindex=/) > body.indexOf('<div id="wrap">'));
  // The quality menu fits "自動（1080p）" on one line, and a finger gets full rows.
  assert.ok(rule('#qual-menu').includes('min-width: 150px;'));
  assert.ok(rule('.qi').includes('white-space: nowrap;'));
  assert.match(css, /@media \(pointer: coarse\) \{\n  \.qi \{ min-height: 44px; \}\n\}/);
});

// WCAG contrast of two opaque sRGB colours, each [r, g, b] in 0..255.
const luminance = c => c.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; })
  .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a, b) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
// A colour of the given alpha laid over an opaque backdrop.
const over = (rgb, alpha, backdrop) => rgb.map((v, i) => v * alpha + backdrop[i] * (1 - alpha));
const cssRule = (css, selector) => {
  const at = css.indexOf(`\n${selector} {`);
  assert.ok(at >= 0, selector);
  return css.slice(at, css.indexOf('}', at));
};
const rgbaOf = text => text.match(/rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)/).slice(1).map(Number);

test('every var(--token) of the page is declared in :root, and every token declared there is used', () => {
  const declared = [...rootTokens(RAW_PAGE_CSS).keys()];
  const rest = RAW_PAGE_CSS.replace(ROOT_BLOCK, '\n');
  const used = new Set([...rest.matchAll(/var\((--[\w-]+)\)/g)].map(m => m[1]));
  // A property set on an element and read below it, such as --cue-lift on #wrap, is not a token.
  const local = new Set([...rest.matchAll(/(--[\w-]+)\s*:/g)].map(m => m[1]));
  assert.ok(declared.length > 0, 'a :root block with tokens');
  assert.equal(new Set(declared).size, declared.length, 'a token is declared once');
  assert.deepEqual([...used].filter(name => !declared.includes(name) && !local.has(name)), [], 'used but not declared');
  assert.deepEqual(declared.filter(name => !used.has(name)), [], 'declared but never used');
});

test('the unplayed part of the progress bar shows on a white frame and on a black one', () => {
  const track = cssRule(pageCSS(), '#prog-track');
  const [r, g, b, alpha] = rgbaOf(track.match(/\n  background: ([^;]+);/)[1]);
  const [er, eg, eb, edgeAlpha] = rgbaOf(track.match(/box-shadow: 0 0 0 1px ([^;]+);/)[1]);
  const WHITE = [255, 255, 255], BLACK = [0, 0, 0];
  // The track itself against black; its 1px edge, drawn on the picture, against white.
  assert.ok(contrast(over([r, g, b], alpha, BLACK), BLACK) >= 3, 'track on black');
  assert.ok(contrast(over([er, eg, eb], edgeAlpha, WHITE), WHITE) >= 3, 'edge on white');
  // The fill, the thumb and the height are not part of this.
  assert.ok(cssRule(pageCSS(), '#prog-fill').includes('background: #dc2626;'));
  assert.ok(track.includes('height: 4px;'));
});

test('the page declares itself dark, and asks for no motion when the viewer does', () => {
  const css = pageCSS();
  assert.match(cssRule(css, 'html, body'), /\n  color-scheme: dark;/);
  const reduced = css.match(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}\n/)[1];
  // The spinner stays visible as a still mark; the LIVE dot stays lit.
  assert.match(reduced, /#spinner svg \{ animation: none; \}/);
  assert.match(reduced, /#btn-live \.ldot \{ animation: none; \}/);
  assert.doesNotMatch(reduced, /display|opacity: 0|visibility/);
  // What fades in when it appears (menus, error, live-ended, unmute hint, title) shows at once.
  const noAnim = reduced.match(/([^{}\n]+(?:\n[^{}\n]+)*) \{ animation: none; \}/g).map(r => r.split('{')[0]).join(',').split(',').map(x => x.trim());
  for (const selector of ['.pop.open', '#error-box.show', '#wrap.live-ended #live-ended', '#unmute-hint:not([hidden])', '#channel-title.loaded']) {
    assert.ok(noAnim.includes(selector), selector);
    // Each of them has the animation that is switched off, and none leaves the element transparent.
    const line = css.split('\n').find(l => l.startsWith(`${selector} { animation: `));
    assert.match(line, /^.* \{ animation: (fade-in \.25s|pop-in \.12s ease-out); \}$/, selector);
  }
  assert.match(css, /@keyframes fade-in \{\s*from \{ opacity: 0; \}\s*\}/);
  assert.match(css, /@keyframes pop-in \{\s*from \{ opacity: 0; transform: translateY\(4px\); \}\s*\}/);
  // The controls change without easing; every transition of the control row is covered.
  const off = reduced.match(/([^{}\n]+) \{ transition: none; \}/)[1].split(',').map(x => x.trim());
  for (const selector of ['#overlay', '.ibtn', '.qi', '#prog-track', '#prog-thumb', '#prog-tip']) assert.ok(off.includes(selector), selector);
  // It comes after the rules it overrides.
  assert.ok(css.indexOf('@media (prefers-reduced-motion: reduce)') > css.lastIndexOf('animation: spin'));
  assert.ok(css.indexOf('@media (prefers-reduced-motion: reduce)') > css.lastIndexOf('transition: background .12s'));
});

test('every button of the control row is 44px at every width, and the volume popup clears the mute button', () => {
  const css = pageCSS();
  const ibtn = cssRule(css, '.ibtn');
  assert.match(ibtn, /min-width: 44px; min-height: 44px;/);
  // No media query shrinks or resizes it.
  assert.doesNotMatch(css, /\.ibtn \{ min-width/);
  // The rotated slider is lifted by half its 96px length, so its box ends above the button.
  const popup = css.match(/@media \(max-width: 500px\) \{\n  #vol-slider \{([\s\S]*?)\n  \}/)[1];
  assert.match(popup, /width: 96px;/);
  assert.match(popup, /bottom: calc\(100% \+ 8px\);/);
  assert.match(popup, /transform: translate\(-50%, -48px\) rotate\(-90deg\);/);
});

// What a screen reader says and the tooltip shows, as the page has them.
const named = el => [el.getAttribute('aria-label'), el.title];

test('each control is named for what it does now, with its shortcut in the tooltip', async t => {
  const pg = await pageHarness(t, { pip: true });
  const { video, document: doc } = pg;
  const [btnPlay, btnMute, btnFs, btnPip, btnLive] = ['btn-play', 'btn-mute', 'btn-fs', 'btn-pip', 'btn-live'].map(pg.el);
  const face = name => pg.playback.emit({ type: 'state', state: { ...LOADING, ready: true, face: name } });
  face('pause'); assert.deepEqual(named(btnPlay), ['暫停', '暫停（Space / K）']);
  face('play'); assert.deepEqual(named(btnPlay), ['播放', '播放（Space / K）']);
  pg.fire(video, 'volumechange'); assert.deepEqual(named(btnMute), ['靜音', '靜音（M）']);
  video.muted = true; assert.deepEqual(named(btnMute), ['取消靜音', '取消靜音（M）']);
  // Volume zero shows the muted icon, so the name goes with it.
  video.muted = false; video.volume = 0; assert.deepEqual(named(btnMute), ['取消靜音', '取消靜音（M）']);
  pg.fire(doc, 'fullscreenchange'); assert.deepEqual(named(btnFs), ['全螢幕', '全螢幕（F）']);
  doc.fullscreenElement = pg.el('wrap');
  pg.fire(doc, 'fullscreenchange'); assert.deepEqual(named(btnFs), ['離開全螢幕', '離開全螢幕（F）']);
  pg.fire(video, 'leavepictureinpicture'); assert.deepEqual(named(btnPip), ['子母畫面', '子母畫面（I）']);
  doc.pictureInPictureElement = video;
  pg.fire(video, 'enterpictureinpicture'); assert.deepEqual(named(btnPip), ['結束子母畫面', '結束子母畫面（I）']);
  // The live button has no shortcut: at the edge it is an indicator, behind it a way back.
  pg.shakaPlayer.range = { start: 0, end: 105 };
  pg.playback.emit({ type: 'state', state: { ...LOADING, live: true } });
  video.currentTime = 105 - 5;
  pg.playback.emit({ type: 'progress' }); assert.deepEqual(named(btnLive), ['直播中', '直播中']);
  video.currentTime = 50;
  pg.playback.emit({ type: 'progress' }); assert.deepEqual(named(btnLive), ['回到直播', '回到直播']);
});

test('the markup gives every control the keys of its names, in Traditional Chinese the names it always had, and marks what is announced', async t => {
  const html = PLAYER_HTML;
  const buttons = [...html.matchAll(/<button class="ibtn" id="([\w-]+)"([^>]*)>/g)];
  assert.deepEqual(buttons.map(b => b[1]), ['btn-play', 'btn-back', 'btn-fwd', 'btn-live', 'btn-mute', 'trk-btn', 'qual-btn', 'btn-pip', 'btn-fs']);
  // The markup carries keys (data-t-aria-label, data-t-title); the page writes
  // their words at start-up, and here the Traditional Chinese ones are read.
  const zh = (await zhCatalogue()).default;
  const names = {};
  for (const [, id, attrs] of buttons) {
    const label = attrs.match(/data-t-aria-label="([^"]+)"/), title = attrs.match(/data-t-title="([^"]+)"/);
    assert.ok(label && title, id);
    names[id] = [zh[label[1]], zh[title[1]]];
  }
  assert.deepEqual(names, {
    'btn-play': ['播放', '播放（Space / K）'], 'btn-back': ['倒退 10 秒', '倒退 10 秒（← / J），倒退 60 秒（Shift+←）'],
    'btn-fwd': ['快轉 10 秒', '快轉 10 秒（→ / L），快轉 60 秒（Shift+→）'], 'btn-live': ['直播中', '直播中'],
    'btn-mute': ['靜音', '靜音（M）'], 'trk-btn': ['字幕與音軌', '字幕與音軌'], 'qual-btn': ['畫質選單', '畫質'],
    'btn-pip': ['子母畫面', '子母畫面（I）'], 'btn-fs': ['全螢幕', '全螢幕（F）'],
  });
  // The seek buttons say what the seek toast says.
  const pg = await pageHarness(t);
  for (const id of ['btn-back', 'btn-fwd']) {
    pg.fire(id, 'click');
    assert.equal(pg.el('seek-toast').textContent, names[id][0], id);
  }
  // An error interrupts; the seek and volume toast and the retry line wait their turn.
  assert.match(html, /<div id="error-box" role="alert">/);
  assert.match(html, /<div id="seek-toast" role="status"><\/div>/);
  // The menu speaks the page's language.
  const script = fs.readFileSync(`${__dirname}/static/player/page.js`, 'utf8');
  const qualitySource = fs.readFileSync(`${__dirname}/static/player/quality.mjs`, 'utf8');
  assert.ok(qualitySource.includes("activeHeight ? t('qualityAutoNow', activeHeight) : t('qualityAuto')"));
  assert.ok(qualitySource.includes("t('qualityMenuPinned', pinned)"));
  assert.equal(zh.qualityAutoNow(720), '自動（720p）');
  assert.equal(zh.qualityMenuPinned(720), '畫質選單，已指定 720p');
  assert.ok(!/['`]Auto\b/.test(script) && !/['`]Auto\b/.test(qualitySource));
});

test('Home and End on the progress bar go to the start and the end of what can be played', async t => {
  const pg = await pageHarness(t), bar = pg.el('prog-wrap'), overlay = pg.el('overlay');
  pg.video.duration = 120;
  const press = (key, mods = {}) => {
    overlay.classList.add('hidden');
    return pg.fire(bar, 'keydown', { key, ctrlKey: false, metaKey: false, altKey: false, ...mods }).defaultPrevented;
  };
  const shown = () => !overlay.classList.contains('hidden');
  let taken = 0;
  const take = () => { const all = pg.playback.seeks(), fresh = all.slice(taken); taken = all.length; return fresh; };
  assert.equal(press('Home'), true); assert.equal(shown(), true);
  assert.equal(press('End'), true); assert.equal(shown(), true);
  assert.deepEqual(take(), [0, 120]);
  // A live channel's bar spans its seek range; End is the live edge.
  pg.shakaPlayer.range = { start: 300, end: 420 };
  pg.playback.emit({ type: 'state', state: { ...LOADING, ready: true, live: true } });
  press('Home'); press('End');
  assert.deepEqual(take(), [300, 420]);
  // Other keys and modified ones are not the bar's.
  for (const [key, mods] of [['PageUp', {}], ['Home', { metaKey: true }], ['End', { ctrlKey: true }], ['Home', { altKey: true }]]) {
    assert.equal(press(key, mods), false, key);
    assert.equal(shown(), false, key);
  }
  assert.deepEqual(take(), []);
  // ArrowLeft is the page's shortcut, ten seconds back: the bar does not also
  // take it for a jump of its own.
  pg.video.currentTime = 360;
  press('ArrowLeft');
  assert.deepEqual(take(), [350]);
  // ArrowRight is the page's, ten seconds forward, and not the bar's End.
  press('ArrowRight');
  assert.deepEqual(take(), [360]);
  // A seek range that cannot be read is a seek that did not happen.
  pg.shakaPlayer.seekRange = () => { throw new Error('no range'); };
  assert.equal(press('End'), true);
  assert.deepEqual([take(), shown()], [[], false]);
  // A seek playback cannot make is logged, and the controls stay as they were.
  const refused = await livePage(t, 50);
  Object.defineProperty(refused.video, 'currentTime', { get: () => 350, set() { throw new Error('refused'); } });
  refused.el('overlay').classList.add('hidden');
  assert.equal(refused.fire('prog-wrap', 'keydown', keydown('Home')).defaultPrevented, true);
  assert.equal(refused.el('overlay').classList.contains('hidden'), true);
  assert.deepEqual(refused.warnings.map(w => w[0]), ['[progress seek failed]']);
  // With nothing loaded the key is still the bar's, and nothing else happens.
  const none = await pageHarness(t, { supported: false });
  none.el('overlay').classList.add('hidden');
  assert.equal(none.fire('prog-wrap', 'keydown', keydown('Home')).defaultPrevented, true);
  assert.equal(none.el('overlay').classList.contains('hidden'), true);
  assert.deepEqual(none.playback.calls, []);
});

test('a drag on the progress bar still seeks to the fraction under the pointer', async t => {
  const pg = await pageHarness(t), bar = pg.el('prog-wrap');
  const fill = pg.el('prog-fill'), thumb = pg.el('prog-thumb'), tip = pg.el('prog-tip');
  pg.video.duration = 200; bar.rect = { left: 0, width: 1000 };
  const down = clientX => pg.fire(bar, 'pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0, clientX });
  down(250);
  assert.deepEqual([pg.playback.seeks(), fill.style.width, thumb.style.left, tip.style.left, tip.classList.contains('show')],
    [[50], '25%', '25%', '25%', true]);
  // A bar that has no width has no fraction to seek to.
  bar.rect = { left: 0, width: 0 }; down(500);
  assert.deepEqual([pg.playback.seeks(), fill.style.width], [[50], '25%']);
  // Nothing loaded: nothing to seek.
  const none = await pageHarness(t, { supported: false });
  none.el('prog-wrap').rect = { left: 0, width: 1000 };
  none.fire('prog-wrap', 'pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 500 });
  assert.deepEqual([none.playback.calls, none.el('prog-fill').style.width], [[], undefined]);
});

// The page's handling of iOS's own fullscreen player: the events a video and
// the document send, on a clock the test moves, with a playback whose play()
// succeeds or is refused. at(ms, type) moves the clock to ms and sends type.
async function iosFullscreen(t, { playback = true, refuse = false } = {}) {
  const pg = await pageHarness(t, { supported: playback, refusePlay: refuse });
  pg.video.paused = false;
  const overlay = pg.el('overlay');
  return {
    pg, overlay,
    get plays() {
      const plays = pg.playback.plays();
      assert.ok(plays.every(c => c[1] === false), 'a resume must not fall back to muted playback');
      return plays.length;
    },
    shown: () => !overlay.classList.contains('hidden'),
    async at(ms, type) {
      await pg.clock.advance(ms - pg.clock.now());
      if (type === 'pause') pg.video.pause();
      else if (type === 'play') pg.video.paused = false;
      else if (type === 'input') pg.fire(pg.document, 'pointerdown');
      else pg.fire(pg.video, type);
      await settle();
    },
  };
}
const NATIVE_EXIT_PAUSE_BEFORE = 500, NATIVE_EXIT_PAUSE_AFTER = 1500;

test('leaving the iPhone fullscreen player does not leave the video paused', async t => {
  const before = NATIVE_EXIT_PAUSE_BEFORE, after = NATIVE_EXIT_PAUSE_AFTER;
  let h = await iosFullscreen(t);
  h.overlay.classList.add('hidden');
  await h.at(0, 'webkitbeginfullscreen');
  // What iOS 18.5 does on ✕: a pause, the exit a few ms later, and a second
  // pause about 450 ms after it. Both pauses are undone.
  await h.at(5000, 'pause'); await h.at(5006, 'webkitendfullscreen');
  assert.equal(h.plays, 1);
  await h.at(5450, 'pause');
  assert.equal(h.plays, 2);
  assert.equal(h.shown(), true, 'the controls come back with the video');
  // After the exit has settled a pause is the viewer's.
  await h.at(5006 + after, 'pause');
  assert.equal(h.plays, 2);
  // A second visit to fullscreen, left just inside the limit; the pause that
  // follows is counted from the exit, not from the pause before it.
  await h.at(8000, 'play'); await h.at(9000, 'webkitbeginfullscreen');
  await h.at(10000, 'pause'); await h.at(10000 + before - 1, 'webkitendfullscreen');
  assert.equal(h.plays, 3);
  await h.at(10000 + before - 1 + after - 1, 'pause');
  assert.equal(h.plays, 4);
  // Swiped away: the exit comes first, while the video still plays, and the
  // pause about 250 ms later.
  h = await iosFullscreen(t);
  await h.at(100, 'webkitbeginfullscreen'); await h.at(300, 'webkitendfullscreen');
  assert.equal(h.plays, 0, 'nothing to resume while it plays');
  await h.at(560, 'pause');
  assert.equal(h.plays, 1);
  await h.at(300 + after, 'pause');
  assert.equal(h.plays, 1);
  // The same after a pause and a play inside fullscreen.
  h = await iosFullscreen(t);
  await h.at(0, 'webkitbeginfullscreen'); await h.at(1000, 'pause'); await h.at(1200, 'play'); await h.at(1300, 'webkitendfullscreen');
  assert.equal(h.plays, 0);
  await h.at(1560, 'pause');
  assert.equal(h.plays, 1);
  // The controls go back to hiding themselves once the viewer is watching again.
  h = await iosFullscreen(t);
  h.overlay.classList.add('hidden');
  await h.at(0, 'webkitbeginfullscreen'); await h.at(1000, 'pause'); await h.at(1004, 'webkitendfullscreen');
  assert.equal(h.shown(), true);
  await h.pg.clock.advance(3000);
  assert.equal(h.shown(), false);
});

test('a pause the viewer made stays: inside fullscreen, or on the page right after leaving it', async t => {
  // Paused in the system player, then closed later.
  let h = await iosFullscreen(t);
  await h.at(0, 'webkitbeginfullscreen'); await h.at(2000, 'pause'); await h.at(2000 + NATIVE_EXIT_PAUSE_BEFORE, 'webkitendfullscreen');
  assert.equal(h.plays, 0);
  await h.at(2600, 'play'); await h.at(2900, 'pause');
  assert.equal(h.plays, 0, 'nothing to undo after an exit that was not resumed');
  // Resumed after ✕, then the viewer touches the page and pauses within the window.
  h = await iosFullscreen(t);
  await h.at(0, 'webkitbeginfullscreen'); await h.at(3000, 'pause'); await h.at(3004, 'webkitendfullscreen');
  assert.equal(h.plays, 1);
  await h.at(3300, 'input'); await h.at(3350, 'pause');
  assert.equal(h.plays, 1);
  // Paused on the page, then into fullscreen and out: that pause was not the exit's.
  h = await iosFullscreen(t);
  await h.at(1000, 'pause'); assert.equal(h.plays, 0);
  await h.at(1100, 'webkitbeginfullscreen'); await h.at(1300, 'webkitendfullscreen');
  assert.equal(h.plays, 0);
  // The video ran out as fullscreen closed: playing it again would start it over.
  h = await iosFullscreen(t);
  await h.at(0, 'webkitbeginfullscreen'); await h.at(900, 'webkitendfullscreen');
  h.pg.video.ended = true; await h.at(1000, 'pause');
  assert.equal(h.plays, 0);
});

test('a refused resume after leaving fullscreen leaves the page as it was', async t => {
  const refused = await iosFullscreen(t, { refuse: true });
  refused.overlay.classList.add('hidden');
  await refused.at(0, 'webkitbeginfullscreen'); await refused.at(1000, 'pause'); await refused.at(1004, 'webkitendfullscreen');
  assert.deepEqual([refused.plays, refused.shown()], [1, false]);
  // Before anything is loaded there is nothing to resume.
  const unloaded = await iosFullscreen(t, { playback: false });
  await unloaded.at(0, 'webkitbeginfullscreen'); await unloaded.at(1000, 'pause'); await unloaded.at(1004, 'webkitendfullscreen');
  assert.equal(unloaded.plays, 0);
});


test('the page starts the real playback: the player loads the health response\'s manifest and the loaded state reaches the controls', async t => {
  const health = { title: 'Channel One', running: true, manifest_url: '/v1/channels/c1/manifest.mpd', drm: { playready: false, widevine: false } };
  const pg = await pageHarness(t, { real: true, deferStart: true, health });
  const spinner = watchClass(pg.el('spinner'), 'show');
  await pg.start();
  assert.deepEqual(pg.fetched, ['/v1/channels/c1/health']);
  assert.deepEqual(pg.shakaPlayer.loads.map(load => load.url), ['/v1/channels/c1/manifest.mpd']);
  assert.deepEqual(spinner, [true, false], 'the spinner shows while loading and goes when loaded');
  assert.equal(pg.el('error-box').classList.contains('show'), false);
  assert.equal(pg.document.title, 'Channel One — Sluice');
});
test("the player sets its text in the admin UI's font stack", () => {
  const css = fs.readFileSync(`${__dirname}/static/admin/admin.css`, 'utf8');
  const html = fs.readFileSync(`${__dirname}/static/player.html`, 'utf8');
  const stack = css.match(/--font:\s*([^;]+);/)[1];
  const body = html.match(/html, body \{[^}]*font-family:\s*([^;]+);/)[1];
  assert.equal(body, stack);
  // Its buttons carry words too, and a button does not inherit a font.
  assert.match(html, /\nbutton \{ font-family: inherit; \}\n/);
});

const qualityModule = import('./static/player/quality.mjs');
const variant = (id, height, more = {}) =>
  ({ id, height, bandwidth: height * 1000, language: 'en', active: false, ...more });
const mapStorage = (initial = {}) => {
  const map = new Map(Object.entries(initial));
  return { map, getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, v); }, removeItem: k => { map.delete(k); } };
};
const QKEY = 'sluice.player.quality.c1';
async function qualityHarness(t, { tracks = [], storage = mapStorage() } = {}) {
  const { createQuality } = await qualityModule;
  t.mock.method(console, 'warn', () => {});
  const player = new Player();
  player.tracks = tracks;
  const quality = createQuality({ player, storage, key: QKEY });
  return { player, storage, quality, abr: () => player.configs.map(c => c.abr.enabled) };
}
const ladder = () => [variant(1, 480), variant(2, 720, { active: true }), variant(3, 1080)];

test('Quality preference: automatic by default, and the view says what is playing', async t => {
  const h = await qualityHarness(t, { tracks: ladder() });
  h.quality.loaded(true);
  assert.deepEqual(h.abr(), [true]);
  assert.deepEqual(h.player.selections, []);
  assert.deepEqual(h.quality.view(), {
    items: [
      { label: '自動（720p）', height: null, checked: true },
      { label: '1080p', height: 1080, checked: false },
      { label: '720p', height: 720, checked: false },
      { label: '480p', height: 480, checked: false },
    ],
    badge: '720', pinned: false, buttonLabel: '畫質選單，自動，目前 720p',
  });
  const idle = await qualityHarness(t, { tracks: [variant(1, 480)] });
  idle.quality.loaded(true);
  const view = idle.quality.view();
  assert.deepEqual([view.items[0].label, view.badge, view.buttonLabel], ['自動', '', '畫質選單，自動']);
});

test('Quality preference: choosing a height turns ABR off and selects it, keeping the choice', async t => {
  const h = await qualityHarness(t, { tracks: ladder() });
  h.quality.loaded(true);
  h.quality.choose(1080);
  assert.deepEqual(h.abr(), [true, false]);
  assert.deepEqual(h.player.selections.map(s => [s.track.id, s.clearBuffer, s.safeMargin]), [[3, true, 3]]);
  assert.equal(h.storage.map.get(QKEY), '1080');
  const view = h.quality.view();
  assert.equal(view.badge, '1080');
  assert.equal(view.pinned, true);
  assert.equal(view.buttonLabel, '畫質選單，已指定 1080p');
  assert.deepEqual(view.items.map(i => i.checked), [false, true, false, false]);
});

test('Quality preference: a height means the variant with the audio being heard', async t => {
  const tracks = [
    variant(1, 720, { language: 'fr', active: true }),
    variant(2, 1080, { language: 'en', bandwidth: 9000 }),
    variant(3, 1080, { language: 'fr', bandwidth: 2000 }),
    variant(4, 1080, { language: 'fr', bandwidth: 3000 }),
  ];
  const h = await qualityHarness(t, { tracks });
  h.quality.choose(1080);
  assert.deepEqual(h.player.selections.map(s => s.track.id), [4]);
});

test('Quality preference: a saved height comes back on the first load only', async t => {
  const h = await qualityHarness(t, { tracks: ladder(), storage: mapStorage({ [QKEY]: '720' }) });
  h.quality.loaded(true);
  assert.deepEqual(h.abr(), [false]);
  assert.deepEqual(h.player.selections.map(s => [s.track.id, s.clearBuffer, s.safeMargin]), [[2, false, undefined]]);
  h.storage.map.set(QKEY, '480');
  h.quality.loaded(false);
  assert.deepEqual(h.player.selections.map(s => s.track.id), [2, 2]);
});

test('Quality preference: a saved height the channel does not offer is dropped', async t => {
  const h = await qualityHarness(t, { tracks: ladder(), storage: mapStorage({ [QKEY]: '2160' }) });
  h.quality.loaded(true);
  assert.equal(h.storage.map.has(QKEY), false);
  assert.deepEqual(h.abr(), [true]);
  assert.equal(h.quality.view().pinned, false);
  for (const bad of ['abc', '0', '-720']) {
    const g = await qualityHarness(t, { tracks: ladder(), storage: mapStorage({ [QKEY]: bad }) });
    g.quality.loaded(true);
    assert.deepEqual(g.abr(), [true], bad);
  }
});

test('Quality preference: a height keeps the audio that is playing, down to its roles, channels and codec', async t => {
  const main = { label: 'Main', audioRoles: ['main', 'dub'], channelsCount: 2, audioCodec: 'mp4a.40.2' };
  // What else is at 1080p, every one of a higher bandwidth than the main audio.
  const others = [{ language: 'ja' }, { label: 'Kids' }, { audioRoles: ['commentary'] }, { channelsCount: 6 }, { audioCodec: 'ec-3' }];
  for (const other of others) {
    const h = await qualityHarness(t, { tracks: [variant(1, 720, { ...main, active: true }),
      variant(2, 1080, { ...main, audioRoles: ['dub', 'main'], codecs: 'avc1.640028,mp4a.40.2' }), variant(3, 1080, { ...main, ...other, bandwidth: 9e6 })] });
    h.quality.loaded(true);
    h.quality.choose(1080);
    assert.deepEqual(h.player.selections.map(s => s.track.id), [2], JSON.stringify(other));
  }
});

test('Quality preference: a height that has the audio only in another codec plays that one, not another language', async t => {
  const h = await qualityHarness(t, { tracks: [variant(1, 1080, { active: true, language: 'ja', audioCodec: 'mp4a.40.2' }),
    variant(2, 360, { language: 'ja', audioCodec: 'mp4a.40.5' }), variant(3, 360, { language: 'en', audioCodec: 'mp4a.40.5', bandwidth: 9e6 })] });
  h.quality.loaded(true);
  h.quality.choose(360);
  assert.deepEqual(h.player.selections.map(s => s.track.id), [2]);
});

test('Quality preference: a pinned height survives its own disappearance', async t => {
  const h = await qualityHarness(t, { tracks: ladder() });
  h.quality.loaded(true);
  h.quality.choose(1080);
  h.player.selections.length = 0;
  h.player.tracks = [variant(1, 480), variant(2, 720, { active: true })];
  h.quality.tracksChanged();
  assert.equal(h.abr().at(-1), false);
  assert.deepEqual(h.player.selections, []);
  const view = h.quality.view();
  assert.deepEqual(view.items.map(i => i.checked), [false, false, false]);
  assert.equal(view.badge, '1080');
  h.player.tracks = ladder();
  h.quality.tracksChanged();
  assert.deepEqual(h.player.selections.map(s => [s.track.id, s.clearBuffer]), [[3, false]]);
});

test('Quality preference: a choice made while reconnecting is recorded and applied after the load', async t => {
  const h = await qualityHarness(t, { tracks: ladder() });
  h.quality.loaded(true);
  h.player.configs.length = 0;
  h.quality.unloaded();
  h.player.tracks = [];
  h.quality.choose(720);
  assert.deepEqual(h.player.configs, []);
  assert.deepEqual(h.player.selections, []);
  assert.equal(h.storage.map.get(QKEY), '720');
  const view = h.quality.view();
  assert.deepEqual(view.items.map(i => [i.height, i.checked]), [[null, false], [1080, false], [720, true], [480, false]]);
  h.player.tracks = ladder();
  h.quality.loaded(false);
  assert.deepEqual(h.player.selections.map(s => [s.track.id, s.clearBuffer]), [[2, false]]);
});

test('Quality preference: choosing automatic after a height turns ABR on and forgets the saved height', async t => {
  const h = await qualityHarness(t, { tracks: ladder() });
  h.quality.loaded(true);
  h.quality.choose(1080);
  assert.equal(h.storage.map.get(QKEY), '1080');
  h.quality.choose(null);
  assert.equal(h.abr().at(-1), true);
  assert.equal(h.storage.map.has(QKEY), false);
  assert.equal(h.quality.view().pinned, false);
});

test('Quality preference: a storage that throws, or none, never stops the preference', async t => {
  const boom = () => { throw new Error('storage'); };
  for (const storage of [{ getItem: boom, setItem: boom, removeItem: boom }, null]) {
    const h = await qualityHarness(t, { tracks: ladder(), storage });
    h.quality.loaded(true);
    h.quality.choose(1080);
    assert.deepEqual(h.player.selections.map(s => s.track.id), [3]);
    assert.equal(h.quality.view().pinned, true);
    h.quality.choose(null);
    assert.equal(h.abr().at(-1), true);
    assert.equal(h.quality.view().pinned, false);
  }
});

test('Quality preference: tracks that cannot be read give no view and no exception', async t => {
  const h = await qualityHarness(t, { tracks: ladder() });
  h.quality.loaded(true);
  h.player.tracksError = new Error('unloaded');
  h.player.configs.length = 0;
  assert.equal(h.quality.view(), null);
  assert.doesNotThrow(() => h.quality.choose(1080));
  assert.doesNotThrow(() => h.quality.tracksChanged());
  assert.deepEqual(h.player.configs, []);
  assert.deepEqual(h.player.selections, []);
});

test('Quality preference: a height the current tracks do not offer turns ABR off and selects nothing', async t => {
  const h = await qualityHarness(t, { tracks: [variant(1, 480), variant(2, 720, { active: true })] });
  h.quality.loaded(true);
  h.quality.choose(1080);
  assert.equal(h.abr().at(-1), false);
  assert.deepEqual(h.player.selections, []);
  assert.equal(h.quality.view().pinned, true);
  assert.equal(h.storage.map.get(QKEY), '1080');
});

// Through createPlayback: the module is wired to the lifecycle, not just correct.
const qualityEvents = h => h.events.filter(e => e.type === 'quality');

test('playback emits the quality view before loaded, and restores a saved height', async t => {
  const { createPlayback } = await playbackModule;
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const clock = new Clock(), player = new Player(), video = new Video(), events = [];
  player.tracks = ladder();
  const storage = mapStorage({ [QKEY]: '1080' });
  const playback = createPlayback({
    player, video, clock, quality: { storage, key: QKEY },
    context: { dragging: () => false, hidden: () => false },
    source: async () => ({ manifestURL: '/channel/master.m3u8', drmServers: {} }),
    onEvent: event => events.push(event),
  });
  t.after(() => playback.dispose());
  await playback.start();
  const types = events.map(e => e.type);
  assert.ok(types.indexOf('quality') >= 0 && types.indexOf('quality') < types.indexOf('loaded'));
  assert.deepEqual(player.selections.map(s => [s.track.id, s.clearBuffer]), [[3, false]]);
  const view = events.findLast(e => e.type === 'quality').view;
  assert.equal(view.pinned, true);
  assert.equal(view.badge, '1080');
});

test('chooseQuality waits for a reconnect to finish loading, and applies at once otherwise', async t => {
  const h = await harness(t);
  h.player.tracks = ladder();
  await h.playback.start();
  h.playback.chooseQuality(1080);
  assert.deepEqual(h.player.selections.map(s => [s.track.id, s.clearBuffer, s.safeMargin]), [[3, true, 3]]);
  assert.equal(qualityEvents(h).at(-1).view.badge, '1080');
  h.player.selections.length = 0;
  const reload = deferred();
  h.player.loadHandler = async () => { await reload.promise; };
  h.player.emit('error', { severity: 2, code: 1001 });
  await settle(); await h.clock.advance(5000);
  assert.equal(h.state().loading, true);
  h.playback.chooseQuality(480);
  assert.deepEqual(h.player.selections, []);
  reload.resolve(); await settle(); await h.clock.advance(5000);
  assert.equal(h.state().loading, false);
  assert.deepEqual(h.player.selections.map(s => [s.track.id, s.clearBuffer]), [[1, false]]);
});

test('the player events that change the quality view produce one, until dispose', async t => {
  const h = await harness(t);
  h.player.tracks = ladder();
  await h.playback.start();
  for (const type of ['trackschanged', 'adaptation', 'variantchanged']) {
    const before = qualityEvents(h).length;
    h.player.emit(type);
    assert.equal(qualityEvents(h).length, before + 1, type);
  }
  await h.playback.dispose();
  const after = qualityEvents(h).length;
  for (const type of ['trackschanged', 'adaptation', 'variantchanged']) h.player.emit(type);
  h.playback.chooseQuality(720);
  assert.equal(qualityEvents(h).length, after);
});

// ── The player page: behaviour a viewer meets, each through the page's events ─

// A page whose video is playing. look() is what the viewer sees of the controls
// and the cursor; the page hides both 3 seconds after the last thing that
// showed them.
async function playingPage(t, more) {
  const pg = await pageHarness(t, more);
  pg.video.paused = false;
  pg.look = () => [!pg.el('overlay').classList.contains('hidden'), pg.el('wrap').style.cursor];
  pg.mouseMove = () => pg.fire('wrap', 'mousemove');
  return pg;
}
const SHOWN = [true, ''], HIDDEN = [false, 'none'];

test('while the video plays, the controls and the cursor go 3 seconds after the last mouse move; paused, they stay', async t => {
  const pg = await playingPage(t);
  pg.mouseMove();
  await pg.clock.advance(2999);
  assert.deepEqual(pg.look(), SHOWN);
  await pg.clock.advance(1);
  assert.deepEqual(pg.look(), HIDDEN);
  // A move brings them back, and the 3 seconds count from the last move.
  pg.mouseMove();
  assert.deepEqual(pg.look(), SHOWN);
  await pg.clock.advance(2000); pg.mouseMove();
  await pg.clock.advance(2999);
  assert.deepEqual(pg.look(), SHOWN);
  await pg.clock.advance(1);
  assert.deepEqual(pg.look(), HIDDEN);
  pg.video.paused = true;
  pg.mouseMove();
  await pg.clock.advance(60000);
  assert.deepEqual(pg.look(), SHOWN);
});

test('a hide timer that fires after the video was paused leaves the controls and the cursor; one that fires while it plays hides them', async t => {
  const pg = await playingPage(t);
  pg.mouseMove();
  await pg.clock.advance(1000);
  // The pause reaches the video without the page's pause event, so the 3 seconds still run out.
  pg.video.paused = true;
  await pg.clock.advance(2000);
  assert.deepEqual(pg.look(), SHOWN);
  await pg.clock.advance(60000);
  assert.deepEqual(pg.look(), SHOWN);
  // Playing again, the next move starts the 3 seconds and they hide.
  pg.video.paused = false;
  pg.mouseMove();
  await pg.clock.advance(3000);
  assert.deepEqual(pg.look(), HIDDEN);
});

// Pauses a playing page the way the playback reports it, then resumes it with
// run(pg) and lets the page's own timers go: look() is what the viewer sees
// once 3 seconds have passed with nothing else moved.
async function resumedLook(t, run) {
  const pg = await playingPage(t);
  pg.el('wrap').clientWidth = 1000;
  pg.video.pause();
  pg.playback.emit({ type: 'pause' });
  assert.deepEqual(pg.look(), SHOWN);
  await pg.clock.advance(10000);
  pg.playback.did.toggle = 'played';
  run(pg);
  await pg.clock.advance(400);
  assert.equal(pg.video.paused, false);
  await pg.clock.advance(2000);
  assert.deepEqual(pg.look(), SHOWN);
  await pg.clock.advance(1000);
  return pg.look();
}

test('after a pause, resuming with K, Space or a click on the surface hides the controls 3 seconds later without further activity', async t => {
  assert.deepEqual(await resumedLook(t, pg => pg.fire('wrap', 'keydown', keydown('k'))), HIDDEN, 'K');
  assert.deepEqual(await resumedLook(t, pg => pg.fire('wrap', 'keydown', keydown(' '))), HIDDEN, 'Space');
  assert.deepEqual(await resumedLook(t, pg => pg.fire(pg.video, 'click', { clientX: 900 })), HIDDEN, 'a click on the surface');
});

// The playback reports play when the video starts, whoever started it; the
// play button and the system's media controls tell the page nothing else.
test('after a pause, the controls hide 3 seconds after the playback reports play, when the play button or the system resumed it', async t => {
  assert.deepEqual(await resumedLook(t, pg => { pg.fire('btn-play', 'click'); pg.playback.emit({ type: 'play' }); }), HIDDEN, 'the play button');
  assert.deepEqual(await resumedLook(t, pg => { pg.video.paused = false; pg.playback.emit({ type: 'play' }); }), HIDDEN, 'the system media controls');
});

test('when the video starts by itself as the page loads, the controls hide 3 seconds later', async t => {
  const pg = await playingPage(t);
  pg.playback.emit({ type: 'play' });
  await pg.clock.advance(2999);
  assert.deepEqual(pg.look(), SHOWN);
  await pg.clock.advance(1);
  assert.deepEqual(pg.look(), HIDDEN);
});

test('the playback reporting play while the controls are hidden leaves them hidden', async t => {
  const pg = await playingPage(t);
  pg.mouseMove();
  await pg.clock.advance(3000);
  assert.deepEqual(pg.look(), HIDDEN);
  pg.playback.emit({ type: 'play' });
  assert.deepEqual(pg.look(), HIDDEN);
});

test('a mouse resting on the top or bottom bar keeps the controls, and leaving the bar starts the 3 seconds again', async t => {
  for (const id of ['top-bar', 'bottom-bar']) {
    const pg = await playingPage(t);
    pg.fire(id, 'pointerenter', { pointerType: 'mouse' });
    pg.mouseMove();
    await pg.clock.advance(10000);
    assert.deepEqual(pg.look(), SHOWN, id);
    pg.fire(id, 'pointerleave', { pointerType: 'mouse' });
    await pg.clock.advance(2999);
    assert.deepEqual(pg.look(), SHOWN, id);
    await pg.clock.advance(1);
    assert.deepEqual(pg.look(), HIDDEN, id);
  }
  // A finger on a bar is not a mouse resting there.
  const pg = await playingPage(t);
  pg.fire('bottom-bar', 'pointerenter', { pointerType: 'touch' });
  pg.mouseMove();
  await pg.clock.advance(3000);
  assert.deepEqual(pg.look(), HIDDEN);
});

test('an open quality menu keeps the controls, and closing it starts the 3 seconds again', async t => {
  const pg = await playingPage(t);
  pg.fire('qual-btn', 'click');
  assert.equal(pg.el('qual-menu').classList.contains('open'), true);
  pg.mouseMove();
  await pg.clock.advance(10000);
  assert.deepEqual(pg.look(), SHOWN);
  pg.fire(pg.document, 'click');
  assert.equal(pg.el('qual-menu').classList.contains('open'), false);
  await pg.clock.advance(2999);
  assert.deepEqual(pg.look(), SHOWN);
  await pg.clock.advance(1);
  assert.deepEqual(pg.look(), HIDDEN);
});

test('an open volume popup keeps the controls', async t => {
  const pg = await playingPage(t);
  pg.fire('btn-mute', 'touchstart');
  await pg.clock.advance(500);
  assert.equal(pg.el('vol-wrap').classList.contains('popup'), true);
  pg.mouseMove();
  await pg.clock.advance(10000);
  assert.deepEqual(pg.look(), SHOWN);
});

test('controls stay while the focus is inside them after Tab, and not once the viewer used the pointer', async t => {
  const pg = await playingPage(t);
  pg.fire('wrap', 'keydown', keydown('Tab'));
  pg.el('btn-play').focus();
  pg.fire('btn-play', 'focusin');
  await pg.clock.advance(10000);
  assert.deepEqual(pg.look(), SHOWN);
  // A click puts the Tab walk behind the viewer: the focus no longer holds the controls up.
  pg.fire('wrap', 'pointerdown', { pointerType: 'mouse' });
  pg.mouseMove();
  await pg.clock.advance(3000);
  assert.deepEqual(pg.look(), HIDDEN);
  // Tabbed, but with the focus out of the controls, they go as well.
  pg.fire('wrap', 'keydown', keydown('Tab'));
  pg.document.activeElement = null;
  pg.mouseMove();
  await pg.clock.advance(3000);
  assert.deepEqual(pg.look(), HIDDEN);
});

test('the controls stay while the video is in picture-in-picture', async t => {
  const pg = await playingPage(t);
  pg.document.pictureInPictureElement = pg.video;
  pg.mouseMove();
  await pg.clock.advance(10000);
  assert.deepEqual(pg.look(), SHOWN);
  pg.document.pictureInPictureElement = null;
  pg.mouseMove();
  await pg.clock.advance(3000);
  assert.deepEqual(pg.look(), HIDDEN);
});

test('what the page shows with a lock keeps the controls up past 3 seconds while playing', async t => {
  // Each starts the 3 seconds with a move and takes them away a second later.
  for (const [what, show] of [
    ['a blocked autoplay', pg => pg.playback.emit({ type: 'autoplay', started: false, blocked: true })],
    ['the video entering picture-in-picture', pg => pg.fire(pg.video, 'enterpictureinpicture')],
  ]) {
    const pg = await playingPage(t);
    pg.mouseMove();
    await pg.clock.advance(1000);
    show(pg);
    await pg.clock.advance(4500);
    assert.deepEqual(pg.look(), SHOWN, what);
  }
  // A long press on the mute button opens the volume popup; the controls are
  // held up for it, and once it is closed they are not on a timer from before.
  const pg = await playingPage(t);
  pg.fire('btn-mute', 'touchstart');
  await pg.clock.advance(500);
  assert.equal(pg.el('vol-wrap').classList.contains('popup'), true);
  await pg.clock.advance(2700);
  pg.fire(pg.document, 'click');
  assert.equal(pg.el('vol-wrap').classList.contains('popup'), false);
  await pg.clock.advance(1300);
  assert.deepEqual(pg.look(), SHOWN);
});

test('a click on the video with the quality menu or the volume popup open closes it and neither pauses nor seeks', async t => {
  const outcome = async open => {
    const pg = await playingPage(t);
    pg.el('wrap').clientWidth = 1000;
    await open(pg);
    pg.fire(pg.video, 'click', { clientX: 900 });
    await pg.clock.advance(5000);
    return pg;
  };
  const menu = await outcome(pg => pg.fire('qual-btn', 'click'));
  assert.equal(menu.el('qual-menu').classList.contains('open'), false);
  assert.deepEqual([presses(menu), menu.playback.seeks()], [0, []]);
  const popup = await outcome(async pg => { pg.fire('btn-mute', 'touchstart'); await pg.clock.advance(500); });
  assert.equal(popup.el('vol-wrap').classList.contains('popup'), false);
  assert.deepEqual([presses(popup), popup.playback.seeks()], [0, []]);
  // With nothing open the same click is a tap, so the checks above can fail.
  const plain = await outcome(() => {});
  assert.equal(presses(plain), 1);
});

// playback.timeline() through the real createPlayback on the fake Shaka.
test('playback.timeline says what can be played, where playback is and how far it is buffered', async t => {
  const live = await harness(t, { live: true });
  live.player.range = { start: 300, end: 420 };
  live.video.currentTime = 350;
  live.video.buffered = { length: 2, end: i => [330, 380][i] };
  await live.playback.start();
  live.video.currentTime = 350;
  assert.deepEqual({ ...live.playback.timeline() }, { live: true, start: 300, end: 420, position: 350, bufferedEnd: 380 });
  live.video.buffered = { length: 0, end: () => 0 };
  assert.equal(live.playback.timeline().bufferedEnd, null);
  const vod = await harness(t);
  vod.player.range = { start: 10, end: 100 };
  vod.video.duration = 90; vod.video.currentTime = 12;
  await vod.playback.start();
  vod.video.currentTime = 12;
  assert.deepEqual({ ...vod.playback.timeline() }, { live: false, start: 0, end: 90, position: 12, bufferedEnd: null });
  vod.video.duration = Infinity;
  assert.equal(vod.playback.timeline().end, 0);
  vod.video.duration = NaN;
  assert.equal(vod.playback.timeline().end, 0);
});

test('a seek to the edge keeps liveSync pulling back, and a seek further behind than the threshold lets it go', async t => {
  const h = await harness(t, { live: true });
  h.player.range = { start: 300, end: 420 };
  await h.playback.start();
  const rate = () => h.player.configs.at(-1).streaming.liveSync.maxPlaybackRate;
  h.playback.seek(412);
  assert.equal(rate(), 1.1);
  h.playback.seek(380);
  assert.equal(rate(), 1.0);
});

test('playback.timeline is null when it cannot say: the seek range throws, or playback is disposed', async t => {
  const h = await harness(t, { live: true });
  await h.playback.start();
  assert.notEqual(h.playback.timeline(), null);
  const range = h.player.seekRange;
  h.player.seekRange = () => { throw new Error('no range'); };
  assert.equal(h.playback.timeline(), null);
  h.player.seekRange = range;
  await h.playback.dispose();
  assert.equal(h.playback.timeline(), null);
});

// The icon shown over the centre of the video: 'play', 'pause' or null.
const CENTRE_PATHS = { play: 'M8 5v14l11-7z', pause: 'M6 19h4V5H6v14zm8-14v14h4V5h-4z' };
function centreIcon(pg) {
  const toast = pg.el('seek-toast');
  if (!toast.classList.contains('show') || !toast.classList.contains('icon')) return null;
  return Object.keys(CENTRE_PATHS).find(k => toast.innerHTML.includes(CENTRE_PATHS[k]));
}

// A live channel whose seek range is 300 to 400 seconds, the video `at` seconds into it.
async function livePage(t, at, more) {
  const pg = await pageHarness(t, more);
  pg.shakaPlayer.range = { start: 300, end: 400 };
  pg.playback.emit({ type: 'state', state: { ...LOADING, ready: true, live: true } });
  pg.video.currentTime = 300 + at;
  pg.playback.emit({ type: 'progress' });
  return pg;
}

test('the Live button asks playback to go live, shows the controls when that did something, and leaves the page alone when it did not', async t => {
  const press = async (did, more = {}) => {
    const pg = await livePage(t, 60);
    Object.assign(pg.video, more);
    pg.el('overlay').classList.add('hidden');
    pg.playback.did.goLive = did;
    pg.fire('btn-live', 'click');
    await settle();
    assert.deepEqual(pg.playback.calls, [['start'], ['goLive']], did);
    return pg;
  };
  const seen = pg => [!pg.el('overlay').classList.contains('hidden'), centreIcon(pg)];
  const moved = await press('moved', { paused: false });
  assert.equal(moved.el('btn-live').style.display, '');
  assert.deepEqual(seen(moved), [true, null]);
  assert.deepEqual(seen(await press('played')), [true, 'play']);
  assert.deepEqual(seen(await press('none')), [false, null]);
  // On VOD the button is not displayed.
  const vod = await pageHarness(t);
  assert.equal(vod.el('btn-live').style.display, 'none');
  moved.playback.emit({ type: 'state', state: { ...LOADING, ready: true, live: false } });
  assert.equal(moved.el('btn-live').style.display, 'none');
  // It keeps the look it last had; what a press then does is playback's to say.
  assert.equal(moved.el('btn-live').classList.contains('behind'), true);
});

test("a live channel's progress tooltip says LIVE near the edge and how far behind beyond it", async t => {
  const { LIVE_BEHIND_THRESHOLD } = await timelineModule;
  assert.equal(LIVE_BEHIND_THRESHOLD, 10);
  const pg = await livePage(t, 50), bar = pg.el('prog-wrap'), tip = pg.el('prog-tip');
  bar.rect = { left: 0, width: 1000 };
  const hover = clientX => {
    pg.fire(bar, 'pointermove', { pointerId: 1, pointerType: 'mouse', clientX });
    return [tip.textContent, tip.classList.contains('show')];
  };
  pg.fire(bar, 'pointerenter', { pointerType: 'mouse', clientX: 905 });
  // 9.5 seconds behind the edge is inside the threshold, 10.5 is beyond it.
  assert.deepEqual([tip.textContent, tip.classList.contains('show')], ['LIVE', true]);
  assert.deepEqual(hover(895), ['-0:11', true]);
  assert.deepEqual(hover(1000), ['LIVE', true]);
  assert.deepEqual(hover(0), ['-1:40', true]);
  // A seek range that cannot be read shows no tooltip.
  pg.fire(bar, 'pointerleave', { pointerType: 'mouse' });
  assert.equal(tip.classList.contains('show'), false);
  pg.shakaPlayer.seekRange = () => { throw new Error('no range'); };
  pg.fire(bar, 'pointerenter', { pointerType: 'mouse', clientX: 500 });
  assert.equal(tip.classList.contains('show'), false);
});

test("a live channel's bar is drawn from its seek range, which need not start at 0", async t => {
  const pg = await livePage(t, 25), video = pg.video;
  const drawn = () => [pg.el('prog-fill').style.width, pg.el('prog-thumb').style.left, pg.el('prog-buf').style.width,
    pg.el('time-disp').textContent, pg.el('prog-wrap').getAttribute('aria-valuenow'), pg.el('prog-wrap').getAttribute('aria-valuetext'),
    pg.el('btn-live').classList.contains('behind')];
  const progress = () => pg.playback.emit({ type: 'progress' });
  video.buffered = { length: 1, end: () => 380 };
  progress();
  assert.deepEqual(drawn(), ['25%', '25%', '80%', '-1:15', '25', '-1:15', true]);
  // Nothing buffered, a buffer beyond the end, and a position outside the range.
  video.buffered = { length: 0, end: () => 0 };
  progress();
  assert.equal(pg.el('prog-buf').style.width, '0%');
  video.buffered = { length: 1, end: () => 900 };
  video.currentTime = 500;
  progress();
  assert.deepEqual([pg.el('prog-buf').style.width, pg.el('prog-fill').style.width], ['100%', '100%']);
  video.currentTime = 200;
  progress();
  assert.equal(pg.el('prog-fill').style.width, '0%');
  // At the edge the time text is empty and the indicator says LIVE.
  video.currentTime = 395;
  progress();
  assert.deepEqual(drawn().slice(3), ['', '95', 'LIVE', false]);
  // A seek range that cannot be read leaves what is drawn.
  const before = drawn();
  pg.shakaPlayer.seekRange = () => { throw new Error('no range'); };
  video.currentTime = 310;
  progress();
  assert.deepEqual(drawn(), before);
});

test('the time text of a VOD is the position over the length', async t => {
  const pg = await pageHarness(t);
  pg.video.duration = 125; pg.video.currentTime = 65;
  pg.playback.emit({ type: 'progress' });
  assert.equal(pg.el('time-disp').textContent, '1:05 / 2:05');
  assert.equal(pg.el('prog-wrap').getAttribute('aria-valuetext'), '1:05 / 2:05');
  // A length that is not known reads 0:00.
  pg.video.duration = Infinity;
  pg.playback.emit({ type: 'progress' });
  assert.equal(pg.el('time-disp').textContent, '1:05 / 0:00');
});

test('the progress bar reports the position as a percentage', async t => {
  const pg = await pageHarness(t), bar = pg.el('prog-wrap');
  pg.video.duration = 100;
  for (const at of [0, 50, 100, 25]) {
    pg.video.currentTime = at;
    pg.playback.emit({ type: 'progress' });
    assert.equal(bar.getAttribute('aria-valuenow'), String(at), `${at}`);
  }
});

test('releasing a drag away from the progress bar hides its tooltip; releasing over it leaves it', async t => {
  const release = async over => {
    const pg = await pageHarness(t), bar = pg.el('prog-wrap'), tip = pg.el('prog-tip');
    bar.rect = { left: 0, width: 1000 };
    const pointer = more => ({ pointerId: 1, pointerType: 'mouse', ...more });
    pg.fire(bar, 'pointerenter', pointer({ clientX: 100 }));
    pg.fire(bar, 'pointerdown', pointer({ button: 0, clientX: 100 }));
    if (!over) pg.fire(bar, 'pointerleave', pointer({ clientX: 100 }));
    assert.equal(tip.classList.contains('show'), true, 'the tooltip follows the drag');
    pg.fire(bar, 'pointerup', pointer({ clientX: 300 }));
    return tip.classList.contains('show');
  };
  assert.equal(await release(false), false);
  assert.equal(await release(true), true);
});

const VOLUME_KEY = 'sluice.player.volume';
const savedVolume = pg => JSON.parse(pg.storage.getItem(VOLUME_KEY));

test('the volume the viewer sets is saved with its mute: slider, mute button, keyboard step', async t => {
  const pg = await pageHarness(t), slider = pg.el('vol-slider');
  assert.equal(pg.storage.getItem(VOLUME_KEY), null);
  slider.value = '0.4';
  pg.fire(slider, 'input');
  assert.deepEqual([pg.video.volume, pg.video.muted, savedVolume(pg)], [0.4, false, { volume: 0.4, muted: false }]);
  slider.value = '0';
  pg.fire(slider, 'input');
  assert.deepEqual([pg.video.muted, savedVolume(pg)], [true, { volume: 0, muted: true }]);
  slider.value = '0.5';
  pg.fire(slider, 'input');
  pg.fire('btn-mute', 'click');
  assert.deepEqual([pg.video.muted, savedVolume(pg)], [true, { volume: 0.5, muted: true }]);
  pg.fire('btn-mute', 'click');
  assert.deepEqual(savedVolume(pg), { volume: 0.5, muted: false });
  pg.fire('wrap', 'keydown', keydown('ArrowDown'));
  assert.deepEqual([pg.video.volume, savedVolume(pg)], [0.45, { volume: 0.45, muted: false }]);
  pg.fire('wrap', 'keydown', keydown('m'));
  assert.deepEqual(savedVolume(pg), { volume: 0.45, muted: true });
});

test('a later visit starts with the saved volume and mute, clamped to 0 to 1', async t => {
  const visit = async saved => (await pageHarness(t, { storage: mapStorage({ [VOLUME_KEY]: saved }) })).video;
  const video = await visit(JSON.stringify({ volume: 0.3, muted: true }));
  assert.deepEqual([video.volume, video.muted], [0.3, true]);
  const loud = await visit(JSON.stringify({ volume: 7, muted: false }));
  assert.deepEqual([loud.volume, loud.muted], [1, false]);
  const low = await visit(JSON.stringify({ volume: -2, muted: false }));
  assert.deepEqual([low.volume, low.muted], [0, false]);
});

test('a saved volume that is not JSON, or a storage that throws, leaves the defaults and the page still starts', async t => {
  const broken = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); }, removeItem() { throw new Error('blocked'); } };
  for (const storage of [mapStorage({ [VOLUME_KEY]: 'not json' }), mapStorage({ [VOLUME_KEY]: 'null' }), broken]) {
    const pg = await pageHarness(t, { storage });
    assert.deepEqual([pg.video.volume, pg.video.muted], [1, false]);
    assert.deepEqual(pg.playback.calls, [['start']]);
    // Saving into it does not break the controls either.
    pg.el('vol-slider').value = '0.2';
    pg.fire('vol-slider', 'input');
    assert.equal(pg.video.volume, 0.2);
  }
});

test('a mute the viewer did not ask for is not saved', async t => {
  const pg = await pageHarness(t, { storage: mapStorage({ [VOLUME_KEY]: JSON.stringify({ volume: 0.8, muted: false }) }) });
  pg.video.muted = true;
  pg.playback.emit({ type: 'autoplay', started: true, muted: true });
  assert.deepEqual(savedVolume(pg), { volume: 0.8, muted: false });
  const fresh = await pageHarness(t);
  fresh.video.muted = true;
  assert.equal(fresh.storage.getItem(VOLUME_KEY), null);
});

test("PlayReady is offered at the channel's license URL, with Widevine when both are on", async t => {
  const servers = async drm => JSON.stringify((await (await pageHarness(t, { health: { running: true, manifest_url: '/m.mpd', drm } })).playback.options.source()).drmServers);
  assert.equal(await servers({ playready: true, widevine: false }), JSON.stringify({ 'com.microsoft.playready': '/v1/channels/c1/license/playready' }));
  assert.equal(await servers({ playready: true, widevine: true }), JSON.stringify({
    'com.widevine.alpha': '/v1/channels/c1/license/widevine', 'com.microsoft.playready': '/v1/channels/c1/license/playready' }));
});

test("the source's DRM servers reach the player's configuration before it loads", async t => {
  const drmServers = { 'com.widevine.alpha': '/lic/widevine', 'com.microsoft.playready': '/lic/playready' };
  const h = await harness(t, { source: async () => ({ manifestURL: '/channel/master.m3u8', drmServers }) });
  let configuredAtLoad = null;
  h.player.loadHandler = async () => { configuredAtLoad = h.player.configs.findLast(c => c.drm); };
  await h.playback.start();
  assert.equal(h.player.loads.length, 1);
  assert.deepEqual(configuredAtLoad?.drm.servers, drmServers);
});

// A live channel can start clear and become protected: health then reports
// the system it serves, and a recovery reload must configure its server.
test('a recovery reload reads the source again and configures its DRM servers before loading', async t => {
  const answers = [
    { manifestURL: '/channel/manifest.mpd', drmServers: {} },
    { manifestURL: '/channel/manifest.mpd', drmServers: { 'com.widevine.alpha': '/lic/widevine' } },
  ];
  let reads = 0;
  const h = await harness(t, { live: true, source: async () => answers[Math.min(reads++, answers.length - 1)] });
  const atLoad = [];
  h.player.loadHandler = async () => { atLoad.push(h.player.configs.findLast(c => c.drm)?.drm.servers); };
  await h.playback.start();
  h.player.emit('error', { severity: 2 });
  await h.clock.advance(1000);
  assert.equal(reads, 2);
  assert.equal(h.player.loads.length, 2);
  assert.deepEqual(atLoad, [{}, { 'com.widevine.alpha': '/lic/widevine' }]);
});

test('the page asks for health again for each source it hands playback, and keeps the last answer if that fails', async t => {
  const pg = await pageHarness(t, { health: { running: true, manifest_url: '/m.mpd', drm: { playready: false, widevine: false } } });
  const first = await pg.playback.options.source();
  assert.equal(JSON.stringify(first.drmServers), '{}');
  pg.answerHealth({ running: true, manifest_url: '/m.mpd', drm: { playready: true, widevine: false } });
  const second = await pg.playback.options.source();
  assert.equal(JSON.stringify(second.drmServers), JSON.stringify({ 'com.microsoft.playready': '/v1/channels/c1/license/playready' }));
  pg.answerHealth(null);
  const third = await pg.playback.options.source();
  assert.equal(JSON.stringify(third.drmServers), JSON.stringify(second.drmServers));
  assert.deepEqual(pg.fetched, ['/v1/channels/c1/health', '/v1/channels/c1/health', '/v1/channels/c1/health']);
});

// An outage: from a critical error on, the channel answers health with
// running:false and no manifest, and every load fails, for ms (Infinity:
// it never comes back). What is returned is when, after the error, each
// load was tried, and when the page gave up (null: it did not).
async function outage(t, ms, { watchFor = 400000 } = {}) {
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  // The real playback keeps time with the global clock: mocked here.
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  const pg = await pageHarness(t, { real: true });
  const now = () => Date.now();
  const p = pg.shakaPlayer, t0 = now(), up = () => now() - t0 >= ms;
  const loads = [];
  p.loadHandler = async () => { loads.push(now() - t0); if (!up()) throw new Error('offline'); };
  if (pg.answerHealth) pg.answerHealth({ title: 'Channel One', get running() { return up(); },
    get manifest_url() { return up() ? '/v1/channels/c1/manifest.m3u8' : undefined; },
    get drm() { return up() ? { playready: false, widevine: false } : undefined; } });
  p.emit('error', { severity: 2 });
  let gaveUpAt = null;
  for (let at = 0; at < watchFor && gaveUpAt === null; at += 250) {
    if (up() && !pg.video.paused) pg.video.currentTime += 0.25;
    t.mock.timers.tick(250); await pg.clock.advance(250); await pg.settle();
    if (pg.el('error-box').classList.contains('show')) gaveUpAt = now() - t0;
  }
  return { loads, gaveUpAt, playing: !pg.video.paused && gaveUpAt === null };
}

// What recovery does through an outage is what it did before the page asked
// for health again on each reload (a9c42bf, which reused its first answer):
// a running:false answer must not end an attempt before its loads are tried.
// The times are those that commit's page and playback give for the same
// outage, in milliseconds after the error.
const BASE_LOADS = [1000, 2000, 4000, 8000, 16000, 18000, 19000, 21000, 25000, 33000, 37000, 38000, 40000, 44000,
  52000, 60000, 61000, 63000, 67000, 75000, 91000, 92000, 94000, 98000, 106000, 136000, 137000, 139000, 143000, 151000];
const baseLoadsUntil = ms => [...BASE_LOADS.filter(at => at < ms), BASE_LOADS.find(at => at >= ms)];

test('through a 5 s outage recovery loads the manifest at the times it did before', async t => {
  assert.deepEqual(await outage(t, 5000), { loads: baseLoadsUntil(5000), gaveUpAt: null, playing: true });
});

test('a 90 s outage, longer than six quick recovery attempts, still recovers', async t => {
  assert.deepEqual(await outage(t, 90000), { loads: baseLoadsUntil(90000), gaveUpAt: null, playing: true });
});

test('a channel that never comes back is given up on when it was before', async t => {
  assert.deepEqual(await outage(t, Infinity), { loads: BASE_LOADS, gaveUpAt: 151000, playing: false });
});

test('the fullscreen button leaves picture-in-picture and asks for fullscreen in one click; in fullscreen it leaves', async t => {
  const pg = await pageHarness(t, { pip: true }), wrap = pg.el('wrap'), doc = pg.document, done = [];
  wrap.requestFullscreen = async () => { done.push('enter fullscreen'); };
  doc.exitPictureInPicture = async () => { done.push('leave picture-in-picture'); };
  doc.exitFullscreen = async () => { done.push('leave fullscreen'); };
  const click = () => { done.length = 0; pg.fire('btn-fs', 'click'); return [...done]; };
  doc.pictureInPictureElement = pg.video;
  assert.deepEqual(click(), ['leave picture-in-picture', 'enter fullscreen']);
  doc.pictureInPictureElement = null;
  assert.deepEqual(click(), ['enter fullscreen']);
  doc.fullscreenElement = wrap;
  assert.deepEqual(click(), ['leave fullscreen']);
});

test('the Media Session seeks ten seconds either way for VOD and has no seek handlers for a live channel', async t => {
  const pg = await pageHarness(t), handlers = pg.navigator.mediaSession.handlers;
  pg.video.currentTime = 50;
  pg.playback.emit({ type: 'state', state: { ...LOADING, ready: true } });
  handlers.seekbackward();
  pg.video.currentTime = 50;
  handlers.seekforward();
  assert.deepEqual(pg.playback.seeks(), [40, 60]);
  pg.playback.emit({ type: 'state', state: { ...LOADING, ready: true, live: true } });
  assert.deepEqual([handlers.seekbackward, handlers.seekforward], [null, null]);
  pg.playback.emit({ type: 'state', state: { ...LOADING, ready: true, live: false } });
  assert.deepEqual([typeof handlers.seekbackward, typeof handlers.seekforward], ['function', 'function']);
});

const qualityView = (heights, { playing = null, ...more } = {}) => ({ badge: '', pinned: playing !== null, buttonLabel: '畫質', ...more, items: [
  { label: '自動', height: null, checked: playing === null }, ...heights.map(height => ({ label: `${height}p`, height, checked: height === playing }))] });

test('the quality button says what is playing: the badge, the pinned look and its name', async t => {
  const pg = await pageHarness(t), button = pg.el('qual-btn');
  const shown = () => [pg.el('qual-badge').textContent, button.classList.contains('pinned'), button.getAttribute('aria-label')];
  pg.playback.emit({ type: 'quality', view: qualityView([1080, 720], { playing: 720, badge: '720', buttonLabel: '畫質選單，已鎖定 720p' }) });
  assert.deepEqual(shown(), ['720', true, '畫質選單，已鎖定 720p']);
  pg.playback.emit({ type: 'quality', view: qualityView([1080, 720], { badge: '1080', buttonLabel: '畫質選單，自動，目前 1080p' }) });
  assert.deepEqual(shown(), ['1080', false, '畫質選單，自動，目前 1080p']);
});

test('each quality row asks playback for its own height, and 自動 for none', async t => {
  const pg = await pageHarness(t);
  pg.playback.emit({ type: 'quality', view: qualityView([1080, 720, 480]) });
  for (const row of pg.el('qual-menu').children) pg.fire(row, 'click');
  assert.deepEqual(pg.playback.calls.filter(c => c[0] === 'chooseQuality').map(c => c[1]), [null, 1080, 720, 480]);
});

test('an open quality menu keeps the focus in it: on the same row while the heights stay, on the checked one when they change', async t => {
  const pg = await pageHarness(t), menu = pg.el('qual-menu');
  pg.playback.emit({ type: 'quality', view: qualityView([1080, 720]) });
  pg.fire(pg.el('qual-btn'), 'keydown', keydown('ArrowDown')); pg.runFrames();
  pg.fire(pg.document.activeElement, 'keydown', keydown('ArrowDown'));
  const row = pg.document.activeElement;
  assert.equal(row, menu.children[1]);
  // ABR moved: the same heights, other words.
  pg.playback.emit({ type: 'quality', view: qualityView([1080, 720], { badge: '720' }) });
  assert.deepEqual([pg.document.activeElement === row, menu.children[1] === row], [true, true]);
  // Another Period, other heights.
  pg.playback.emit({ type: 'quality', view: qualityView([1080, 720, 480], { playing: 720 }) });
  assert.equal(menu.classList.contains('open'), true);
  assert.equal(pg.document.activeElement, menu.children[2]);
  // Without the focus in the menu, the focus is not touched.
  pg.el('btn-fs').focus();
  pg.playback.emit({ type: 'quality', view: qualityView([1080]) });
  assert.equal(pg.document.activeElement, pg.el('btn-fs'));
});

test('the quality menu moves its focus with the arrow keys and wraps, and Escape and Tab close it', async t => {
  const pg = await pageHarness(t), menu = pg.el('qual-menu'), button = pg.el('qual-btn');
  const items = () => menu.children;
  pg.playback.emit({ type: 'quality', view: { badge: '1080', pinned: true, buttonLabel: '畫質', items: [
    { label: '自動', height: null, checked: false }, { label: '1080p', height: 1080, checked: true }, { label: '720p', height: 720, checked: false }] } });
  const at = () => items().indexOf(pg.document.activeElement);
  const key = (name, target = pg.document.activeElement) => pg.fire(target, 'keydown', keydown(name));
  // Opened from the keyboard, the focus lands on the checked item once a frame has run.
  const opened = pg.fire(button, 'keydown', keydown('ArrowDown'));
  assert.equal(opened.defaultPrevented, true);
  assert.equal(menu.classList.contains('open'), true);
  assert.equal(at(), -1);
  pg.runFrames();
  assert.equal(at(), 1);
  assert.equal(key('ArrowDown').defaultPrevented, true);
  assert.equal(at(), 2);
  key('ArrowDown'); assert.equal(at(), 0, 'down from the last wraps to the first');
  key('ArrowUp'); assert.equal(at(), 2, 'up from the first wraps to the last');
  key('ArrowUp'); assert.equal(at(), 1);
  key('Home'); assert.equal(at(), 0);
  key('End'); assert.equal(at(), 2);
  key('Escape');
  assert.deepEqual([menu.classList.contains('open'), pg.document.activeElement], [false, button]);
  // Tab closes the menu and leaves the focus where Tab will take it from.
  pg.fire(button, 'keydown', keydown('Enter'));
  pg.runFrames();
  const item = pg.document.activeElement;
  assert.equal(at(), 1);
  const tab = key('Tab');
  assert.deepEqual([menu.classList.contains('open'), tab.defaultPrevented, pg.document.activeElement], [false, false, item]);
});

// ── Subtitles: the Track preference and the tracks menu ─────────────────────
// tracks.mjs is pure: tracks in, names, preference and menu out.
const tracksModule = import('./static/player/tracks.mjs');
const textTrack = (id, language, more = {}) => ({
  id, language, label: null, kind: 'subtitle', roles: ['subtitle'], forced: false, active: false,
  primary: false, mimeType: 'text/vtt', codecs: null, ...more,
});
const namesOf = async (...tracks) => (await tracksModule).trackNames(tracks);
const nameOf = async track => (await namesOf(track))[0];

test('a track is named by its language in Traditional Chinese, with what the origin adds in full-width parentheses', async () => {
  // The language alone: a plain subtitle or main role, and an empty label, add nothing.
  assert.equal(await nameOf(textTrack(1, 'en')), '英文');
  assert.equal(await nameOf(textTrack(1, 'ja', { roles: ['main'], kind: '' })), '日文');
  assert.equal(await nameOf(textTrack(1, 'ja', { roles: [], kind: null, label: '' })), '日文');
  assert.equal(await nameOf(textTrack(1, 'en-US')), '英文（美國）');
  // Odd casing is the playlist's, not the viewer's.
  for (const code of ['zh-HANT', 'zh-hant', 'zh-Hant']) assert.equal(await nameOf(textTrack(1, code)), '繁體中文', code);
  // A label that only restates the language adds nothing: its English name, its
  // Traditional Chinese name, its own name, or the code, in any case.
  for (const [language, label] of [['en', 'English'], ['en', ' english '], ['en', '英文'], ['ja', 'Japanese'], ['ja', '日本語'],
    ['zh-HANT', 'Traditional Chinese'], ['zh-HANT', '繁體中文'], ['en', 'EN'], ['en-US', 'en-us'], ['en-US', 'English'], ['ja', 'ja']]) {
    assert.equal(await nameOf(textTrack(1, language, { label })), (await nameOf(textTrack(1, language))), `${language} / ${label}`);
  }
  // One that says more is shown.
  assert.equal(await nameOf(textTrack(1, 'en', { label: 'English (Commentary)' })), '英文（English (Commentary)）');
  assert.equal(await nameOf(textTrack(1, 'en', { label: 'Director\'s cut' })), '英文（Director\'s cut）');
  // Roles and kinds, in the viewer's words; a role the table lacks is shown as it came.
  for (const [role, said] of [['caption', '隱藏式字幕'], ['commentary', '解說'], ['description', '口述影像'], ['dub', '配音'], ['alternate', 'alternate']]) {
    assert.equal(await nameOf(textTrack(1, 'en', { roles: [role] })), `英文（${said}）`, role);
  }
  assert.equal(await nameOf(textTrack(1, 'en', { roles: [], kind: 'caption' })), '英文（隱藏式字幕）', 'the kind says it when no role does');
  assert.equal(await nameOf(textTrack(1, 'en', { roles: ['subtitle', 'caption'], kind: 'caption' })), '英文（隱藏式字幕）', 'said once');
  // Several additions share one pair of parentheses; the label comes first.
  assert.equal(await nameOf(textTrack(1, 'en', { label: 'Kids', roles: ['subtitle', 'caption', 'commentary'] })), '英文（Kids、隱藏式字幕、解說）');
  // Forced comes last, from the flag or from the role or kind.
  assert.equal(await nameOf(textTrack(1, 'en', { forced: true })), '英文（強制）');
  assert.equal(await nameOf(textTrack(1, 'en', { roles: ['forced-subtitle'] })), '英文（強制）');
  assert.equal(await nameOf(textTrack(1, 'en', { roles: [], kind: 'forced' })), '英文（強制）');
  assert.equal(await nameOf(textTrack(1, 'en', { forced: true, label: 'Kids', roles: ['caption', 'forced-subtitle'] })), '英文（Kids、隱藏式字幕、強制）');
  // No usable language.
  for (const language of [undefined, null, '', 'und', 'UND']) {
    assert.equal(await nameOf(textTrack(1, language)), '未知語言', String(language));
  }
  assert.equal(await nameOf(textTrack(1, 'und', { roles: ['commentary'] })), '未知語言（解說）');
  // Without a name for the code, the code itself.
  assert.equal(await nameOf(textTrack(1, 'xx')), 'xx');
});

test('the underscore and plural spellings of a role or kind are named like the ones with a hyphen or in the singular', async () => {
  assert.equal(await nameOf(textTrack(1, 'en', { roles: ['forced_subtitle'] })), '英文（強制）');
  assert.equal(await nameOf(textTrack(1, 'en', { roles: [], kind: 'forced_subtitle' })), '英文（強制）');
  assert.equal(await nameOf(textTrack(1, 'en', { roles: ['forced-subtitle', 'forced_subtitle'] })), '英文（強制）', 'said once');
  assert.equal(await nameOf(textTrack(1, 'en', { roles: [], kind: 'captions' })), '英文（隱藏式字幕）');
  assert.equal(await nameOf(textTrack(1, 'en', { roles: ['captions'] })), '英文（隱藏式字幕）');
  assert.equal(await nameOf(textTrack(1, 'en', { roles: [], kind: 'subtitles' })), '英文');
  assert.equal(await nameOf(textTrack(1, 'en', { roles: ['subtitles'], kind: 'subtitles' })), '英文');
  const { wantOf, matchText } = await tracksModule;
  assert.deepEqual(wantOf(textTrack(1, 'en', { roles: ['forced_subtitle'] })), { language: 'en', role: 'forced' });
  const forced = textTrack(1, 'en', { roles: ['forced_subtitle'] }), plain = textTrack(2, 'en');
  assert.equal(matchText([forced, plain], { language: 'en', role: 'caption' }).id, 2, 'a forced track is not the first choice');
});

test('tracks whose names come out the same are numbered in order, and the others are not', async () => {
  assert.deepEqual(await namesOf(textTrack(1, 'ja'), textTrack(2, 'en'), textTrack(3, 'ja')), ['日文 1', '英文', '日文 2']);
  assert.deepEqual(await namesOf(textTrack(1, 'ja'), textTrack(2, 'ja', { roles: ['commentary'] })), ['日文', '日文（解說）']);
  assert.deepEqual(await namesOf(textTrack(1, 'ja', { roles: ['commentary'] }), textTrack(2, 'ja', { roles: ['commentary'] }), textTrack(3, 'ja', { roles: ['commentary'] })),
    ['日文（解說） 1', '日文（解說） 2', '日文（解說） 3']);
  assert.deepEqual(await namesOf(textTrack(1, null), textTrack(2, 'und')), ['未知語言 1', '未知語言 2']);
  assert.deepEqual(await namesOf(), []);
});

test('a subtitle label that already mentions its role or its forced flag is not followed by the word for it', async () => {
  assert.equal(await nameOf(textTrack(1, 'en', { label: 'English (forced)', forced: true })), '英文（English (forced)）');
  assert.equal(await nameOf(textTrack(1, 'en', { label: 'English CC', roles: [], kind: 'caption' })), '英文（English CC）');
  assert.equal(await nameOf(textTrack(1, 'en', { label: 'English captions', roles: ['captions'] })), '英文（English captions）');
  assert.equal(await nameOf(textTrack(1, 'en', { label: 'Kids 強制', roles: ['caption'], forced: true })), '英文（Kids 強制、隱藏式字幕）');
  // A label that says something else is followed by the word, and "access" is no "cc".
  assert.equal(await nameOf(textTrack(1, 'en', { label: 'Easy access', roles: [], kind: 'caption' })), '英文（Easy access、隱藏式字幕）');
  assert.equal(await nameOf(textTrack(1, 'en', { label: 'Kids', forced: true })), '英文（Kids、強制）');
});

test('without Intl.DisplayNames, or when it only hands the code back, the code is shown', async t => {
  const real = Intl.DisplayNames;
  t.after(() => { Intl.DisplayNames = real; });
  Intl.DisplayNames = undefined;
  assert.equal(await nameOf(textTrack(1, 'en')), 'en');
  assert.equal(await nameOf(textTrack(1, 'zh-HANT', { label: 'Traditional Chinese' })), 'zh-HANT（Traditional Chinese）');
  Intl.DisplayNames = class { of(code) { return code; } };
  assert.equal(await nameOf(textTrack(1, 'ja')), 'ja');
  Intl.DisplayNames = class { of() { throw new RangeError('invalid_argument'); } };
  assert.equal(await nameOf(textTrack(1, 'ja')), 'ja');
});

test('the Track preference reads and writes one JSON value, and anything it cannot read is no preference', async () => {
  const { parsePreference, serialisePreference } = await tracksModule;
  const en = { language: 'en', role: 'subtitle' };
  assert.deepEqual(parsePreference('{"text":{"language":"en","role":"subtitle"}}'), { text: en });
  assert.deepEqual(parsePreference('{"text":"off","textOn":{"language":"ja","role":"subtitle"}}'),
    { text: 'off', textOn: { language: 'ja', role: 'subtitle' } });
  // The audio half belongs to a later piece; it is read and handed back untouched.
  assert.deepEqual(parsePreference('{"text":"off","audio":{"language":"ja","role":"alternate"}}'),
    { text: 'off', audio: { language: 'ja', role: 'alternate' } });
  assert.deepEqual(parsePreference('{"audio":{"language":"ja","role":""}}'), { audio: { language: 'ja', role: '' } });
  // A missing role is an empty one; unknown keys are ignored.
  assert.deepEqual(parsePreference('{"text":{"language":"en"},"other":1}'), { text: { language: 'en', role: '' } });
  // No preference, or one that cannot be read: nothing, and never an exception.
  for (const raw of [null, undefined, '', 'not json', '{', 'null', '[]', '"off"', '7', 'true', '{}',
    '{"text":7}', '{"text":"on"}', '{"text":null}', '{"text":[]}', '{"text":{}}', '{"text":{"language":""}}',
    '{"text":{"language":7,"role":"x"}}', '{"text":{"language":"en","role":7}}', '{"audio":"off"}', '{"audio":{"language":""}}']) {
    assert.deepEqual(parsePreference(raw), {}, String(raw));
  }
  // A bad half does not spoil the good one.
  assert.deepEqual(parsePreference('{"text":7,"audio":{"language":"ja","role":"alternate"}}'), { audio: { language: 'ja', role: 'alternate' } });
  // Writing gives back what reading takes, and leaves out what is not set.
  for (const pref of [{ text: en }, { text: 'off' }, { text: 'off', textOn: en }, { text: en, textOn: en, audio: { language: 'ja', role: '' } }, {}]) {
    assert.deepEqual(parsePreference(serialisePreference(pref)), pref);
  }
  assert.equal(serialisePreference({ text: 'off' }), '{"text":"off"}');
  assert.equal(serialisePreference({ text: undefined, textOn: en }), '{"textOn":{"language":"en","role":"subtitle"}}');
});

test('a Track preference means the track with its language and role, else its language, else its base language', async () => {
  const { matchText, wantOf } = await tracksModule;
  const find = (tracks, want) => matchText(tracks, want)?.id ?? null;
  const want = (language, role = 'subtitle') => ({ language, role });
  const en = textTrack(1, 'en'), ja = textTrack(2, 'ja'), enCommentary = textTrack(3, 'en', { roles: ['commentary'] });
  // Language and role come first, whatever the order.
  assert.equal(find([en, enCommentary], want('en', 'commentary')), 3);
  assert.equal(find([enCommentary, en], want('en', 'subtitle')), 1);
  // Else the language alone: the first, and a plain one before a forced one.
  assert.equal(find([ja, en, enCommentary], want('en', 'caption')), 1);
  const forced = textTrack(4, 'en', { forced: true });
  assert.equal(find([forced, enCommentary], want('en', 'caption')), 3, 'not the forced one while another will do');
  assert.equal(find([forced], want('en', 'caption')), 4, 'the forced one when it is all there is');
  assert.equal(find([forced, en], want('en', 'forced')), 4);
  // Case does not matter, and neither does how the playlist wrote the script.
  assert.equal(find([textTrack(5, 'zh-HANT')], want('zh-Hant')), 5);
  assert.equal(find([textTrack(5, 'zh-Hant')], want('ZH-hant')), 5);
  // An exact language beats a base one, in either direction.
  const enUS = textTrack(6, 'en-US');
  assert.equal(find([enUS, en], want('en')), 1);
  assert.equal(find([en, enUS], want('en-US')), 6);
  // A base language is used when there is no exact one: en-US finds a stored en and the reverse.
  assert.equal(find([ja, enUS], want('en')), 6);
  assert.equal(find([ja, en], want('en-GB')), 1);
  assert.equal(find([textTrack(7, 'en-GB'), textTrack(8, 'en-US', { roles: ['commentary'] })], want('en-AU', 'commentary')), 8, 'role still counts among the base matches');
  // Another language, or none: nothing.
  assert.equal(find([ja, en], want('fr')), null);
  assert.equal(find([ja, en], want('zh-Hant')), null);
  assert.equal(find([], want('en')), null);
  assert.equal(find([textTrack(9, null)], want('en')), null);
  assert.equal(find([textTrack(9, null)], want('und')), 9, 'a track with no language is und');
  // What a track is remembered as.
  assert.deepEqual(wantOf(textTrack(1, 'zh-HANT')), { language: 'zh-HANT', role: 'subtitle' });
  assert.deepEqual(wantOf(textTrack(1, 'en', { roles: ['commentary', 'subtitle'] })), { language: 'en', role: 'commentary' });
  assert.deepEqual(wantOf(textTrack(1, 'en', { roles: [], kind: 'caption' })), { language: 'en', role: 'caption' });
  assert.deepEqual(wantOf(textTrack(1, 'en', { roles: [], kind: null })), { language: 'en', role: '' });
  assert.deepEqual(wantOf(textTrack(1, 'en', { forced: true })), { language: 'en', role: 'forced' });
  assert.deepEqual(wantOf(textTrack(1, null)), { language: 'und', role: 'subtitle' });
});

test('the exact-language step of a Track preference ignores case, so the exact track beats a base-language one', async () => {
  const { matchText } = await tracksModule;
  const find = (tracks, language) => matchText(tracks, { language, role: 'subtitle' })?.id ?? null;
  // zh-Hans comes first: only an exact match that ignores case reaches zh-HANT.
  assert.equal(find([textTrack(1, 'zh-Hans'), textTrack(2, 'zh-HANT')], 'zh-Hant'), 2);
  assert.equal(find([textTrack(1, 'en-GB'), textTrack(2, 'en-US')], 'en-us'), 2);
  assert.equal(find([textTrack(1, 'en-GB'), textTrack(2, 'en-US')], 'EN-gb'), 1);
});

test('the tracks menu has a 字幕 section with 關閉 first and the current track checked, and no section with nothing to choose', async () => {
  const { menuModel } = await tracksModule;
  assert.deepEqual(menuModel({ text: [] }), { sections: [] });
  assert.deepEqual(menuModel({}), { sections: [] });
  const tracks = [textTrack(10, 'en'), textTrack(12, 'ja', { roles: ['commentary'] }), textTrack(14, 'zh-HANT', { forced: true })];
  assert.deepEqual(menuModel({ text: tracks }), { sections: [{ key: 'text', title: '字幕', items: [
    { label: '關閉', id: null, checked: true },
    { label: '英文', id: 10, checked: false },
    { label: '日文（解說）', id: 12, checked: false },
    { label: '繁體中文（強制）', id: 14, checked: false },
  ] }] });
  const second = tracks.map(t => ({ ...t, active: t.id === 12 }));
  assert.deepEqual(menuModel({ text: second }).sections[0].items.map(i => i.checked), [false, false, true, false]);
  // One track is still a choice: it or off.
  assert.equal(menuModel({ text: [textTrack(1, 'en')] }).sections[0].items.length, 2);
  // Names are numbered across the section.
  assert.deepEqual(menuModel({ text: [textTrack(1, 'ja'), textTrack(2, 'ja')] }).sections[0].items.map(i => i.label), ['關閉', '日文 1', '日文 2']);
});

// ── Audio: names, the audio half of the preference, the menu's second section ──
// An audio track as Shaka lists it: no id, and what the gateway serves may lack
// the label, the channels and the codec.
const audioTrack = (language, more = {}) => ({
  language, label: null, roles: [], channelsCount: null, codecs: 'mp4a.40.2', mimeType: 'audio/mp4',
  audioSamplingRate: null, active: false, primary: false, ...more,
});
const audioNamesOf = async (...tracks) => (await tracksModule).audioNames(tracks);
const audioNameOf = async track => (await audioNamesOf(track))[0];

test('an audio track is named by its language, with what the origin adds in full-width parentheses', async () => {
  // Main, alternate and no role add nothing.
  assert.equal(await audioNameOf(audioTrack('en', { roles: ['main'] })), '英文');
  assert.equal(await audioNameOf(audioTrack('ja', { roles: ['alternate'] })), '日文');
  assert.equal(await audioNameOf(audioTrack('ja', { roles: [] })), '日文');
  assert.equal(await audioNameOf(audioTrack('ja', { roles: undefined })), '日文');
  assert.equal(await audioNameOf(audioTrack('en-US')), '英文（美國）');
  // Roles in the viewer's words; one the table lacks is shown as it came.
  for (const [role, said] of [['commentary', '解說'], ['description', '口述影像'], ['dub', '配音'], ['karaoke', 'karaoke'], ['Commentary', '解說']]) {
    assert.equal(await audioNameOf(audioTrack('en', { roles: [role] })), `英文（${said}）`, role);
  }
  assert.equal(await audioNameOf(audioTrack('en', { roles: ['main', 'commentary'] })), '英文（解說）');
  // Odd casing is the playlist's, not the viewer's; no language is unknown.
  for (const code of ['zh-HANT', 'zh-hant', 'zh-Hant']) assert.equal(await audioNameOf(audioTrack(code)), '繁體中文', code);
  for (const language of [undefined, null, '', 'und']) assert.equal(await audioNameOf(audioTrack(language)), '未知語言', String(language));
  assert.equal(await audioNameOf(audioTrack(null, { roles: ['dub'] })), '未知語言（配音）');
  // A label that only restates the language adds nothing; one that says more is shown, before the roles.
  for (const [language, label] of [['en', 'English'], ['ja', 'Japanese'], ['ja', '日本語'], ['en', 'EN'], ['en', ' english ']]) {
    assert.equal(await audioNameOf(audioTrack(language, { label })), await audioNameOf(audioTrack(language)), `${language} / ${label}`);
  }
  assert.equal(await audioNameOf(audioTrack('en', { label: 'Director' })), '英文（Director）');
  assert.equal(await audioNameOf(audioTrack('en', { label: 'Director', roles: ['commentary'] })), '英文（Director、解說）');
  // The channel layout and the codec say nothing while the names differ already.
  assert.deepEqual(await audioNamesOf(audioTrack('en', { channelsCount: 6 }), audioTrack('ja', { channelsCount: 2, codecs: 'ac-3' })), ['英文', '日文']);
  assert.deepEqual(await audioNamesOf(), []);
});

test('an audio label that already mentions the role is not followed by the word for it', async () => {
  const name = (label, roles) => audioNameOf(audioTrack('en', { label, roles }));
  assert.equal(await name('English commentary', ['commentary']), '英文（English commentary）');
  assert.equal(await name('Stereo', ['commentary']), '英文（Stereo、解說）');
  assert.equal(await name(null, ['commentary']), '英文（解說）');
  // A label that only restates the language is dropped, so it mentions nothing.
  assert.equal(await name('English', ['commentary']), '英文（解說）');
  assert.equal(await name('Commentary', ['commentary']), '英文（Commentary）');
  assert.equal(await name('解說', ['commentary']), '英文（解說）');
  assert.equal(await name('Audio description', ['description', 'commentary']), '英文（Audio description、解說）');
  assert.equal(await name('Director\'s cut', ['commentary']), '英文（Director\'s cut、解說）');
  // Case does not matter, and a stem is enough.
  assert.equal(await name('COMMENTARY by the cast', ['Commentary']), '英文（COMMENTARY by the cast）');
  assert.equal(await name('Spanish dubbed', ['dub']), '英文（Spanish dubbed）');
  assert.equal(await name('Descriptive audio', ['description']), '英文（Descriptive audio）');
  assert.equal(await name('導演評論', ['commentary']), '英文（導演評論）');
  assert.equal(await name('國語配音', ['dub']), '英文（國語配音）');
  // A role the table lacks is not repeated by a label that holds it, and not hidden by one that does not.
  assert.equal(await name('Karaoke mix', ['karaoke']), '英文（Karaoke mix）');
  assert.equal(await name('Sing along', ['karaoke']), '英文（Sing along、karaoke）');
  // Only the role it mentions is left out.
  assert.equal(await name('Commentary', ['commentary', 'dub']), '英文（Commentary、配音）');
  // A label dropped for restating the language holds no role, even a raw one that spells the same.
  assert.equal(await name('English', ['english']), '英文（english）');
});

test('names that collide once the role word is left out are told apart as any tied names are', async () => {
  const track = more => audioTrack('en', { label: 'Commentary', ...more });
  assert.deepEqual(await audioNamesOf(track({ roles: ['commentary'], channelsCount: 2 }), track({ channelsCount: 6 })),
    ['英文（Commentary、立體聲）', '英文（Commentary、5.1 聲道）']);
  assert.deepEqual(await audioNamesOf(track({ roles: ['commentary'] }), track({})), ['英文（Commentary） 1', '英文（Commentary） 2']);
});

test('audio tracks with the same name get the channel layout, else the codec family, and are numbered only when nothing tells them apart', async () => {
  const en = more => audioTrack('en', more);
  // The channel layout first.
  assert.deepEqual(await audioNamesOf(en({ channelsCount: 2 }), en({ channelsCount: 6 })), ['英文（立體聲）', '英文（5.1 聲道）']);
  assert.deepEqual(await audioNamesOf(en({ channelsCount: 1 }), en({ channelsCount: 8 }), en({ channelsCount: 4 })),
    ['英文（單聲道）', '英文（7.1 聲道）', '英文（4 聲道）']);
  // Even when the codecs differ as well.
  assert.deepEqual(await audioNamesOf(en({ channelsCount: 2, codecs: 'mp4a.40.2' }), en({ channelsCount: 6, codecs: 'ec-3' })), ['英文（立體聲）', '英文（5.1 聲道）']);
  // Else the codec family.
  assert.deepEqual(await audioNamesOf(en({ codecs: 'mp4a.40.2' }), en({ codecs: 'ac-3' }), en({ codecs: 'ec-3' }), en({ codecs: 'opus' })),
    ['英文（AAC）', '英文（Dolby Digital）', '英文（Dolby Digital Plus）', '英文（Opus）']);
  assert.deepEqual(await audioNamesOf(en({ codecs: 'xyz.1.2' }), en({ codecs: 'mp4a.40.5' })), ['英文（xyz）', '英文（AAC）']);
  // It goes inside the parentheses the name already has.
  assert.deepEqual(await audioNamesOf(en({ roles: ['commentary'], channelsCount: 2 }), en({ roles: ['commentary'], channelsCount: 6 })),
    ['英文（解說、立體聲）', '英文（解說、5.1 聲道）']);
  // A track that does not say gets nothing, and still differs from one that does.
  assert.deepEqual(await audioNamesOf(en({ channelsCount: 2 }), en({ channelsCount: null })), ['英文（立體聲）', '英文']);
  // Only the tracks that tie get a detail.
  assert.deepEqual(await audioNamesOf(en({ channelsCount: 2 }), audioTrack('ja', { channelsCount: 2 }), en({ channelsCount: 6 })),
    ['英文（立體聲）', '日文', '英文（5.1 聲道）']);
  // What the channels leave tied, the codec separates.
  assert.deepEqual(await audioNamesOf(en({ channelsCount: 2, codecs: 'mp4a.40.2' }), en({ channelsCount: 2, codecs: 'ac-3' }), en({ channelsCount: 6, codecs: 'ac-3' })),
    ['英文（立體聲、AAC）', '英文（立體聲、Dolby Digital）', '英文（5.1 聲道）']);
  // Nothing tells them apart: numbered in order, the same family does not count as a difference.
  assert.deepEqual(await audioNamesOf(audioTrack('ja'), en(), audioTrack('ja')), ['日文 1', '英文', '日文 2']);
  assert.deepEqual(await audioNamesOf(en({ codecs: 'mp4a.40.2' }), en({ codecs: 'mp4a.40.5' })), ['英文 1', '英文 2']);
  assert.deepEqual(await audioNamesOf(en({ channelsCount: 2 }), en({ channelsCount: 2 }), en({ channelsCount: 6 })),
    ['英文（立體聲） 1', '英文（立體聲） 2', '英文（5.1 聲道）']);
  assert.deepEqual(await audioNamesOf(en({ codecs: null }), en({ codecs: null })), ['英文 1', '英文 2']);
});

test('an audio track has a row key that holds across a new list of the same tracks and tells identical tracks apart by position', async () => {
  const { audioKeys } = await tracksModule;
  const list = () => [audioTrack('en', { roles: ['main'], active: true }), audioTrack('ja', { roles: ['alternate'] }), audioTrack('en', { roles: ['commentary'] })];
  const keys = audioKeys(list());
  assert.equal(new Set(keys).size, 3);
  assert.deepEqual(audioKeys(list().map(t => ({ ...t, active: !t.active }))), keys, 'which one plays is not part of it');
  assert.deepEqual(audioKeys(list().reverse()), [...keys].reverse(), 'it follows the track, not the place');
  assert.deepEqual(audioKeys([audioTrack('zh-HANT'), audioTrack('zh-hant')]).length, 2);
  assert.equal(new Set(audioKeys([audioTrack('ja'), audioTrack('ja'), audioTrack('ja')])).size, 3, 'identical tracks get one key each');
  assert.deepEqual(audioKeys([audioTrack('ja'), audioTrack('ja')]), audioKeys([audioTrack('ja'), audioTrack('ja')]));
  assert.notDeepEqual(audioKeys([audioTrack('en', { channelsCount: 2 })]), audioKeys([audioTrack('en', { channelsCount: 6 })]));
});

test('the audio half of the Track preference is the track language and role, and unknown keys are dropped', async () => {
  const { parsePreference, serialisePreference, wantOf } = await tracksModule;
  assert.deepEqual(wantOf(audioTrack('en', { roles: ['main'] })), { language: 'en', role: 'main' });
  assert.deepEqual(wantOf(audioTrack('ja', { roles: ['alternate'] })), { language: 'ja', role: 'alternate' });
  assert.deepEqual(wantOf(audioTrack('en', { roles: ['Commentary'] })), { language: 'en', role: 'commentary' });
  assert.deepEqual(wantOf(audioTrack('en', { roles: [] })), { language: 'en', role: '' });
  assert.deepEqual(wantOf(audioTrack('zh-HANT')), { language: 'zh-HANT', role: '' });
  assert.deepEqual(wantOf(audioTrack(null)), { language: 'und', role: '' });
  assert.deepEqual(parsePreference('{"audio":{"language":"ja","role":"alternate","label":"x","other":1},"extra":2}'), { audio: { language: 'ja', role: 'alternate' } });
  assert.deepEqual(parsePreference('{"audio":{"language":"ja"}}'), { audio: { language: 'ja', role: '' } });
  const text = { language: 'en', role: 'subtitle' }, audio = { language: 'ja', role: 'alternate' };
  assert.equal(serialisePreference({ text, textOn: text, audio }), '{"text":{"language":"en","role":"subtitle"},"textOn":{"language":"en","role":"subtitle"},"audio":{"language":"ja","role":"alternate"}}');
  assert.equal(serialisePreference({ audio }), '{"audio":{"language":"ja","role":"alternate"}}');
  assert.deepEqual(parsePreference(serialisePreference({ audio })), { audio });
});

test('a remembered audio choice means the track with its language and role, else its language, else its base language, in any case', async () => {
  const { matchText } = await tracksModule;
  const find = (tracks, language, role = '') => { const m = matchText(tracks, { language, role }); return m ? tracks.indexOf(m) : null; };
  const enMain = audioTrack('en', { roles: ['main'] }), ja = audioTrack('ja', { roles: ['alternate'] }), enCom = audioTrack('en', { roles: ['commentary'] });
  const tracks = [enMain, ja, enCom];
  // The role tells the two English tracks apart, whatever the order.
  assert.equal(find(tracks, 'en', 'commentary'), 2);
  assert.equal(find(tracks, 'en', 'main'), 0);
  assert.equal(find([enCom, enMain], 'en', 'main'), 1);
  assert.equal(find(tracks, 'ja', 'alternate'), 1);
  // The language alone when the role is not there: the first of the language.
  assert.equal(find(tracks, 'ja', 'main'), 1);
  assert.equal(find(tracks, 'en', 'dub'), 0);
  assert.equal(find(tracks, 'en', ''), 0);
  // An HLS channel has no roles: a role remembered from DASH still finds its language.
  const hls = [audioTrack('en'), audioTrack('ja')];
  assert.equal(find(hls, 'ja', 'alternate'), 1);
  assert.equal(find(hls, 'en', 'commentary'), 0);
  // Case, and the script's spelling; an exact language beats a base one; a base one is used when that is all there is.
  assert.equal(find([audioTrack('zh-Hans'), audioTrack('zh-HANT')], 'zh-hant'), 1);
  assert.equal(find([audioTrack('en-GB'), audioTrack('en-US')], 'EN-us'), 1);
  assert.equal(find([audioTrack('en-US'), audioTrack('en')], 'en'), 1);
  assert.equal(find([ja, audioTrack('en-US')], 'en'), 1);
  assert.equal(find([ja, audioTrack('en')], 'en-GB'), 1);
  // No such language: nothing, so the stream's own default plays.
  assert.equal(find(tracks, 'fr'), null);
  assert.equal(find([], 'en'), null);
});

test('the tracks menu has a 音軌 section below 字幕, only when the stream has more than one audio track', async () => {
  const { menuModel, audioKeys } = await tracksModule;
  const audio = [audioTrack('en', { roles: ['main'], active: true }), audioTrack('ja', { roles: ['alternate'] }), audioTrack('en', { roles: ['commentary'] })];
  const keys = audioKeys(audio);
  const section = { key: 'audio', title: '音軌', items: [
    { label: '英文', id: keys[0], checked: true }, { label: '日文', id: keys[1], checked: false }, { label: '英文（解說）', id: keys[2], checked: false }] };
  // Only audio.
  assert.deepEqual(menuModel({ audio }), { sections: [section] });
  assert.deepEqual(menuModel({ text: [], audio }), { sections: [section] });
  // Both, text first.
  const text = [textTrack(10, 'en')];
  assert.deepEqual(menuModel({ text, audio }).sections.map(s => s.key), ['text', 'audio']);
  assert.deepEqual(menuModel({ text, audio }).sections[1], section);
  // Only text, and nothing at all: one audio track or none is no choice.
  for (const few of [[], [audioTrack('en', { active: true })]]) {
    assert.deepEqual(menuModel({ text, audio: few }).sections.map(s => s.key), ['text']);
    assert.deepEqual(menuModel({ audio: few }), { sections: [] });
    assert.deepEqual(menuModel({ text: [], audio: few }), { sections: [] });
  }
  // Which one is checked follows the active track, and the list under another Period keeps its keys.
  const second = audio.map((t, i) => ({ ...t, active: i === 2 }));
  assert.deepEqual(menuModel({ audio: second }).sections[0].items.map(i => i.checked), [false, false, true]);
  assert.deepEqual(menuModel({ audio: second.map(t => ({ ...t })) }).sections[0].items.map(i => i.id), keys);
  assert.deepEqual(menuModel({ audio: audio.map(t => ({ ...t, active: false })) }).sections[0].items.map(i => i.checked), [false, false, false]);
  // Names are the audio names: the channels tell two English tracks apart.
  const two = [audioTrack('en', { channelsCount: 2, active: true }), audioTrack('en', { channelsCount: 6 })];
  assert.deepEqual(menuModel({ audio: two }).sections[0].items.map(i => i.label), ['英文（立體聲）', '英文（5.1 聲道）']);
});

// Through createPlayback on the fake Shaka: the choice is Playback's, kept
// across reloads and Period changes, and the page gets a view of the menu.
const TKEY = 'sluice.player.tracks';
const EN = { language: 'en', role: 'subtitle' }, JA = { language: 'ja', role: 'subtitle' };
const subtitleTracks = () => [textTrack(10, 'en', { primary: true }), textTrack(12, 'ja'), textTrack(14, 'zh-HANT', { forced: true })];
// Shaka 5.3.7 streams HLS text only if a track was on when the load began: one
// chosen later gets no cues. A load that ends with the text off therefore turns the
// first track on and off again in the same tick.
const PRIMED = [10, null];
const trackEvents = h => h.events.filter(e => e.type === 'tracks');
const activeText = h => h.player.textTracks.find(t => t.active)?.id ?? null;
const storedTracks = storage => JSON.parse(storage.getItem(TKEY));
async function textHarness(t, { tracks = subtitleTracks(), stored, storage = mapStorage(stored === undefined ? {} : { [TKEY]: stored }) } = {}) {
  const h = await harness(t, { tracks: { storage, key: TKEY } });
  h.player.textTracks = tracks;
  h.storage = storage;
  return h;
}
// trackpref.mjs on its own, on the fake Shaka: load is a load or a reload as
// playback runs one, and the tracks changing brings the choice back.
async function prefHarness(t, { stored, storage = mapStorage(stored === undefined ? {} : { [TKEY]: stored }), tracks = [], audio, flags = {} } = {}) {
  const { createTrackPreference } = await import('./static/player/trackpref.mjs');
  t.mock.method(console, 'warn', () => {});
  const player = new Player();
  player.video = {};
  player.textTracks = tracks;
  if (audio) avStream(player, { audio });
  Object.assign(player, flags);
  const pref = createTrackPreference({ player, storage, key: TKEY, shortBy: 10 });
  player.getNetworkingEngine().registerResponseFilter(pref.readPlaylist);
  player.addEventListener('trackschanged', () => { pref.applyAudio(); pref.applyText(); });
  const load = async start => {
    pref.unloaded();
    await pref.load(() => player.load('/channel/master.m3u8', start));
    pref.audioLoaded();
    pref.textLoaded();
  };
  return { player, storage, pref, load };
}

test('subtitles are off by default, also when the origin marks a track as the default or forced one', async t => {
  const h = await textHarness(t);
  await h.playback.start();
  assert.equal(activeText(h), null);
  assert.deepEqual(h.player.textSelections, PRIMED);
  const view = trackEvents(h).at(-1).view;
  assert.deepEqual(view.sections[0].items.map(i => [i.label, i.checked]), [['關閉', true], ['英文', false], ['日文', false], ['繁體中文（強制）', false]]);
  // The view reaches the page before loaded does.
  const types = h.events.map(e => e.type);
  assert.ok(types.indexOf('tracks') >= 0 && types.indexOf('tracks') < types.indexOf('loaded'));
  assert.equal(h.storage.map.size, 0, 'nothing is saved before the viewer chooses');
});

test('a channel without subtitles gives an empty view and nothing else', async t => {
  const h = await prefHarness(t, { tracks: [] });
  await h.load();
  assert.deepEqual(h.pref.view(), { sections: [] });
  assert.deepEqual(h.player.textSelections, []);
});

test('choosing a track or off selects it and remembers the language, the role, and the last track on', async t => {
  const h = await prefHarness(t, { tracks: subtitleTracks() });
  await h.load();
  h.pref.chooseText(12);
  assert.deepEqual([activeText(h), h.player.textSelections], [12, [...PRIMED, 12]]);
  assert.deepEqual(storedTracks(h.storage), { text: JA, textOn: JA });
  assert.deepEqual(h.pref.view().sections[0].items.map(i => i.checked), [false, false, true, false]);
  h.pref.chooseText(null);
  assert.deepEqual([activeText(h), h.player.textSelections], [null, [...PRIMED, 12, null]]);
  assert.deepEqual(storedTracks(h.storage), { text: 'off', textOn: JA }, 'off is remembered, and so is what was on');
  assert.deepEqual(h.pref.view().sections[0].items.map(i => i.checked), [true, false, false, false]);
  // A track that is gone is not chosen.
  h.pref.chooseText(99);
  assert.deepEqual(h.player.textSelections, [...PRIMED, 12, null]);
  assert.deepEqual(storedTracks(h.storage), { text: 'off', textOn: JA });
});

test('a remembered choice is applied when the first load is over, and a remembered off keeps everything off', async t => {
  const h = await textHarness(t, { stored: JSON.stringify({ text: EN }) });
  await h.playback.start();
  assert.equal(activeText(h), 10);
  assert.equal(trackEvents(h).at(-1).view.sections[0].items[1].checked, true);
  const types = h.events.map(e => e.type);
  assert.ok(types.indexOf('tracks') < types.indexOf('loaded'));
  const off = await textHarness(t, { stored: JSON.stringify({ text: 'off', textOn: EN }) });
  await off.playback.start();
  assert.deepEqual([activeText(off), off.player.textSelections], [null, PRIMED]);
  // zh-Hant is what the viewer chose elsewhere; this channel calls it zh-HANT.
  const casing = await textHarness(t, { stored: JSON.stringify({ text: { language: 'zh-Hant', role: 'subtitle' } }) });
  await casing.playback.start();
  assert.equal(activeText(casing), 14);
});

test('a remembered language this channel lacks leaves subtitles off and the stored choice as it was', async t => {
  const stored = JSON.stringify({ text: { language: 'fr', role: 'subtitle' }, textOn: { language: 'fr', role: 'subtitle' } });
  const h = await prefHarness(t, { tracks: subtitleTracks(), stored });
  const writes = [];
  const setItem = h.storage.setItem;
  h.storage.setItem = (k, v) => { writes.push(k); setItem(k, v); };
  await h.load();
  h.player.emit('trackschanged');
  assert.deepEqual([activeText(h), h.player.textSelections, writes, h.storage.getItem(TKEY)], [null, PRIMED, [], stored]);
});

test('the choice survives a recovery reload, and the reload does not select anything before it is loaded', async t => {
  const h = await textHarness(t);
  await h.playback.start();
  h.playback.chooseText(12);
  const during = [];
  // Shaka announces the tracks while the load is still under way.
  h.player.loadHandler = async () => { h.player.emit('trackschanged'); during.push([activeText(h), h.player.textSelections.length]); };
  h.player.emit('error', { severity: 2 });
  await h.clock.advance(1000);
  assert.equal(h.player.loads.length, 2);
  assert.deepEqual(during, [[null, 3]]);
  assert.deepEqual([activeText(h), h.player.textSelections], [12, [...PRIMED, 12, 12]]);
  assert.equal(trackEvents(h).at(-1).view.sections[0].items[2].checked, true);
  // Off survives it too, even though Shaka's own state after a load is off.
  h.playback.chooseText(null);
  h.player.emit('error', { severity: 2 });
  await h.clock.advance(1000);
  assert.deepEqual([h.player.loads.length, activeText(h)], [3, null]);
  assert.deepEqual(h.player.textSelections.slice(-2), PRIMED, 'the new load is primed again');
});

test('the choice follows a Period change to tracks with other ids, and returns when the language does', async t => {
  const h = await textHarness(t);
  await h.playback.start();
  h.playback.chooseText(12);
  // The new Period: the same languages, new ids, and the text is off again.
  h.player.textTracks = [textTrack(20, 'en'), textTrack(22, 'ja'), textTrack(24, 'zh-HANT')];
  h.player.emit('trackschanged');
  assert.equal(activeText(h), 22);
  assert.equal(trackEvents(h).at(-1).view.sections[0].items[2].checked, true);
  // A Period without subtitles: no section, nothing selected, the choice kept.
  h.player.textTracks = [];
  h.player.emit('trackschanged');
  assert.deepEqual(trackEvents(h).at(-1).view, { sections: [] });
  assert.deepEqual(storedTracks(h.storage), { text: JA, textOn: JA });
  h.player.textTracks = [textTrack(30, 'ja')];
  h.player.emit('trackschanged');
  assert.equal(activeText(h), 30);
  // Shaka turning something on by itself is undone: off is the default and the choice.
  const off = await textHarness(t);
  await off.playback.start();
  off.player.textTracks = [textTrack(40, 'en', { active: true })];
  off.player.emit('trackschanged');
  assert.deepEqual([activeText(off), off.player.textSelections], [null, [...PRIMED, null]]);
});

test('a quality change leaves the subtitles alone', async t => {
  const h = await textHarness(t);
  h.player.tracks = ladder();
  await h.playback.start();
  h.playback.chooseText(10);
  h.playback.chooseQuality(1080);
  h.player.emit('variantchanged'); h.player.emit('adaptation');
  assert.deepEqual([activeText(h), h.player.textSelections], [10, [...PRIMED, 10]]);
});

test('C turns subtitles on with the remembered language, else the first track, and off again; it says what it did', async t => {
  const h = await prefHarness(t, { tracks: subtitleTracks(), stored: JSON.stringify({ text: 'off', textOn: JA }) });
  await h.load();
  assert.equal(h.pref.toggleText(), '字幕：日文');
  assert.equal(activeText(h), 12, 'the language that was last on');
  assert.equal(h.pref.toggleText(), '字幕：關閉');
  assert.equal(activeText(h), null);
  assert.deepEqual(storedTracks(h.storage), { text: 'off', textOn: JA });
  h.pref.toggleText();
  assert.equal(activeText(h), 12);
  // No remembered language: the first track, which is then the choice.
  for (const stored of [undefined, 'not json']) {
    const g = await prefHarness(t, { tracks: subtitleTracks(), stored });
    await g.load();
    g.pref.toggleText();
    assert.equal(activeText(g), 10, String(stored));
    assert.deepEqual(storedTracks(g.storage), { text: EN, textOn: EN });
  }
  // Pressing C while a track is on turns it off, whichever track it is.
  const on = await prefHarness(t, { tracks: subtitleTracks(), stored: JSON.stringify({ text: EN }) });
  await on.load();
  on.pref.toggleText();
  assert.equal(activeText(on), null);
});

test('C on a channel that lacks the remembered language shows the first track and leaves what is remembered alone', async t => {
  const ZH = { language: 'zh-Hant', role: 'subtitle' };
  for (const stored of [JSON.stringify({ text: ZH, textOn: ZH }), JSON.stringify({ text: 'off', textOn: ZH }),
    JSON.stringify({ text: { language: 'fr', role: '' } })]) {
    const h = await prefHarness(t, { stored, tracks: [textTrack(10, 'en'), textTrack(12, 'ja')] });
    await h.load();
    assert.equal(h.pref.toggleText(), '字幕：英文');
    assert.equal(activeText(h), 10, stored);
    assert.equal(h.storage.getItem(TKEY), stored, 'nothing is written');
    assert.equal(h.pref.view().sections[0].items[1].checked, true);
    // It stays on through a recovery reload of the same visit, and through a Period change.
    await h.load();
    assert.deepEqual([h.player.loads.length, activeText(h)], [2, 10]);
    h.player.textTracks = [textTrack(20, 'en'), textTrack(22, 'ja')];
    h.player.emit('trackschanged');
    assert.equal(activeText(h), 20);
    assert.equal(h.pref.toggleText(), '字幕：關閉');
    assert.equal(activeText(h), null);
    assert.equal(h.storage.getItem(TKEY), stored, 'off is not written either');
    // Off, it stays off through a reload: what is remembered is not on this channel.
    await h.load();
    assert.equal(activeText(h), null);
    // A menu choice is a choice: it is remembered, and replaces the temporary track.
    h.pref.toggleText();
    h.pref.chooseText(22);
    assert.deepEqual(storedTracks(h.storage), { text: JA, textOn: JA });
    await h.load();
    assert.equal(activeText(h), 22);
    // And off from the menu replaces it too.
    const g = await prefHarness(t, { stored, tracks: [textTrack(10, 'en')] });
    await g.load();
    g.pref.toggleText();
    g.pref.chooseText(null);
    await g.load();
    assert.equal(activeText(g), null);
    assert.equal(storedTracks(g.storage).text, 'off');
  }
  // The visit after: the channel that has the language shows it, and C turns it off and on again.
  const stored = JSON.stringify({ text: ZH, textOn: ZH });
  const later = await prefHarness(t, { stored, tracks: [textTrack(10, 'en'), textTrack(14, 'zh-HANT')] });
  await later.load();
  assert.equal(activeText(later), 14);
  later.pref.toggleText(); later.pref.toggleText();
  assert.equal(activeText(later), 14);
});

test('C on a channel without subtitles says so, and does nothing before the channel has loaded or after the page is gone', async t => {
  const h = await textHarness(t, { tracks: [] });
  const started = h.playback.start();
  h.playback.toggleText();
  await started;
  assert.deepEqual(h.events.filter(e => e.type === 'toast'), [], 'not loaded yet: nothing to say');
  h.playback.toggleText();
  assert.equal(h.events.findLast(e => e.type === 'toast').message, '此頻道沒有字幕');
  assert.deepEqual(h.player.textSelections, []);
  // With subtitles the page gets the new menu and is told what was done.
  const on = await textHarness(t);
  await on.playback.start();
  on.events.length = 0;
  on.playback.toggleText();
  assert.deepEqual(on.events.findLast(e => e.type === 'toast'), { type: 'toast', message: '字幕：英文', duration: 1200 });
  assert.equal(trackEvents(on).at(-1).view.sections[0].items[1].checked, true);
  await h.playback.dispose();
  const count = h.events.length;
  h.playback.toggleText(); h.playback.chooseText(null);
  assert.equal(h.events.length, count);
  // The player is gone with the page: nothing is asked of it, or saved.
  await on.playback.dispose();
  const asked = on.player.textSelections.length, saved = on.storage.getItem(TKEY);
  on.playback.toggleText(); on.playback.chooseText(12);
  assert.deepEqual([on.player.textSelections.length, on.storage.getItem(TKEY)], [asked, saved]);
});

test('a storage that throws, or none, still lets the choice live through a reload', async t => {
  const broken = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('full'); }, removeItem() { throw new Error('blocked'); } };
  for (const storage of [broken, null]) {
    const h = await textHarness(t, { storage });
    await h.playback.start();
    h.playback.chooseText(12);
    h.player.emit('error', { severity: 2 });
    await h.clock.advance(1000);
    assert.equal(activeText(h), 12);
  }
  // No tracks option at all: the choice still works.
  const bare = await harness(t);
  bare.player.textTracks = subtitleTracks();
  await bare.playback.start();
  bare.playback.chooseText(10);
  assert.equal(activeText(bare), 10);
});

test('the audio half of the Track preference is kept when the text choice is saved', async t => {
  const audio = { language: 'ja', role: 'alternate' };
  const h = await prefHarness(t, { tracks: subtitleTracks(), stored: JSON.stringify({ text: EN, audio }) });
  await h.load();
  h.pref.chooseText(12);
  assert.deepEqual(storedTracks(h.storage), { text: JA, textOn: JA, audio });
});

test('a subtitle save keeps a canonical audio half byte for byte and drops one that is malformed or carries other keys', async t => {
  const canonical = '{"text":{"language":"en","role":"subtitle"},"textOn":{"language":"en","role":"subtitle"},"audio":{"language":"ja","role":"alternate"}}';
  const h = await prefHarness(t, { tracks: subtitleTracks(), stored: canonical });
  await h.load();
  h.pref.chooseText(10);
  assert.equal(h.storage.getItem(TKEY), canonical);
  for (const audio of ['"ja"', '{"language":7,"role":"x"}', '{"language":""}', 'null']) {
    const g = await prefHarness(t, { tracks: subtitleTracks(), stored: `{"text":"off","audio":${audio}}` });
    await g.load();
    g.pref.chooseText(10);
    assert.equal(g.storage.getItem(TKEY), '{"text":{"language":"en","role":"subtitle"},"textOn":{"language":"en","role":"subtitle"}}', audio);
  }
  const extra = await prefHarness(t, { tracks: subtitleTracks(), stored: '{"text":"off","audio":{"language":"ja","role":"alternate","label":"x"}}' });
  await extra.load();
  extra.pref.chooseText(10);
  assert.deepEqual(storedTracks(extra.storage).audio, { language: 'ja', role: 'alternate' });
});

test('text tracks that cannot be read give no view and no exception, and the player events that change the view produce one, until dispose', async t => {
  const h = await textHarness(t);
  await h.playback.start();
  for (const type of ['trackschanged', 'textchanged']) {
    const before = trackEvents(h).length;
    h.player.emit(type);
    assert.equal(trackEvents(h).length, before + 1, type);
  }
  h.player.textError = new Error('no manifest');
  const before = h.events.length;
  h.player.emit('trackschanged'); h.playback.toggleText(); h.playback.chooseText(10);
  assert.equal(h.events.filter(e => e.type === 'tracks').length, trackEvents(h).length);
  assert.deepEqual(h.events.slice(before).filter(e => e.type === 'tracks'), []);
  h.player.textError = null;
  await h.playback.dispose();
  const after = trackEvents(h).length;
  h.player.emit('trackschanged'); h.player.emit('textchanged');
  assert.equal(trackEvents(h).length, after);
});

// ── Audio through createPlayback ────────────────────────────────────────────
// avStream gives the fake Shaka the DASH test stream's audio (en main, ja
// alternate, en commentary) in two heights, as one model: see Player.
const DASH_AUDIO = () => [audioTrack('en', { roles: ['main'], primary: true }), audioTrack('ja', { roles: ['alternate'] }), audioTrack('en', { roles: ['commentary'] })];
function avStream(player, { audio = DASH_AUDIO(), heights = [54, 90] } = {}) {
  player.av = true;
  player.audioTracks = audio;
  player.tracks = audio.flatMap((a, i) => heights.map(height => ({
    id: i * 10 + height, height, bandwidth: height * 1000 + i, language: a.language, audioRoles: a.roles,
    label: a.label, channelsCount: a.channelsCount, audioCodec: a.codecs, audio: i, active: false })));
  player.startVariants();
}
async function audioHarness(t, { stored, storage = mapStorage(stored === undefined ? {} : { [TKEY]: stored }), audio, pinned, text = [], flags = {} } = {}) {
  const quality = { storage, key: QKEY };
  if (pinned) storage.setItem(QKEY, String(pinned));
  const h = await harness(t, { tracks: { storage, key: TKEY }, quality });
  avStream(h.player, { audio });
  h.player.textTracks = text;
  Object.assign(h.player, flags);
  h.storage = storage;
  return h;
}
const audioView = h => (h.pref ? h.pref.view() : trackEvents(h).at(-1).view).sections.find(section => section.key === 'audio');
const idOf = (h, label) => audioView(h).items.find(item => item.label === label).id;
const playing = h => { const v = h.player.tracks.find(x => x.active); return [v.audio, v.height]; };
const preferred = h => h.player.configs.filter(c => c.preferredAudio).map(c => c.preferredAudio);
const JA_AUDIO = { language: 'ja', role: 'alternate' };

test('with no audio choice stored the stream plays its own audio: nothing is selected and no language is configured', async t => {
  for (const stored of [undefined, JSON.stringify({ text: EN, textOn: EN }), 'not json']) {
    const h = await audioHarness(t, { stored, text: subtitleTracks() });
    await h.playback.start();
    assert.deepEqual([playing(h), h.player.audioSelections, preferred(h)], [[0, 90], [], []], String(stored));
    assert.deepEqual(audioView(h).items.map(i => [i.label, i.checked]), [['英文', true], ['日文', false], ['英文（解說）', false]]);
    assert.deepEqual(trackEvents(h).at(-1).view.sections.map(s => s.key), ['text', 'audio']);
    // A reload and a Period change leave it alone too.
    h.player.emit('error', { severity: 2 });
    await h.clock.advance(1000);
    avStream(h.player);
    h.player.emit('trackschanged');
    assert.deepEqual([playing(h), h.player.audioSelections, preferred(h)], [[0, 90], [], []]);
    assert.equal(h.storage.getItem(TKEY), stored === undefined ? null : stored, 'nothing is saved');
  }
  // One audio track is no menu section, and nothing else changes.
  const one = await audioHarness(t, { audio: [audioTrack('en', { roles: ['main'] })] });
  await one.playback.start();
  assert.deepEqual(trackEvents(one).at(-1).view, { sections: [] });
});

test('between an unload and the end of the next load no choice is taken and no playlist is read', async t => {
  const h = await prefHarness(t, { tracks: subtitleTracks(), audio: DASH_AUDIO() });
  const refused = () => assert.deepEqual([h.pref.chooseText(12), h.pref.chooseText(null), h.pref.chooseAudio(idOf(h, '日文')), h.pref.toggleText(),
    h.player.textSelections.length, h.player.audioSelections.length, h.storage.map.size], [false, false, false, null, selected, 0, 0]);
  let selected = 0;
  refused();
  await h.load();
  selected = h.player.textSelections.length;
  h.pref.unloaded();
  refused();
  // A live playlist is fetched all session long: only those of a load are read.
  h.pref.readPlaylist(0, { get data() { throw new Error('read'); } });
});

test('an audio track Shaka does not report as playing at once is selected once, whatever it announces meanwhile', async t => {
  const h = await prefHarness(t, { audio: DASH_AUDIO(), stored: JSON.stringify({ audio: JA_AUDIO }), flags: { ignoresPreferredAudio: true } });
  let asked = 0;
  h.player.selectAudioTrack = () => { if (++asked < 5) h.player.emit('trackschanged'); };
  await h.load();
  assert.equal(asked, 1);
});

// An HLS VOD of 80 s whose audios end where audio says: English first, then
// Japanese, then French.
async function uneven(t, audio, { want = 'ja', video = 80, flags = {} } = {}) {
  const h = await audioHarness(t, {
    stored: want ? JSON.stringify({ audio: { language: want, role: '' } }) : undefined,
    audio: ['en', 'ja', 'fr'].slice(0, audio.length).map(language => audioTrack(language)), flags });
  h.player.playlists = { video, audio };
  return h;
}

async function unevenPref(t, audio, { want = 'ja', flags = {} } = {}) {
  const h = await prefHarness(t, {
    stored: want ? JSON.stringify({ audio: { language: want, role: '' } }) : undefined,
    audio: ['en', 'ja', 'fr'].slice(0, audio.length).map(language => audioTrack(language)), flags });
  h.player.playlists = { video: 80, audio };
  return h;
}

test('a remembered audio that is short does not cut an HLS VOD to its own length', async t => {
  const h = await uneven(t, [80, 10]);
  await h.playback.start();
  assert.deepEqual([h.player.range.end, playing(h), h.player.loads.length], [80, [1, 90], 2]);
  assert.deepEqual(storedTracks(h.storage), { audio: { language: 'ja', role: '' } }, 'the choice is kept');
  assert.deepEqual([h.state().ready, h.state().loading, h.video.paused], [true, false, false]);
  // A reload starts with the stream's own audio at once, where the viewer was.
  h.video.currentTime = 30;
  h.player.emit('error', { severity: 2 });
  await h.clock.advance(1000);
  assert.deepEqual([h.player.range.end, playing(h), h.player.loads.length, h.player.loads[2].start], [80, [1, 90], 3, 30]);
});

test('an HLS VOD is loaded once when the remembered audio does not cut it', async t => {
  const table = [
    ['it covers the VOD', [80, 80], {}],
    ['it covers the VOD and the own audio does not', [10, 80], {}],
    ['it ends ten seconds early', [80, 70], {}],
    ['nothing is remembered', [10, 80], { want: null }],
    ['the channel is live', [80, 10], { flags: { live: true } }],
  ];
  for (const [name, audio, options] of table) {
    const h = await unevenPref(t, audio, options);
    await h.load();
    assert.equal(h.player.loads.length, 1, name);
  }
  // Other requests and a DASH manifest say nothing of a length.
  const dash = await prefHarness(t, { audio: DASH_AUDIO(), stored: JSON.stringify({ audio: JA_AUDIO }) });
  dash.player.range = { start: 0, end: 10 };
  dash.player.loadHandler = async () => { dash.player.respond(0, '<MPD type="static"/>'); dash.player.respond(1, mediaPlaylist(80)); };
  await dash.load();
  assert.equal(dash.player.loads.length, 1);
});

test('a VOD whose own audio is shorter still goes back to the remembered one, and is not tried again until another is chosen', async t => {
  const h = await unevenPref(t, [10, 40, 20]);
  await h.load();
  assert.deepEqual([h.player.range.end, playing(h), h.player.loads.length], [40, [1, 90], 3]);
  await h.load();
  assert.deepEqual([h.player.range.end, h.player.loads.length], [40, 4]);
  h.pref.chooseAudio(idOf(h, '法文'));
  await h.load(6);
  assert.deepEqual([h.player.range.end, playing(h), h.player.loads.length], [20, [2, 90], 7]);
  assert.deepEqual(h.player.loads.slice(4).map(l => l.start), [6, 6, 6]);
});

test('an audio chosen while it plays and then loaded again does not cut the VOD, and one too short in every order is tried once for each choice', async t => {
  const h = await unevenPref(t, [80, 10], { want: null });
  await h.load();
  h.pref.chooseAudio(idOf(h, '日文'));
  await h.load(5);
  assert.deepEqual([h.player.range.end, playing(h), h.player.loads.map(l => l.start)], [80, [1, 90], [undefined, 5, 5]]);
  const short = await unevenPref(t, [20, 20, 20]);
  await short.load();
  assert.equal(short.player.loads.length, 2);
  await short.load();
  assert.equal(short.player.loads.length, 3);
  short.pref.chooseAudio(idOf(short, '法文'));
  await short.load();
  assert.deepEqual([short.player.loads.length, playing(short)], [5, [2, 90]]);
  await short.load();
  assert.equal(short.player.loads.length, 6);
  // The own audio was the better start for the last choice, not for this one.
  const better = await unevenPref(t, [40, 10, 80]);
  await better.load();
  assert.deepEqual([better.player.range.end, better.player.loads.length], [40, 2]);
  better.pref.chooseAudio(idOf(better, '法文'));
  await better.load();
  assert.deepEqual([better.player.range.end, playing(better), better.player.loads.length], [80, [2, 90], 3]);
});

test('the choice of another audio on a VOD that its load cut short asks for a reload', async t => {
  const h = await unevenPref(t, [30, 60], { want: null });
  h.player.playlists.video = 60;
  await h.load();
  assert.equal(h.player.range.end, 30);
  assert.equal(h.pref.chooseAudio('no|such|track#1'), false);
  assert.equal(h.pref.chooseAudio(idOf(h, '英文')), true, 'the track that plays');
  assert.equal(h.pref.chooseAudio(idOf(h, '日文')), 'reload');
  await h.load();
  assert.equal(h.player.range.end, 60);
  assert.equal(h.pref.chooseAudio(idOf(h, '英文')), true, 'the load was not cut');
  for (const [name, audio, flags] of [['not cut', [60, 60], {}], ['live', [30, 60], { live: true }]]) {
    const other = await unevenPref(t, audio, { want: null, flags });
    other.player.playlists.video = 60;
    await other.load();
    assert.equal(other.pref.chooseAudio(idOf(other, '日文')), true, name);
  }
});

test('whether a VOD is cut short is what the last load of the call says', async t => {
  for (const [name, video, audio, loads, end, want] of [
    ['whole on the second load', 60, [60, 20], 2, 60, true],
    ['cut on the second load', 60, [30, 20], 2, 30, 'reload'],
    ['cut on the third load', 60, [10, 40], 3, 40, 'reload'],
    ['only the second load lists the longest playlist', 40, [60, 20], 2, 40, 'reload'],
  ]) {
    const h = await unevenPref(t, audio);
    h.player.playlists.video = video;
    await h.load();
    assert.deepEqual([h.player.loads.length, h.player.range.end], [loads, end], name);
    const other = h.pref.view().sections.find(section => section.key === 'audio').items.find(item => !item.checked);
    assert.equal(h.pref.chooseAudio(other.id), want, name);
  }
});

test('choosing another audio on a VOD that its load cut short loads it again at the same place, without a message', async t => {
  for (const paused of [false, true]) {
    const h = await uneven(t, [30, 60], { want: null, video: 60 }), what = paused ? 'paused' : 'playing';
    await h.playback.start();
    assert.equal(h.player.range.end, 30);
    h.video.currentTime = 20;
    if (paused) h.video.pause();
    h.playback.chooseAudio(idOf(h, '日文'));
    await h.clock.advance(1000);
    assert.deepEqual([h.player.loads.length, h.player.loads.at(-1).start, h.player.range.end, playing(h), h.video.paused],
      [2, 20, 60, [1, 90], paused], what);
    assert.equal(toasts(h).length, 0, what);
  }
  const whole = await uneven(t, [60, 60], { want: null, video: 60 });
  await whole.playback.start();
  whole.playback.chooseAudio(idOf(whole, '日文'));
  await whole.clock.advance(1000);
  assert.deepEqual([whole.player.loads.length, playing(whole)], [1, [1, 90]]);
});

test('what live playlists list before a channel turned VOD does not count against the VOD', async t => {
  const h = await uneven(t, [80, 80]);
  await h.playback.start();
  h.player.respond(0, mediaPlaylist(400));
  h.player.emit('error', { severity: 2 });
  await h.clock.advance(1000);
  assert.equal(h.player.loads.length, 2, 'only the reload');
});

test('choosing an audio row selects the track and remembers its language and role', async t => {
  const h = await audioHarness(t);
  const early = h.playback.start();
  h.playback.chooseAudio('x');
  await early;
  assert.deepEqual(h.player.audioSelections, [], 'not before the load is over');
  h.playback.chooseAudio(idOf(h, '日文'));
  assert.deepEqual([playing(h), h.player.audioSelections, storedTracks(h.storage)], [[1, 90], [1], { audio: JA_AUDIO }]);
  assert.deepEqual(audioView(h).items.map(i => i.checked), [false, true, false]);
  assert.deepEqual(preferred(h), [[{ language: 'ja', role: 'alternate' }, { language: 'ja' }]], 'the next load starts on it');
  h.playback.chooseAudio(idOf(h, '英文（解說）'));
  assert.deepEqual([playing(h), storedTracks(h.storage)], [[2, 90], { audio: { language: 'en', role: 'commentary' } }]);
  // The track that plays is not selected again; one that is gone is not chosen.
  const before = h.player.audioSelections.length;
  h.playback.chooseAudio(idOf(h, '英文（解說）'));
  h.playback.chooseAudio('no|such|track#1');
  assert.equal(h.player.audioSelections.length, before);
  assert.deepEqual(storedTracks(h.storage), { audio: { language: 'en', role: 'commentary' } });
  await h.playback.dispose();
  h.playback.chooseAudio(idOf(h, '日文'));
  assert.equal(h.player.audioSelections.length, before);
});

test('an audio choice leaves the text half of the Track preference as it was, and a subtitle choice leaves the audio half', async t => {
  const text = `{"text":${JSON.stringify(EN)},"textOn":${JSON.stringify(EN)}}`;
  const h = await prefHarness(t, { stored: text, tracks: subtitleTracks(), audio: DASH_AUDIO() });
  await h.load();
  h.pref.chooseAudio(idOf(h, '日文'));
  assert.equal(h.storage.getItem(TKEY), `${text.slice(0, -1)},"audio":${JSON.stringify(JA_AUDIO)}}`, 'the text half byte for byte');
  h.pref.chooseText(12);
  assert.deepEqual(storedTracks(h.storage), { text: JA, textOn: JA, audio: JA_AUDIO });
  h.pref.chooseText(null);
  assert.deepEqual(storedTracks(h.storage), { text: 'off', textOn: JA, audio: JA_AUDIO });
  assert.equal(h.player.textTracks.find(x => x.active), undefined);
});

test('a remembered audio choice is told to Shaka before the first load and plays from the start; a role it does not honour is corrected after the load', async t => {
  const h = await audioHarness(t, { stored: JSON.stringify({ audio: JA_AUDIO }) });
  const seen = [];
  h.player.loadHandler = async () => { seen.push(preferred(h)); };
  await h.playback.start();
  assert.deepEqual(seen, [[[{ language: 'ja', role: 'alternate' }, { language: 'ja' }]]], 'configured before load');
  assert.deepEqual([playing(h), h.player.audioSelections], [[1, 90], []], 'Shaka started on it: nothing to correct');
  assert.deepEqual(audioView(h).items.map(i => i.checked), [false, true, false]);
  // Shaka that does not honour the preference: corrected once, after the load.
  const late = await audioHarness(t, { stored: JSON.stringify({ audio: { language: 'en', role: 'commentary' } }), flags: { ignoresPreferredAudio: true } });
  const during = [];
  late.player.loadHandler = async () => { late.player.emit('trackschanged'); during.push(late.player.audioSelections.length); };
  await late.playback.start();
  assert.deepEqual([during, late.player.audioSelections, playing(late)], [[0], [2], [2, 90]]);
  assert.equal(audioView(late).items[2].checked, true);
  // A stream without roles (HLS) starts on the language, the role being only the first choice.
  const hls = await audioHarness(t, { stored: JSON.stringify({ audio: JA_AUDIO }), audio: [audioTrack('en'), audioTrack('ja')] });
  await hls.playback.start();
  assert.deepEqual([playing(hls), hls.player.audioSelections], [[1, 90], []]);
  const bare = await audioHarness(t, { stored: JSON.stringify({ audio: { language: 'ja', role: '' } }) });
  await bare.playback.start();
  assert.deepEqual(preferred(bare), [[{ language: 'ja' }]]);
  // 'und' is no language to tell Shaka.
  const und = await audioHarness(t, { stored: JSON.stringify({ audio: { language: 'und', role: '' } }) });
  await und.playback.start();
  assert.deepEqual(preferred(und), []);
});

test('the audio choice survives a recovery reload, also when Shaka does not honour the preference', async t => {
  for (const flags of [{}, { ignoresPreferredAudio: true }]) {
    const h = await audioHarness(t, { flags });
    await h.playback.start();
    h.playback.chooseAudio(idOf(h, '日文'));
    const during = [];
    h.player.loadHandler = async () => { h.player.emit('trackschanged'); during.push(h.player.audioSelections.length); };
    h.player.emit('error', { severity: 2 });
    await h.clock.advance(1000);
    assert.equal(h.player.loads.length, 2);
    assert.deepEqual(during, [1], 'nothing is selected before the load is over');
    assert.deepEqual(playing(h), [1, 90], JSON.stringify(flags));
    assert.equal(audioView(h).items[1].checked, true);
    h.player.emit('error', { severity: 2 });
    await h.clock.advance(3000);
    assert.deepEqual([h.player.loads.length, playing(h)], [3, [1, 90]]);
  }
});

test('an audio row chosen while a reload is loading is not taken: the load ends on its own audio and nothing is saved', async t => {
  const h = await audioHarness(t);
  await h.playback.start();
  const ja = idOf(h, '日文'), during = [];
  h.player.loadHandler = async () => {
    h.playback.chooseAudio(ja);
    during.push([h.player.audioSelections.length, h.storage.getItem(TKEY), preferred(h).length]);
  };
  h.player.emit('error', { severity: 2 });
  await h.clock.advance(1000);
  assert.equal(h.player.loads.length, 2);
  assert.deepEqual(during, [[0, null, 0]], 'nothing is selected, saved or told to Shaka');
  assert.deepEqual([playing(h), h.player.audioSelections, h.storage.getItem(TKEY)], [[0, 90], [], null]);
  assert.equal(audioView(h).items[0].checked, true);
  // Once that load has ended the row is taken.
  h.playback.chooseAudio(idOf(h, '日文'));
  assert.deepEqual([playing(h), storedTracks(h.storage)], [[1, 90], { audio: JA_AUDIO }]);
});

test('the audio choice follows a Period change to new track objects, and a role the channel lacks falls back to the language', async t => {
  const h = await audioHarness(t, { flags: { ignoresPreferredAudio: true } });
  await h.playback.start();
  h.playback.chooseAudio(idOf(h, '英文（解說）'));
  // The new Period: the same languages as new objects, and Shaka back on its own.
  avStream(h.player);
  assert.deepEqual(playing(h), [0, 90]);
  h.player.emit('trackschanged');
  assert.deepEqual(playing(h), [2, 90]);
  assert.equal(audioView(h).items[2].checked, true);
  // The event that announces audio alone does it too.
  avStream(h.player);
  h.player.emit('audiotrackschanged');
  assert.deepEqual(playing(h), [2, 90]);
  // A Period without that role: the language. Without the language: Shaka's own pick, and the choice is kept.
  avStream(h.player, { audio: [audioTrack('ja', { roles: ['alternate'] }), audioTrack('en', { roles: ['main'] })] });
  h.player.emit('trackschanged');
  assert.deepEqual(playing(h), [1, 90], 'the English that is there');
  avStream(h.player, { audio: [audioTrack('fr'), audioTrack('ja', { roles: ['alternate'] })] });
  h.playback.chooseAudio(idOf(h, '日文'));
  avStream(h.player, { audio: [audioTrack('fr'), audioTrack('de')] });
  h.player.emit('trackschanged');
  assert.deepEqual(playing(h), [0, 90]);
  assert.deepEqual(storedTracks(h.storage), { audio: JA_AUDIO });
  // A Period with one track has no section, and the choice is kept.
  avStream(h.player, { audio: [audioTrack('ja')] });
  h.player.emit('trackschanged');
  assert.deepEqual(trackEvents(h).at(-1).view, { sections: [] });
});

test('a remembered language the channel lacks leaves its own audio playing and the stored choice as it was', async t => {
  const stored = JSON.stringify({ text: EN, audio: { language: 'fr', role: 'dub' } });
  const h = await prefHarness(t, { audio: DASH_AUDIO(), stored });
  const writes = [];
  const setItem = h.storage.setItem;
  h.storage.setItem = (k, v) => { writes.push(k); setItem(k, v); };
  await h.load();
  h.player.emit('trackschanged'); h.player.emit('audiotrackschanged');
  await h.load();
  assert.deepEqual([playing(h), h.player.audioSelections, writes, h.storage.getItem(TKEY)], [[0, 90], [], [], stored]);
  // Choosing replaces it.
  h.pref.chooseAudio(idOf(h, '日文'));
  assert.deepEqual(storedTracks(h.storage), { text: EN, audio: JA_AUDIO });
});

test('a remembered audio choice means the language and role first, then the language alone', async t => {
  const cases = [[{ language: 'en', role: 'commentary' }, 2], [{ language: 'en', role: 'main' }, 0], [{ language: 'ja', role: 'main' }, 1],
    [{ language: 'en', role: '' }, 0], [{ language: 'EN', role: 'COMMENTARY' }, 2], [{ language: 'ja-JP', role: '' }, 1]];
  for (const [audio, index] of cases) {
    const h = await prefHarness(t, { audio: DASH_AUDIO(), stored: JSON.stringify({ audio }), flags: { ignoresPreferredAudio: true } });
    await h.load();
    assert.equal(playing(h)[0], index, JSON.stringify(audio));
  }
  // HLS has no roles: a role remembered from DASH finds the language.
  const hls = await prefHarness(t, { stored: JSON.stringify({ audio: { language: 'en', role: 'commentary' } }), audio: [audioTrack('ja'), audioTrack('en')], flags: { ignoresPreferredAudio: true } });
  await hls.load();
  assert.equal(playing(hls)[0], 1);
  // Two tracks that are the same to the choice: the one that plays stays, and a menu pick of the other holds.
  const twins = await prefHarness(t, { audio: [audioTrack('ja'), audioTrack('ja', { channelsCount: 6 })] });
  await twins.load();
  twins.pref.chooseAudio(audioView(twins).items[1].id);
  assert.equal(playing(twins)[0], 1);
  twins.player.emit('trackschanged'); twins.player.emit('audiotrackschanged');
  assert.deepEqual([playing(twins)[0], twins.player.audioSelections], [1, [1]]);
});

test('the Quality preference and the audio choice both hold, in every order', async t => {
  const qualityOf = h => h.player.abrEnabled;
  for (const flags of [{}, { audioResetsHeight: true }]) {
    const label = JSON.stringify(flags);
    // Pin, then audio; then another height; then automatic.
    const h = await audioHarness(t, { flags });
    await h.playback.start();
    h.playback.chooseQuality(54);
    h.playback.chooseAudio(idOf(h, '日文'));
    assert.deepEqual([playing(h), qualityOf(h)], [[1, 54], false], label);
    h.playback.chooseQuality(90);
    assert.deepEqual([playing(h), qualityOf(h)], [[1, 90], false], label);
    h.playback.chooseAudio(idOf(h, '英文（解說）'));
    assert.deepEqual([playing(h), qualityOf(h)], [[2, 90], false], label);
    h.playback.chooseQuality(null);
    assert.deepEqual([playing(h)[0], qualityOf(h)], [2, true], label);
    // Audio, then quality.
    const g = await audioHarness(t, { flags });
    await g.playback.start();
    g.playback.chooseAudio(idOf(g, '日文'));
    g.playback.chooseQuality(54);
    assert.deepEqual([playing(g), qualityOf(g)], [[1, 54], false], label);
    // Both stored: the first load, a recovery, and a Period change keep both,
    // also when the audio is corrected after a load and that drops the height.
    for (const honours of [{}, { ignoresPreferredAudio: true }]) for (const pinned of [54, 90]) {
      const name = label + JSON.stringify(honours) + pinned;
      const r = await audioHarness(t, { stored: JSON.stringify({ audio: JA_AUDIO }), pinned, flags: { ...flags, ...honours } });
      await r.playback.start();
      assert.deepEqual([playing(r), qualityOf(r)], [[1, pinned], false], name);
      r.player.emit('error', { severity: 2 });
      await r.clock.advance(1000);
      assert.deepEqual([r.player.loads.length, playing(r), qualityOf(r)], [2, [1, pinned], false], name);
      avStream(r.player, { audio: DASH_AUDIO() });
      r.player.emit('trackschanged');
      assert.deepEqual(playing(r), [1, pinned], name);
    }
  }
});

test('with a height pinned, two codecs of one audio are two choices: the load keeps the stream\'s own, and a choice stays', async t => {
  const audio = () => [audioTrack('en', { roles: ['main'], channelsCount: 2, codecs: 'mp4a.40.2', primary: true }),
    audioTrack('en', { roles: ['main'], channelsCount: 2, codecs: 'ec-3' })];
  for (const pinned of [undefined, 90]) {
    const h = await audioHarness(t, { audio: audio(), pinned });
    await h.playback.start();
    assert.deepEqual(playing(h), [0, 90], `the load, pinned ${pinned}`);
    h.playback.chooseAudio(idOf(h, '英文（Dolby Digital Plus）'));
    assert.deepEqual(playing(h), [1, 90]);
    h.playback.chooseAudio(idOf(h, '英文（AAC）'));
    assert.deepEqual(playing(h), [0, 90]);
    assert.deepEqual(audioView(h).items.map(i => i.checked), [true, false]);
  }
});

test('a load that ends corrects the audio, then the height, and the text last', async t => {
  const h = await audioHarness(t, { stored: JSON.stringify({ audio: JA_AUDIO }), pinned: 54, text: subtitleTracks(), flags: { ignoresPreferredAudio: true } });
  const order = [];
  for (const [method, what] of [['selectAudioTrack', 'audio'], ['selectVariantTrack', 'height'], ['selectTextTrack', 'text']]) {
    const real = h.player[method].bind(h.player);
    h.player[method] = (...args) => { order.push(what); return real(...args); };
  }
  await h.playback.start();
  assert.deepEqual([...new Set(order)], ['audio', 'height', 'text']);
  order.length = 0;
  h.player.emit('error', { severity: 2 });
  await h.clock.advance(1000);
  assert.deepEqual([...new Set(order)], ['audio', 'height', 'text']);
});

test('the audio choice survives a reload on a storage that throws, or none, and tracks that cannot be read leave the text menu alone', async t => {
  const broken = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('full'); }, removeItem() { throw new Error('blocked'); } };
  for (const storage of [broken, null]) {
    const h = await audioHarness(t, { storage, flags: { ignoresPreferredAudio: true } });
    await h.playback.start();
    h.playback.chooseAudio(idOf(h, '日文'));
    h.player.emit('error', { severity: 2 });
    await h.clock.advance(1000);
    assert.deepEqual(playing(h), [1, 90]);
  }
  const h = await audioHarness(t, { text: subtitleTracks() });
  await h.playback.start();
  h.player.audioError = new Error('no manifest');
  h.player.emit('trackschanged');
  assert.deepEqual(trackEvents(h).at(-1).view.sections.map(s => s.key), ['text']);
  h.playback.chooseAudio('x');
  h.player.audioError = null;
  const count = trackEvents(h).length;
  h.player.emit('variantchanged');
  h.player.emit('audiotrackschanged');
  assert.equal(trackEvents(h).length, count + 2, 'a change of variant or of audio publishes the menu');
  await h.playback.dispose();
  h.player.emit('variantchanged'); h.player.emit('audiotrackschanged');
  assert.equal(trackEvents(h).length, count + 2);
});

// ── The page: the tracks button and menu, and the C key ─────────────────────
const tracksView = items => ({ sections: [{ key: 'text', title: '字幕', items }] });
const SUBS = [{ label: '關閉', id: null, checked: true }, { label: '英文', id: 10, checked: false }, { label: '日文', id: 12, checked: false }];
const rowsOf = pg => pg.el('trk-menu').querySelectorAll('.qi');
const trackPage = async (t, more) => {
  const pg = await pageHarness(t, more);
  pg.playback.emit({ type: 'tracks', view: tracksView(SUBS) });
  return pg;
};
const isOpen = (pg, id) => pg.el(id).classList.contains('open');

test('the tracks button is there only while the stream has a track to choose, and the menu lists 關閉 and the tracks with the current one checked', async t => {
  const pg = await pageHarness(t);
  const wrap = pg.el('trk-wrap'), button = pg.el('trk-btn');
  assert.equal(wrap.style.display, 'none', 'hidden before any track is known');
  pg.playback.emit({ type: 'tracks', view: { sections: [] } });
  assert.equal(wrap.style.display, 'none');
  pg.playback.emit({ type: 'tracks', view: tracksView(SUBS) });
  assert.equal(wrap.style.display, '');
  assert.deepEqual([button.getAttribute('aria-haspopup'), button.getAttribute('aria-expanded')], ['menu', 'false']);
  assert.equal(pg.el('trk-menu').getAttribute('role'), 'menu');
  const rows = rowsOf(pg);
  assert.deepEqual(rows.map(r => r.firstElementChild.textContent), ['關閉', '英文', '日文']);
  assert.deepEqual(rows.map(r => r.getAttribute('role')), Array(3).fill('menuitemradio'));
  assert.deepEqual(rows.map(r => r.getAttribute('aria-checked')), ['true', 'false', 'false']);
  assert.deepEqual(rows.map(r => r.classList.contains('active')), [true, false, false]);
  assert.deepEqual(rows.map(r => r.tabIndex), [0, -1, -1]);
  // The section has its title, and its rows are in a group of that name.
  const group = pg.el('trk-menu').children[0];
  assert.deepEqual([group.getAttribute('role'), group.getAttribute('aria-label')], ['group', '字幕']);
  // Choosing another track checks it.
  pg.playback.emit({ type: 'tracks', view: tracksView(SUBS.map(i => ({ ...i, checked: i.id === 12 }))) });
  assert.deepEqual(rowsOf(pg).map(r => r.getAttribute('aria-checked')), ['false', 'false', 'true']);
  assert.equal(rowsOf(pg)[2], rows[2], 'the same buttons, so the focus is not lost');
  // The names are the origin's words: shown as text, never as markup.
  pg.playback.emit({ type: 'tracks', view: tracksView([SUBS[0], { label: '<img src=x onerror=alert(1)>', id: 3, checked: false }]) });
  assert.equal(rowsOf(pg)[1].firstElementChild.textContent, '<img src=x onerror=alert(1)>');
  assert.equal(rowsOf(pg)[1].children.length, 2);
  assert.equal(rowsOf(pg)[1].firstElementChild.children.length, 0, 'no element came out of the name');
  // Gone again: the button goes, and with a channel that has none nothing was ever there.
  pg.playback.emit({ type: 'tracks', view: { sections: [] } });
  assert.equal(wrap.style.display, 'none');
});

test('choosing a row asks playback for that track or for off, closes the menu, and puts the focus back on the button', async t => {
  const pg = await trackPage(t), button = pg.el('trk-btn');
  for (const [index, id] of [[1, 10], [0, null], [2, 12]]) {
    pg.fire(button, 'click');
    assert.equal(isOpen(pg, 'trk-menu'), true);
    assert.equal(button.getAttribute('aria-expanded'), 'true');
    assert.equal(pg.el('trk-menu').getAttribute('aria-hidden'), 'false');
    pg.fire(rowsOf(pg)[index], 'click');
    assert.deepEqual(pg.playback.calls.filter(c => c[0] === 'chooseText').at(-1), ['chooseText', id]);
    assert.deepEqual([isOpen(pg, 'trk-menu'), button.getAttribute('aria-expanded'), pg.el('trk-menu').getAttribute('aria-hidden'), pg.document.activeElement], [false, 'false', 'true', button]);
  }
  assert.equal(pg.playback.calls.filter(c => c[0] === 'chooseText').length, 3);
});

// menufit.mjs: where an open popup menu moves to stay on screen.
test('the menu fit rules: scroll inside a short screen, shift sideways on a narrow one', async t => {
  const { fitInViewport } = await menufitModule;
  const box = (left, top, right, bottom) => ({ left, top, right, bottom });
  const fit = (rect, w, h) => fitInViewport(rect, { width: w, height: h }, 4);
  // [rect, viewport w, h, expected]
  const table = [
    [box(917, 387, 1143, 661), 1280, 720, { maxHeight: null, shiftX: 0 }, 'a desktop menu that fits stays put'],
    [box(4, 4, 200, 300), 400, 400, { maxHeight: null, shiftX: 0 }, 'exactly the margin is inside'],
    [box(481, -2, 707, 331), 844, 390, { maxHeight: 327, shiftX: 0 }, 'the top above the screen: its height ends at the margin'],
    [box(481, 3, 707, 331), 844, 390, { maxHeight: 327, shiftX: 0 }, 'less than the margin from the top'],
    [box(-9, 171, 217, 505), 320, 568, { maxHeight: null, shiftX: 13 }, 'the left edge off the screen moves right'],
    [box(100, 100, 330, 300), 320, 568, { maxHeight: null, shiftX: -14 }, 'the right edge off the screen moves left'],
    [box(-9, -20, 217, 100), 320, 568, { maxHeight: 96, shiftX: 13 }, 'both at once'],
    [box(-30, 100, 400, 300), 320, 568, { maxHeight: null, shiftX: 34 }, 'wider than the screen: the left edge stays in sight'],
    [box(50, -50, 100, 2), 320, 568, { maxHeight: 0, shiftX: 0 }, 'a bottom edge at the margin leaves no height, never a negative one'],
  ];
  for (const [rect, w, h, want, why] of table) assert.deepEqual(fit(rect, w, h), want, why);
});

test('opening a menu on a short, narrow screen keeps it inside: a height limit and a sideways shift, cleared when it fits', async t => {
  const pg = await trackPage(t), menu = pg.el('trk-menu'), button = pg.el('trk-btn');
  pg.playback.emit({ type: 'tracks', view: tracksView(SUBS.map(i => ({ ...i, checked: i.id === 10 }))) });
  Object.assign(pg.window, { innerWidth: 320, innerHeight: 390 });
  menu.rect = { left: -9, top: -3, right: 217, bottom: 331, width: 226, height: 334 };
  pg.fire(button, 'click');
  assert.deepEqual([menu.style.maxHeight, menu.style.right], ['327px', '-13px']);
  // Closing and opening where it fits leaves no trace of the last fit.
  pg.fire(button, 'click');
  menu.rect = { left: 50, top: 100, right: 276, bottom: 331, width: 226, height: 231 };
  pg.fire(button, 'click');
  assert.deepEqual([menu.style.maxHeight, menu.style.right], ['', '']);
  // The screen turning while it is open fits it again.
  Object.assign(pg.window, { innerWidth: 250 });
  pg.fire(pg.window, 'resize');
  assert.deepEqual([menu.style.maxHeight, menu.style.right], ['', '30px']);
});

test('a menu is measured at rest: the entrance animation is off while it opens, not on a resize', async t => {
  const pg = await trackPage(t), menu = pg.el('trk-menu'), button = pg.el('trk-btn');
  pg.playback.emit({ type: 'tracks', view: tracksView(SUBS.map(i => ({ ...i, checked: i.id === 10 }))) });
  const seen = [];
  Object.defineProperty(menu, 'rect', { get() { seen.push(menu.style.animation); return { left: 50, top: 100, right: 276, bottom: 331, width: 226, height: 231 }; } });
  pg.fire(button, 'click');
  assert.ok(seen.length > 0 && seen.every(a => a === 'none'), `measured with ${seen}`);
  assert.equal(menu.style.animation, '', 'the stylesheet animation runs after the fit');
  seen.length = 0;
  pg.fire(pg.window, 'resize');
  assert.ok(seen.length > 0 && seen.every(a => a === ''), 'an open menu does not restart its entrance on a resize');
});

test('the channel title carries `loaded` once its name replaces the loading text', async t => {
  const pg = await pageHarness(t, { real: true, deferStart: true, health: { title: 'Channel One', running: true, manifest_url: '/v1/channels/c1/manifest.mpd', drm: { playready: false, widevine: false } } });
  assert.equal(pg.el('channel-title').classList.contains('loaded'), false);
  await pg.start();
  assert.equal(pg.el('channel-title').textContent, 'Channel One');
  assert.equal(pg.el('channel-title').classList.contains('loaded'), true);
});

test('the tracks menu moves its focus with the arrow keys and wraps, and Escape and Tab close it', async t => {
  const pg = await trackPage(t), menu = pg.el('trk-menu'), button = pg.el('trk-btn');
  pg.playback.emit({ type: 'tracks', view: tracksView(SUBS.map(i => ({ ...i, checked: i.id === 10 }))) });
  const at = () => rowsOf(pg).indexOf(pg.document.activeElement);
  const key = (name, target = pg.document.activeElement) => pg.fire(target, 'keydown', keydown(name));
  assert.equal(pg.fire(button, 'keydown', keydown('ArrowDown')).defaultPrevented, true);
  assert.equal(isOpen(pg, 'trk-menu'), true);
  pg.runFrames();
  assert.equal(at(), 1, 'the checked row');
  key('ArrowDown'); assert.equal(at(), 2);
  key('ArrowDown'); assert.equal(at(), 0);
  key('ArrowUp'); assert.equal(at(), 2);
  key('Home'); assert.equal(at(), 0);
  key('End'); assert.equal(at(), 2);
  key('Escape');
  assert.deepEqual([isOpen(pg, 'trk-menu'), pg.document.activeElement], [false, button]);
  for (const open of ['Enter', 'ArrowUp']) {
    pg.fire(button, 'keydown', keydown(open));
    assert.equal(isOpen(pg, 'trk-menu'), true, open);
    pg.fire(button, 'keydown', keydown('Escape'));
    assert.equal(isOpen(pg, 'trk-menu'), false, open);
  }
  pg.fire(button, 'keydown', keydown('Enter')); pg.runFrames();
  const row = pg.document.activeElement;
  const tab = key('Tab');
  assert.deepEqual([isOpen(pg, 'trk-menu'), tab.defaultPrevented, pg.document.activeElement], [false, false, row]);
  // Space opens it for a viewer who walked to the button with Tab, and not after a mouse click.
  for (const tabbed of [false, true]) {
    const p = await trackPage(t);
    if (tabbed) p.fire(p.el('wrap'), 'keydown', keydown('Tab'));
    p.fire('trk-btn', 'keydown', keydown(' '));
    assert.equal(isOpen(p, 'trk-menu'), tabbed);
  }
  // A row is chosen with Space however the menu was opened.
  const p = await trackPage(t);
  p.fire('trk-btn', 'click');
  const space = p.fire(rowsOf(p)[1], 'keydown', keydown(' '));
  assert.equal(space.defaultPrevented, false);
  assert.deepEqual(p.playback.calls.filter(c => ['toggle', 'play', 'toggleText'].includes(c[0])), []);
});

test('the quality menu and the tracks menu are never open together, and a click anywhere else closes either', async t => {
  const pg = await trackPage(t);
  pg.fire('qual-btn', 'click');
  assert.deepEqual([isOpen(pg, 'qual-menu'), isOpen(pg, 'trk-menu')], [true, false]);
  pg.fire('trk-btn', 'click');
  assert.deepEqual([isOpen(pg, 'qual-menu'), isOpen(pg, 'trk-menu')], [false, true]);
  assert.equal(pg.el('qual-btn').getAttribute('aria-expanded'), 'false');
  pg.fire('qual-btn', 'keydown', keydown('Enter'));
  assert.deepEqual([isOpen(pg, 'qual-menu'), isOpen(pg, 'trk-menu')], [true, false]);
  assert.equal(pg.el('trk-btn').getAttribute('aria-expanded'), 'false');
  pg.fire('trk-btn', 'keydown', keydown('ArrowDown'));
  assert.deepEqual([isOpen(pg, 'qual-menu'), isOpen(pg, 'trk-menu')], [false, true]);
  // A click inside the menu is not a click outside it.
  pg.fire(pg.el('trk-menu'), 'click');
  assert.equal(isOpen(pg, 'trk-menu'), true);
  pg.fire(pg.document, 'click');
  assert.equal(isOpen(pg, 'trk-menu'), false);
  // Escape from anywhere closes whichever is open.
  pg.fire('trk-btn', 'click');
  pg.fire(pg.el('wrap'), 'keydown', keydown('Escape'));
  assert.equal(isOpen(pg, 'trk-menu'), false);
  // A recovery closes it too.
  pg.fire('trk-btn', 'click');
  pg.playback.emit({ type: 'recovering' });
  assert.equal(isOpen(pg, 'trk-menu'), false);
});

test('an open tracks menu keeps the controls, closing it starts the 3 seconds again, and a click on the video only closes it', async t => {
  const pg = await playingPage(t);
  pg.playback.emit({ type: 'tracks', view: tracksView(SUBS) });
  pg.el('wrap').clientWidth = 1000;
  pg.fire('trk-btn', 'click');
  pg.mouseMove();
  await pg.clock.advance(10000);
  assert.deepEqual(pg.look(), SHOWN);
  pg.fire(pg.document, 'click');
  await pg.clock.advance(2999);
  assert.deepEqual(pg.look(), SHOWN);
  await pg.clock.advance(1);
  assert.deepEqual(pg.look(), HIDDEN);
  pg.mouseMove();
  pg.fire('trk-btn', 'click');
  pg.fire(pg.video, 'click', { clientX: 900 });
  await pg.clock.advance(5000);
  assert.equal(isOpen(pg, 'trk-menu'), false);
  assert.deepEqual([presses(pg), pg.playback.seeks()], [0, []]);
});

test('tracks that go away close an open menu and take the button with them; the same ones coming back keep the focus in the menu', async t => {
  const pg = await trackPage(t), button = pg.el('trk-btn');
  pg.fire(button, 'click');
  pg.fire(button, 'keydown', keydown('ArrowDown')); pg.runFrames();
  assert.ok(rowsOf(pg).includes(pg.document.activeElement));
  // Another list in the open menu: rows rebuilt, the focus goes back inside it.
  pg.playback.emit({ type: 'tracks', view: tracksView([SUBS[0], { label: '法文', id: 20, checked: false }]) });
  assert.equal(isOpen(pg, 'trk-menu'), true);
  assert.ok(rowsOf(pg).includes(pg.document.activeElement), 'the focus is on a row of the new list');
  // The Period has no subtitles: the menu closes, the button goes, and the focus is not left on it.
  pg.playback.emit({ type: 'tracks', view: { sections: [] } });
  assert.deepEqual([isOpen(pg, 'trk-menu'), pg.el('trk-wrap').style.display, button.getAttribute('aria-expanded')], [false, 'none', 'false']);
  assert.equal(pg.document.activeElement, pg.el('qual-btn'));
  // Without the focus in the menu, the focus is not touched.
  pg.playback.emit({ type: 'tracks', view: tracksView(SUBS) });
  pg.el('btn-fs').focus();
  pg.playback.emit({ type: 'tracks', view: { sections: [] } });
  assert.equal(pg.document.activeElement, pg.el('btn-fs'));
});

const AUDIO_ROWS = [{ label: '英文', id: 'a0', checked: true }, { label: '日文', id: 'a1', checked: false }, { label: '英文（解說）', id: 'a2', checked: false }];
const bothView = (text = SUBS, audio = AUDIO_ROWS) => ({ sections: [{ key: 'text', title: '字幕', items: text }, { key: 'audio', title: '音軌', items: audio }] });
const dashAudio = () => [audioTrack('en', { roles: ['main'], active: true }), audioTrack('ja', { roles: ['alternate'] }), audioTrack('en', { roles: ['commentary'] })];

test('the tracks button and the 字幕 and 音軌 sections show for each combination of subtitles and audio tracks', async t => {
  const cases = [[false, 1, false, []], [true, 1, true, ['字幕']], [false, 2, true, ['音軌']], [true, 2, true, ['字幕', '音軌']]];
  for (const [subs, audios, button, sections] of cases) {
    const pg = await pageHarness(t, { real: true, textTracks: () => (subs ? subtitleTracks() : []), audioTracks: () => dashAudio().slice(0, audios) });
    assert.equal(pg.el('trk-wrap').style.display, button ? '' : 'none', `${subs} / ${audios}`);
    assert.deepEqual(pg.el('trk-menu').children.map(g => g.getAttribute('aria-label')), sections);
  }
  const pg = await pageHarness(t, { real: true, textTracks: subtitleTracks, audioTracks: dashAudio });
  assert.deepEqual(rowsOf(pg).map(r => r.firstElementChild.textContent), ['關閉', '英文', '日文', '繁體中文（強制）', '英文', '日文', '英文（解說）']);
  assert.deepEqual(rowsOf(pg).map(r => r.getAttribute('aria-checked')), ['true', 'false', 'false', 'false', 'true', 'false', 'false']);
});

test('each section is a radio group of its own, with the group named by its title and one row checked in each', async t => {
  const pg = await trackPage(t);
  pg.playback.emit({ type: 'tracks', view: bothView() });
  const groups = pg.el('trk-menu').children;
  assert.deepEqual(groups.map(g => [g.getAttribute('role'), g.getAttribute('aria-label')]), [['group', '字幕'], ['group', '音軌']]);
  assert.deepEqual(groups.map(g => g.querySelectorAll('.qi').map(r => r.getAttribute('role'))), [Array(3).fill('menuitemradio'), Array(3).fill('menuitemradio')]);
  assert.deepEqual(groups.map(g => g.querySelectorAll('.qi').filter(r => r.getAttribute('aria-checked') === 'true').length), [1, 1]);
  // The title is seen, not read twice.
  assert.deepEqual(groups.map(g => [g.children[0].textContent, g.children[0].getAttribute('aria-hidden')]), [['字幕', 'true'], ['音軌', 'true']]);
  // One tab stop in the menu, on the first checked row.
  assert.deepEqual(rowsOf(pg).map(r => r.tabIndex), [0, -1, -1, -1, -1, -1]);
});

test('the keys walk through both sections in order, wrapping, and Home and End go to the first and the last row', async t => {
  const pg = await trackPage(t), button = pg.el('trk-btn');
  pg.playback.emit({ type: 'tracks', view: bothView() });
  const names = () => rowsOf(pg).indexOf(pg.document.activeElement);
  const key = name => pg.fire(pg.document.activeElement, 'keydown', keydown(name));
  pg.fire(button, 'keydown', keydown('ArrowDown')); pg.runFrames();
  assert.equal(names(), 0);
  for (const expected of [1, 2, 3, 4, 5, 0]) { key('ArrowDown'); assert.equal(names(), expected); }
  key('ArrowUp'); assert.equal(names(), 5);
  key('End'); assert.equal(names(), 5);
  key('ArrowUp'); key('ArrowUp'); key('ArrowUp'); assert.equal(names(), 2);
  key('ArrowDown'); assert.equal(names(), 3, 'across the border of the sections');
  key('Home'); assert.equal(names(), 0);
  key('Escape');
  assert.deepEqual([isOpen(pg, 'trk-menu'), pg.document.activeElement], [false, button]);
});

test('choosing an audio row asks playback for that track by its key, and the menu closes and gives the focus back like for a subtitle row', async t => {
  const pg = await trackPage(t), button = pg.el('trk-btn');
  pg.playback.emit({ type: 'tracks', view: bothView() });
  for (const [index, call] of [[4, ['chooseAudio', 'a1']], [3, ['chooseAudio', 'a0']], [1, ['chooseText', 10]]]) {
    pg.fire(button, 'click');
    pg.fire(rowsOf(pg)[index], 'click');
    assert.deepEqual(pg.playback.calls.filter(c => c[0] === call[0]).at(-1), call);
    assert.deepEqual([isOpen(pg, 'trk-menu'), button.getAttribute('aria-expanded'), pg.document.activeElement], [false, 'false', button]);
  }
  assert.equal(pg.playback.calls.filter(c => c[0] === 'chooseAudio').length, 2);
  // Space on an audio row is the row's, as on a subtitle row.
  pg.fire(button, 'click');
  assert.equal(pg.fire(rowsOf(pg)[5], 'keydown', keydown(' ')).defaultPrevented, false);
});

test('on the real playback an audio row switches the audio, and the checked row follows what Shaka reports', async t => {
  const pg = await pageHarness(t, { real: true, textTracks: subtitleTracks, audioTracks: dashAudio });
  const checked = () => rowsOf(pg).slice(4).map(r => r.getAttribute('aria-checked'));
  assert.deepEqual(checked(), ['true', 'false', 'false']);
  pg.fire('trk-btn', 'click');
  pg.fire(rowsOf(pg)[5], 'click');
  assert.deepEqual(pg.shakaPlayer.audioSelections, [1]);
  assert.deepEqual(checked(), ['false', 'true', 'false']);
  assert.deepEqual(JSON.parse(pg.storage.getItem(TKEY)), { audio: { language: 'ja', role: 'alternate' } });
  // Where nothing is remembered Shaka moves the audio by itself (a Period change): the check follows it.
  const free = await pageHarness(t, { real: true, audioTracks: dashAudio });
  const freeChecked = () => rowsOf(free).map(r => r.getAttribute('aria-checked'));
  free.shakaPlayer.audioTracks.forEach((a, i) => { a.active = i === 2; });
  free.shakaPlayer.emit('audiotrackschanged');
  assert.deepEqual(freeChecked(), ['false', 'false', 'true']);
  free.shakaPlayer.audioTracks.forEach((a, i) => { a.active = i === 0; });
  free.shakaPlayer.emit('variantchanged');
  assert.deepEqual(freeChecked(), ['true', 'false', 'false']);
  // The subtitle choice and C are as before.
  pg.fire(pg.el('wrap'), 'keydown', keydown('c'));
  assert.equal(pg.shakaPlayer.textTracks.find(x => x.active)?.id, 10);
  assert.equal(pg.el('seek-toast').textContent, '字幕：英文');
});

test('a track list that changes under the open menu rebuilds it and keeps the focus in the section it was in', async t => {
  const pg = await trackPage(t), button = pg.el('trk-btn');
  pg.playback.emit({ type: 'tracks', view: bothView() });
  pg.fire(button, 'click');
  const groupOf = el => pg.el('trk-menu').children.findIndex(g => g.contains(el));
  rowsOf(pg)[5].focus();
  // The same tracks again, another one checked (ABR changes the variant): nothing is rebuilt and the focus stays.
  const before = rowsOf(pg);
  pg.playback.emit({ type: 'tracks', view: bothView(SUBS, AUDIO_ROWS.map(i => ({ ...i, checked: i.id === 'a1' }))) });
  assert.deepEqual(rowsOf(pg).map((r, i) => r === before[i]), Array(6).fill(true));
  assert.equal(pg.document.activeElement, before[5]);
  // New audio tracks (another Period): rebuilt, and the focus is on the checked row of the audio section.
  pg.playback.emit({ type: 'tracks', view: bothView(SUBS, [{ label: '日文', id: 'b0', checked: false }, { label: '法文', id: 'b1', checked: true }]) });
  assert.equal(isOpen(pg, 'trk-menu'), true);
  assert.deepEqual([groupOf(pg.document.activeElement), pg.document.activeElement.firstElementChild.textContent], [1, '法文']);
  // The audio section goes away with the focus in it: the focus goes to the text section.
  rowsOf(pg)[4].focus();
  pg.playback.emit({ type: 'tracks', view: tracksView(SUBS) });
  assert.equal(isOpen(pg, 'trk-menu'), true);
  assert.equal(groupOf(pg.document.activeElement), 0);
  // The subtitles go with the focus in them: the audio is all there is.
  pg.playback.emit({ type: 'tracks', view: bothView() });
  rowsOf(pg)[1].focus();
  pg.playback.emit({ type: 'tracks', view: { sections: [bothView().sections[1]] } });
  assert.deepEqual(rowsOf(pg).map(r => r.firstElementChild.textContent), ['英文', '日文', '英文（解說）']);
  assert.ok(rowsOf(pg).includes(pg.document.activeElement));
  // A 字幕 section comes back ahead of 音軌: the focus stays in 音軌.
  rowsOf(pg)[1].focus();
  pg.playback.emit({ type: 'tracks', view: bothView() });
  assert.deepEqual([groupOf(pg.document.activeElement), pg.document.activeElement.firstElementChild.textContent], [1, '英文']);
  // Without the focus in the menu, new rows do not take it.
  pg.el('btn-fs').focus();
  pg.playback.emit({ type: 'tracks', view: bothView([SUBS[0], { label: '法文', id: 20, checked: false }]) });
  assert.equal(pg.document.activeElement, pg.el('btn-fs'));
  // Nothing left: the menu goes and the focus is not left on it.
  pg.playback.emit({ type: 'tracks', view: { sections: [] } });
  assert.deepEqual([isOpen(pg, 'trk-menu'), pg.el('trk-wrap').style.display], [false, 'none']);
});

test('C asks playback to toggle the subtitles and shows the controls, and leaves the key alone with a modifier, in a text field, or held down', async t => {
  const pg = await keyboardPage(t);
  const toggles = () => pg.playback.calls.filter(c => c[0] === 'toggleText').length;
  const first = pg.press('c');
  assert.deepEqual([first.did, first.prevented, toggles()], [['controls shown'], true, 1]);
  pg.press('C'); assert.equal(toggles(), 2);
  for (const mods of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
    assert.deepEqual(pg.press('c', mods), { did: [], prevented: false });
  }
  assert.deepEqual(pg.press('c', { repeat: true }), { did: [], prevented: true });
  const field = pg.document.createElement('input');
  field.type = 'text';
  assert.deepEqual(pg.press('c', { target: field }), { did: [], prevented: false });
  assert.equal(toggles(), 2);
  // A key the open menu's own handler took is not the player's.
  assert.deepEqual(pg.press('c', { prevented: true }), { did: [], prevented: false });
  // Clicked on a button with the mouse, the key still reaches the player.
  pg.press('c', { target: pg.el('btn-mute') }); assert.equal(toggles(), 3);
});

test('through the page, C on a channel without the remembered language leaves the storage alone, and the next channel with it shows it', async t => {
  const stored = JSON.stringify({ text: { language: 'zh-Hant', role: 'subtitle' }, textOn: { language: 'zh-Hant', role: 'subtitle' } });
  const storage = mapStorage({ [TKEY]: stored });
  const first = await pageHarness(t, { real: true, storage, textTracks: () => [textTrack(10, 'en'), textTrack(12, 'ja')] });
  assert.equal(first.shakaPlayer.textTracks.find(x => x.active), undefined);
  first.fire(first.el('wrap'), 'keydown', keydown('c'));
  assert.equal(first.shakaPlayer.textTracks.find(x => x.active)?.id, 10);
  assert.equal(first.el('seek-toast').textContent, '字幕：英文');
  first.fire(first.el('wrap'), 'keydown', keydown('c'));
  assert.equal(first.shakaPlayer.textTracks.find(x => x.active), undefined);
  assert.equal(storage.getItem(TKEY), stored);
  const second = await pageHarness(t, { real: true, storage, textTracks: () => [textTrack(10, 'en'), textTrack(14, 'zh-HANT')] });
  assert.equal(second.shakaPlayer.textTracks.find(x => x.active)?.id, 14);
});

test('on the real playback, C says so on a channel without subtitles and toggles one with, through the page', async t => {
  const none = await pageHarness(t, { real: true });
  none.fire(none.el('wrap'), 'keydown', keydown('c'));
  assert.equal(none.el('seek-toast').textContent, '此頻道沒有字幕');
  assert.equal(none.el('seek-toast').classList.contains('show'), true);
  assert.equal(none.el('trk-wrap').style.display, 'none', 'nothing of the new control on that channel');
  const some = await pageHarness(t, { real: true, textTracks: subtitleTracks });
  assert.equal(some.el('trk-wrap').style.display, '');
  some.fire(some.el('wrap'), 'keydown', keydown('c'));
  assert.equal(some.shakaPlayer.textTracks.find(t => t.active)?.id, 10);
  assert.equal(some.el('seek-toast').textContent, '字幕：英文');
  assert.deepEqual(rowsOf(some).map(r => r.getAttribute('aria-checked')), ['false', 'true', 'false', 'false']);
  // Through the menu, on a storage that throws: playback still works.
  const broken = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('full'); }, removeItem() {} };
  const pg = await pageHarness(t, { real: true, storage: broken, textTracks: subtitleTracks });
  pg.fire('trk-btn', 'click');
  pg.fire(rowsOf(pg)[2], 'click');
  assert.equal(pg.shakaPlayer.textTracks.find(t => t.active)?.id, 12);
});

test('the cues are lifted above the control bar while it shows, and come down when it hides', async t => {
  const pg = await playingPage(t), wrap = pg.el('wrap');
  const lifted = () => wrap.classList.contains('cues-up');
  assert.equal(lifted(), true, 'the bar shows when the page opens');
  pg.mouseMove();
  await pg.clock.advance(3000);
  assert.deepEqual([pg.look(), lifted()], [HIDDEN, false]);
  pg.mouseMove();
  assert.deepEqual([pg.look(), lifted()], [SHOWN, true]);
  await pg.clock.advance(3000);
  assert.equal(lifted(), false);
  pg.playback.emit({ type: 'pause' });
  assert.equal(lifted(), true);
  // The rule that moves them is Chrome's, on the text track container of the video.
  const css = pageCSS();
  assert.match(css, /#video::-webkit-media-text-track-container \{[^}]*transform: translateY\(calc\(-1 \* var\(--cue-lift\)\)\);/);
  assert.match(css, /#wrap\.cues-up \{ --cue-lift: \d+px; \}/);
});


// ── Messages for keys that had none, and where a message appears ────────────
// What the message line shows right now: its text, whether it is up, and the
// half of the video it is in (-1 left, +1 right, 0 the centre).
const toastOf = pg => {
  const toast = pg.el('seek-toast');
  const side = toast.classList.contains('at-left') ? -1 : toast.classList.contains('at-right') ? 1 : 0;
  return { text: toast.textContent, up: toast.classList.contains('show'), side };
};

test('the messages of the controls, as pure functions', async () => {
  const c = await controlsModule;
  assert.deepEqual([true, false].map(c.muteMessage), ['靜音', '取消靜音']);
  assert.deepEqual([0, 3, 9].map(c.seekToMessage), ['跳到 0%', '跳到 30%', '跳到 90%']);
  assert.deepEqual([-10, -60, -30].map(c.seekMessage), [
    { text: '倒退 10 秒', side: -1 }, { text: '倒退 60 秒', side: -1 }, { text: '倒退 30 秒', side: -1 }]);
  assert.deepEqual([10, 60, 20].map(c.seekMessage), [
    { text: '快轉 10 秒', side: 1 }, { text: '快轉 60 秒', side: 1 }, { text: '快轉 20 秒', side: 1 }]);
  assert.equal(c.fullscreenRefused(), '無法進入全螢幕');
});

test('M says 靜音 when it mutes and 取消靜音 when it unmutes, in the centre; the button says nothing', async t => {
  const pg = await keyboardPage(t);
  pg.press('m');
  assert.deepEqual(toastOf(pg), { text: '靜音', up: true, side: 0 });
  pg.press('m');
  assert.deepEqual(toastOf(pg), { text: '取消靜音', up: true, side: 0 });
  // The mouse on the button: the button itself changes, no message.
  pg.el('seek-toast').classList.remove('show');
  pg.fire('btn-mute', 'click');
  assert.equal(pg.video.muted, true);
  assert.equal(toastOf(pg).up, false);
  pg.fire('btn-mute', 'click');
  assert.equal(toastOf(pg).up, false);
});

test('a digit key says where it jumped, and says nothing when the jump did not happen', async t => {
  const pg = await keyboardPage(t);
  pg.press('3');
  assert.deepEqual(pg.playback.seeks(), [60]);
  assert.deepEqual(toastOf(pg), { text: '跳到 30%', up: true, side: 0 });
  pg.press('0');
  assert.deepEqual(toastOf(pg), { text: '跳到 0%', up: true, side: 0 });
  pg.press('9');
  assert.equal(toastOf(pg).text, '跳到 90%');
  // A live channel whose range cannot be read: no seek, no message.
  const live = await keyboardPage(t, { live: true });
  live.shakaPlayer.seekRange = () => { throw new Error('no range'); };
  live.press('3');
  assert.deepEqual([live.playback.seeks(), toastOf(live).up], [[], false]);
});

test('fullscreen that cannot be entered says so; entering and leaving say nothing', async t => {
  const refusals = {
    'a rejected request': pg => { pg.el('wrap').requestFullscreen = () => Promise.reject(new Error('denied')); },
    'no fullscreen API at all': () => {},
    'a webkit request that throws': pg => { pg.el('wrap').webkitRequestFullscreen = () => { throw new Error('denied'); }; },
    'the iPhone video player that throws': pg => { pg.video.webkitEnterFullscreen = () => { throw new Error('not ready'); }; },
  };
  for (const [name, set] of Object.entries(refusals)) {
    const pg = await keyboardPage(t);
    delete pg.el('wrap').requestFullscreen;
    set(pg);
    pg.press('f');
    await pg.settle();
    assert.deepEqual(toastOf(pg), { text: '無法進入全螢幕', up: true, side: 0 }, name);
    // The button asks the same way.
    pg.el('seek-toast').classList.remove('show');
    pg.fire('btn-fs', 'click');
    await pg.settle();
    assert.equal(toastOf(pg).text, '無法進入全螢幕', name);
  }
  // An accepted request, and a way out, show nothing.
  const pg = await keyboardPage(t), asked = [];
  pg.el('wrap').requestFullscreen = async () => { asked.push('enter'); };
  pg.document.exitFullscreen = async () => { asked.push('leave'); };
  pg.press('f'); await pg.settle();
  pg.document.fullscreenElement = pg.el('wrap');
  pg.press('f'); await pg.settle();
  assert.deepEqual([asked, toastOf(pg).up], [['enter', 'leave'], false]);
  // A leave that is refused stays as it was: no message.
  pg.document.exitFullscreen = () => Promise.reject(new Error('no'));
  pg.press('f'); await pg.settle();
  assert.equal(toastOf(pg).up, false);
});

test('a seek message is on the side it refers to, centred in that half; the others stay in the centre', async t => {
  const pg = await pageHarness(t), wrap = pg.el('wrap'), video = pg.video;
  wrap.clientWidth = 1000; video.paused = false; video.currentTime = 100; video.duration = 600;
  pg.playback.emit({ type: 'state', state: { ...LOADING, ready: true } });
  const dbl = async x => {
    pg.fire('wrap', 'pointerdown', { pointerType: 'touch' }); pg.fire(video, 'click', { clientX: x });
    await pg.clock.advance(100);
    pg.fire('wrap', 'pointerdown', { pointerType: 'touch' }); pg.fire(video, 'click', { clientX: x });
    const seen = toastOf(pg);
    await pg.clock.advance(5000);
    return seen;
  };
  assert.deepEqual(await dbl(200), { text: '倒退 10 秒', up: true, side: -1 });
  assert.deepEqual(await dbl(800), { text: '快轉 10 秒', up: true, side: 1 });
  // A run of taps keeps adding up, on its side.
  pg.fire('wrap', 'pointerdown', { pointerType: 'touch' }); pg.fire(video, 'click', { clientX: 900 });
  await pg.clock.advance(100);
  pg.fire('wrap', 'pointerdown', { pointerType: 'touch' }); pg.fire(video, 'click', { clientX: 900 });
  await pg.clock.advance(100);
  pg.fire('wrap', 'pointerdown', { pointerType: 'touch' }); pg.fire(video, 'click', { clientX: 900 });
  assert.deepEqual(toastOf(pg), { text: '快轉 20 秒', up: true, side: 1 });
  await pg.clock.advance(5000);
  // The arrow keys the same.
  const key = (k, mods) => { pg.fire(wrap, 'keydown', keydown(k, mods)); return toastOf(pg); };
  assert.deepEqual(key('ArrowLeft'), { text: '倒退 10 秒', up: true, side: -1 });
  assert.deepEqual(key('ArrowRight'), { text: '快轉 10 秒', up: true, side: 1 });
  assert.deepEqual(key('ArrowLeft', { shiftKey: true }), { text: '倒退 60 秒', up: true, side: -1 });
  // The buttons are keys too.
  pg.fire('btn-back', 'click');
  assert.deepEqual(toastOf(pg), { text: '倒退 10 秒', up: true, side: -1 });
  // Everything else: the centre, and after a side message the side is gone.
  assert.deepEqual(key('ArrowUp'), { text: '音量 100%', up: true, side: 0 });
  assert.equal(key('m').side, 0);
  assert.deepEqual(key('5'), { text: '跳到 50%', up: true, side: 0 });
  key('ArrowRight');
  pg.playback.did.toggle = 'played';
  pg.fire('btn-play', 'click'); await pg.settle();
  assert.equal(pg.el('seek-toast').classList.contains('icon'), true);
  assert.equal(toastOf(pg).side, 0, 'the play and pause icon is in the centre');
});

test('the message line is placed by its side class: 25% and 75% of the video, centred on that point', () => {
  const css = pageCSS();
  assert.match(css, /#seek-toast\.at-left \{ left: 25%; transform: translateX\(-50%\); \}/);
  assert.match(css, /#seek-toast\.at-right \{ left: 75%; transform: translateX\(-50%\); \}/);
  // It is an absolute child of the flex row that spans the video's width.
  assert.match(cssRule(css, '#seek-toast'), /position: absolute;/);
  assert.match(cssRule(css, '#center'), /position: relative;/);
});


// ── The ended state ─────────────────────────────────────────────────────────
test('the play button is named for its face', async () => {
  const { faceName } = await controlsModule;
  assert.deepEqual(['play', 'pause', 'replay'].map(faceName), ['播放', '暫停', '重播']);
});

// A page whose video has just played to its end, as a browser reports it: the
// position at the end, paused, `ended`, then the pause and ended events, with
// the states playback publishes for them.
async function endedPage(t) {
  const pg = await keyboardPage(t);
  const video = pg.video;
  pg.show = face => pg.playback.emit({ type: 'state', state: { ...LOADING, ready: true, face } });
  video.paused = false; video.currentTime = 50;
  pg.show('pause'); pg.playback.emit({ type: 'play' });
  video.currentTime = video.duration; video.paused = true; video.ended = true;
  pg.show('replay');
  pg.fire(video, 'timeupdate'); pg.playback.emit({ type: 'pause' }); pg.fire(video, 'ended');
  pg.face = () => ({
    name: pg.el('btn-play').getAttribute('aria-label'), title: pg.el('btn-play').title,
    icons: ['play', 'pause', 'replay'].filter(k => pg.el(`ico-${k}`).style.display !== 'none'),
  });
  return pg;
}

test('at the end of a finite stream the play button says 重播 with a replay icon, and the controls stay shown', async t => {
  const pg = await endedPage(t);
  assert.deepEqual(pg.face(), { name: '重播', title: '重播（Space / K）', icons: ['replay'] });
  assert.equal(pg.el('overlay').classList.contains('hidden'), false);
  await pg.clock.advance(10000);
  assert.equal(pg.el('overlay').classList.contains('hidden'), false, 'the controls stay');
  // The ended event alone is enough to show the controls.
  const alone = await keyboardPage(t);
  alone.video.paused = false; alone.video.currentTime = 50;
  alone.playback.emit({ type: 'play' });
  alone.el('overlay').classList.add('hidden');
  alone.video.currentTime = alone.video.duration; alone.video.ended = true;
  alone.fire(alone.video, 'ended');
  assert.equal(alone.el('overlay').classList.contains('hidden'), false);
  // Before the end the same page said 播放 / 暫停.
  const before = await keyboardPage(t);
  before.video.paused = true; before.playback.emit({ type: 'pause' });
  assert.equal(before.el('btn-play').getAttribute('aria-label'), '播放');
});

test('the button, Space, K and a tap on the picture ask playback to toggle, and the page shows what that did', async t => {
  const ways = {
    click: pg => pg.fire('btn-play', 'click'), space: pg => pg.press(' '), k: pg => pg.press('k'),
    tap: pg => { pg.el('wrap').clientWidth = 1000; pg.fire(pg.video, 'click', { clientX: 500 }); },
  };
  for (const [name, act] of Object.entries(ways)) {
    for (const [did, icon] of [['played', 'play'], ['paused', 'pause'], ['none', null]]) {
      const pg = await endedPage(t);
      pg.playback.calls.length = 0;
      pg.playback.did.toggle = did;
      act(pg);
      await pg.clock.advance(400); // a tap waits to see that it is no double tap
      assert.deepEqual([pg.playback.calls, centreIcon(pg)], [[['toggle']], icon], `${name}, ${did}`);
    }
  }
});

test('the play button is drawn from the face of the state, whatever the video says by itself', async t => {
  const pg = await endedPage(t), video = pg.video;
  // A seek back.
  video.currentTime = 20; video.ended = false; pg.show('play');
  assert.deepEqual(pg.face(), { name: '播放', title: '播放（Space / K）', icons: ['play'] });
  pg.show('replay');
  assert.equal(pg.face().name, '重播');
  pg.show('pause');
  assert.deepEqual(pg.face(), { name: '暫停', title: '暫停（Space / K）', icons: ['pause'] });
  // The video is paused all along, and none of its events or playback's others redraws the button.
  for (const type of ['seeking', 'seeked', 'ended']) pg.fire(video, type);
  for (const type of ['progress', 'play', 'pause']) pg.playback.emit({ type });
  assert.equal(pg.face().name, '暫停');
});

test('the start overlay of a blocked autoplay goes when the video plays', async t => {
  const shown = pg => [pg.el('start-overlay').classList.contains('show'), pg.el('start-overlay').getAttribute('aria-hidden')];
  const blocked = { type: 'autoplay', started: false, blocked: true };
  const state = face => ({ type: 'state', state: { ...LOADING, ready: true, face } });
  for (const [name, event] of [['play', { type: 'play' }], ['the face', state('pause')], ['a start that failed', { ...blocked, blocked: false }]]) {
    const pg = await pageHarness(t);
    pg.playback.emit(blocked);
    assert.deepEqual(shown(pg), [true, 'false'], name);
    pg.playback.emit(event.type === 'state' ? state('replay') : event);
    assert.deepEqual(shown(pg), [true, 'false'], `${name}: still paused`);
    pg.video.paused = false;
    pg.playback.emit(event);
    assert.deepEqual(shown(pg), [false, 'true'], name);
  }
});

test('the iPhone fullscreen path leaves an ended video ended: no resume, replay offered', async t => {
  const pg = await endedPage(t), video = pg.video;
  pg.playback.calls.length = 0;
  pg.fire(video, 'webkitbeginfullscreen');
  pg.fire(video, 'pause');
  pg.fire(video, 'webkitendfullscreen');
  await pg.clock.advance(2000);
  assert.deepEqual(pg.playback.plays(), []);
  assert.equal(pg.face().name, '重播');
  assert.match(PLAYER_HTML, /<svg id="ico-replay" viewBox="0 0 24 24" style="display:none">/);
});

test('a page whose audio ran out says to choose another, without a spinner that promises more', async t => {
  const pg = await keyboardPage(t);
  const spinner = pg.el('spinner'), msg = pg.el('spinner-msg');
  const state = more => pg.playback.emit({ type: 'state', state: { ...LOADING, loading: false, ready: true, ...more } });
  const look = () => [spinner.classList.contains('show'), spinner.classList.contains('still'), msg.textContent];
  state({ busy: true, audioOver: true });
  assert.deepEqual(look(), [true, true, '這個音軌到這裡就結束了，請改選其他音軌']);
  state({ busy: true });
  assert.deepEqual(look(), [true, false, '']);
  state({ audioOver: true });
  assert.deepEqual(look(), [true, true, '這個音軌到這裡就結束了，請改選其他音軌'], 'also when nothing is being waited for');
  state({ busy: true, audioOver: true, awaitsSource: true });
  assert.deepEqual(look(), [true, true, '這個音軌到這裡就結束了，請改選其他音軌'], 'before the wait for a source');
  state({});
  assert.deepEqual(look(), [false, false, '']);
  assert.match(PLAYER_HTML, /#spinner\.still svg \{ display: none; \}/);
});

// ── A live stream that ended ────────────────────────────────────────────────
async function liveEndedPage(t) {
  const pg = await keyboardPage(t, { live: true });
  const state = liveEnded => ({ type: 'state', state: { ...LOADING, ready: true, liveEnded, face: liveEnded ? 'replay' : 'play' } });
  pg.el('overlay').classList.add('hidden');
  pg.video.paused = true;
  pg.playback.emit(state(true));
  pg.playback.calls.length = 0;
  pg.leave = () => pg.playback.emit(state(false));
  pg.shown = () => [pg.el('wrap').classList.contains('live-ended'), pg.el('live-ended-msg').textContent];
  return pg;
}

test('a live stream that ended says so over the controls, and offers to watch from the start', async t => {
  const pg = await liveEndedPage(t);
  assert.deepEqual(pg.shown(), [true, '直播已結束']);
  assert.equal(pg.el('overlay').classList.contains('hidden'), false);
  assert.equal(pg.el('btn-play').getAttribute('aria-label'), '重播');
  assert.equal(pg.el('btn-watch-start').textContent, '從頭觀看');
  assert.match(PLAYER_HTML, /#wrap\.live-ended #live-ended \{ display: flex; \}/);
  // In picture-in-picture it takes the place of 「正在以子母畫面播放」, which the
  // same specificity allows only to the later rule.
  assert.ok(PLAYER_HTML.indexOf('#wrap.live-ended #pip-placeholder { display: none; }') > PLAYER_HTML.indexOf('#wrap.pip #pip-placeholder { display: flex; }'));
  const writes = watchWrites(pg.el('live-ended-msg'), 'textContent');
  pg.playback.emit({ type: 'state', state: { ...LOADING, ready: true, liveEnded: true, face: 'replay' } });
  assert.deepEqual(writes, [], 'the sentence is not read out twice');
  pg.leave();
  assert.deepEqual(pg.shown(), [false, '']);
  assert.equal(pg.el('btn-play').getAttribute('aria-label'), '播放');
});

test('after the live stream ended the button asks for the VOD from its start, and the play control, its keys and a tap on the picture toggle', async t => {
  const ways = {
    button: pg => pg.fire('btn-watch-start', 'click', { clientX: 500 }), play: pg => pg.fire('btn-play', 'click'),
    space: pg => pg.press(' '), k: pg => pg.press('k'),
    tap: pg => { pg.el('wrap').clientWidth = 1000; pg.fire(pg.video, 'click', { clientX: 500 }); },
  };
  for (const [name, act] of Object.entries(ways)) {
    const pg = await liveEndedPage(t);
    act(pg);
    await pg.clock.advance(1000);
    assert.deepEqual(pg.playback.calls, [[name === 'button' ? 'watchFromStart' : 'toggle']], name);
  }
});

test('leaving the iPhone fullscreen player after the live stream ended resumes nothing', async t => {
  const pg = await liveEndedPage(t);
  for (const type of ['webkitbeginfullscreen', 'pause', 'webkitendfullscreen', 'pause']) pg.fire(pg.video, type);
  await pg.clock.advance(2000);
  assert.deepEqual(pg.playback.calls, []);
});

// ── Controls that would do nothing are disabled ─────────────────────────────
test('which controls and keys wait for the player, as pure data', async () => {
  const c = await controlsModule;
  assert.deepEqual([[false, false], [true, false], [false, true], [true, true], [undefined, undefined]].map(([ready, failed]) => c.canAct({ ready, failed })),
    [false, true, false, false, false]);
  assert.deepEqual(c.NEEDS_PLAYER_BUTTONS, ['btn-play', 'btn-back', 'btn-fwd', 'btn-live', 'trk-btn', 'qual-btn', 'btn-pip']);
  const actions = ['toggle', 'back', 'forward', 'backLong', 'forwardLong', 'louder', 'quieter', 'mute', 'fullscreen', 'pip', 'subtitles', 'closeMenu', 'seekTo'];
  assert.deepEqual(actions.filter(a => !c.keyActs(a, false)),
    ['toggle', 'back', 'forward', 'backLong', 'forwardLong', 'pip', 'subtitles', 'seekTo']);
  assert.deepEqual(actions.filter(a => !c.keyActs(a, true)), []);
});

// What the markup says before any script runs.
const markupOf = id => PLAYER_HTML.match(new RegExp(`<[a-z]+ [^>]*id="${id}"[^>]*>`))[0];
// A control's state: disabled for a button, aria-disabled for the slider, and
// whether Tab would stop there.
const stateOf = pg => Object.fromEntries([...['btn-play', 'btn-back', 'btn-fwd', 'btn-live', 'trk-btn', 'qual-btn', 'btn-pip', 'btn-mute', 'btn-fs'].map(id => [id, pg.el(id).disabled]),
  ['prog-wrap', pg.el('prog-wrap').getAttribute('aria-disabled') === 'true' && pg.el('prog-wrap').tabIndex < 0]]);
const ALL_WAIT = { 'btn-play': true, 'btn-back': true, 'btn-fwd': true, 'btn-live': true, 'trk-btn': true, 'qual-btn': true, 'btn-pip': true, 'btn-mute': false, 'btn-fs': false, 'prog-wrap': true };
const ALL_ABLE = Object.fromEntries(Object.keys(ALL_WAIT).map(k => [k, false]));

test('every control that needs the player is disabled in the markup, before any script runs', () => {
  for (const id of ['btn-play', 'btn-back', 'btn-fwd', 'btn-live', 'trk-btn', 'qual-btn', 'btn-pip']) {
    assert.match(markupOf(id), /\sdisabled[\s>]/, id);
  }
  for (const id of ['btn-mute', 'btn-fs']) assert.doesNotMatch(markupOf(id), /disabled/, id);
  assert.match(markupOf('prog-wrap'), /aria-disabled="true"/);
  assert.match(markupOf('prog-wrap'), /tabindex="-1"/);
  // Dimmed, and no hover or pointer for what does nothing.
  const css = pageCSS();
  assert.match(css, /\.ibtn:disabled \{ opacity: \.4; cursor: default; \}/);
  assert.match(css, /\.ibtn:disabled:hover \{ background: none; \}/);
  assert.match(css, /#prog-wrap\[aria-disabled="true"\] \{ opacity: \.4; cursor: default; \}/);
});

test('from load until the player can act, and after a fatal error, the controls that would do nothing are disabled', async t => {
  const pg = await pageHarness(t, { ready: false, pip: true });
  assert.deepEqual(stateOf(pg), ALL_WAIT, 'before the load');
  // Loading is under way: still waiting.
  pg.playback.emit({ type: 'state', state: { ...LOADING, loading: true } });
  assert.deepEqual(stateOf(pg), ALL_WAIT);
  // The load finished: they can act, and the focus did not move.
  pg.el('btn-fs').focus();
  pg.playback.emit({ type: 'state', state: { ...LOADING, ready: true } });
  assert.deepEqual(stateOf(pg), ALL_ABLE);
  assert.equal(pg.el('prog-wrap').tabIndex, 0);
  assert.equal(pg.el('prog-wrap').getAttribute('aria-disabled'), 'false');
  assert.equal(pg.document.activeElement, pg.el('btn-fs'), 'no focus jump');
  // A fatal error: disabled again, with the mute button and fullscreen alive.
  pg.playback.emit({ type: 'error', message: 'x', detail: '', retry: true });
  assert.deepEqual(stateOf(pg), ALL_WAIT, 'after a fatal error');
  // A new attempt that loads clears it.
  pg.playback.emit({ type: 'loaded', initial: false });
  assert.deepEqual(stateOf(pg), ALL_ABLE);
  pg.playback.emit({ type: 'recovering' });
  assert.deepEqual(stateOf(pg), ALL_ABLE, 'a recovery is not a fatal error');
});

test('an unsupported browser leaves the controls disabled', async t => {
  const pg = await pageHarness(t, { supported: false });
  assert.deepEqual(stateOf(pg), ALL_WAIT);
});

test('the progress bar does nothing while it is disabled: pointer, Home and End', async t => {
  const pg = await pageHarness(t, { ready: false }), bar = pg.el('prog-wrap');
  bar.rect = { left: 0, width: 1000 };
  pg.fire(bar, 'pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 500 });
  pg.fire(bar, 'pointerup', { pointerId: 1, pointerType: 'mouse', clientX: 500 });
  pg.fire(bar, 'keydown', keydown('Home')); pg.fire(bar, 'keydown', keydown('End'));
  pg.fire(bar, 'pointerenter', { pointerType: 'mouse', clientX: 500 });
  assert.deepEqual(pg.playback.seeks(), []);
  assert.equal(pg.el('prog-tip').classList.contains('show'), false);
  assert.equal(pg.el('prog-wrap').classList.contains('dragging'), false);
  pg.playback.emit({ type: 'state', state: { ...LOADING, ready: true } });
  pg.fire(bar, 'pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 500 });
  assert.deepEqual(pg.playback.seeks(), [50]);
});

test('keys follow the same rule: a key that does nothing shows nothing', async t => {
  const pg = await keyboardPage(t, {});
  pg.playback.emit({ type: 'state', state: { ...LOADING } });   // the player cannot act
  pg.el('seek-toast').classList.remove('show');
  const acted = [];
  for (const key of ['k', ' ', 'ArrowLeft', 'ArrowRight', 'j', 'l', 'c', '3', 'i']) {
    const r = pg.press(key);
    acted.push([key, r.did.filter(d => d !== 'controls shown'), toastOf(pg).up]);
  }
  assert.deepEqual(acted.filter(([, did, up]) => did.length || up), []);
  assert.deepEqual(pg.playback.calls.filter(c => c[0] !== 'start'), []);
  // Mute, volume and fullscreen work, and say so.
  assert.deepEqual(pg.press('m').did.filter(d => d !== 'controls shown'), ['mute true']);
  assert.equal(toastOf(pg).text, '靜音');
  assert.equal(pg.press('ArrowUp').did.some(d => d.startsWith('volume')), true);
  assert.equal(pg.press('f').did.includes('fullscreen'), true);
  // The surface taps and the Media Session do nothing either.
  pg.el('wrap').clientWidth = 1000;
  pg.fire('wrap', 'pointerdown', { pointerType: 'mouse' }); pg.fire(pg.video, 'click', { clientX: 500 });
  await pg.clock.advance(1000);   // a single tap would play or pause
  pg.fire('wrap', 'pointerdown', { pointerType: 'mouse' }); pg.fire(pg.video, 'click', { clientX: 900 });
  await pg.clock.advance(100);
  pg.fire('wrap', 'pointerdown', { pointerType: 'mouse' }); pg.fire(pg.video, 'click', { clientX: 900 });
  await pg.clock.advance(1000);
  assert.deepEqual(pg.playback.calls.filter(c => ['seek', 'play', 'toggle'].includes(c[0])), []);
  // Able again: the same keys act.
  pg.playback.emit({ type: 'state', state: { ...LOADING, ready: true } });
  assert.deepEqual(pg.press('ArrowRight').did.filter(d => d !== 'controls shown'), ['seek 10']);
});


// ── Interface languages ─────────────────────────────────────────────────────
// Three catalogues (zh-Hant, en, ja) of one flat shape; i18n.mjs looks a key
// up in the language in use; lang.mjs picks the language. The tests above run
// in zh-Hant, the default, and assert its words as they always were. The
// rules of the lookup and of the choice of language: shared_test.cjs.
const loadCatalogues = async () => ({
  'zh-Hant': (await import('./static/player/i18n/zh-Hant.mjs')).default,
  en: (await import('./static/player/i18n/en.mjs')).default,
  ja: (await import('./static/player/i18n/ja.mjs')).default,
});
// Real values for each key that is a function, one set per key. A new
// function key without a line here fails the first test below.
const SAMPLES = {
  keyHint: [['Play', 'Space / K']], volumeToast: [[50]], seekTo: [[30]], seekBack: [[10]], seekForward: [[60]],
  healthHttp: [[500]], retryIn: [['Playback stalled.', 4]], qualityAutoNow: [[720]],
  qualityMenuPinned: [[1080]], qualityMenuAutoNow: [[480]], subtitlesState: [['English']],
  trackName: [['English', []], ['English', ['Kids']], ['English', ['Kids', 'Forced']]],
  channelsCount: [[1], [3]],
};
// Every text a catalogue has, functions called with their samples.
const textsOf = catalogue => Object.entries(catalogue).flatMap(([key, value]) =>
  typeof value === 'function' ? SAMPLES[key].map(args => [key, value(...args), args]) : [[key, value, []]]);
const CJK = /[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/;

test('the wait for a live source has its sentence in the three languages', async () => {
  const c = await loadCatalogues();
  assert.deepEqual([c['zh-Hant'].waitingForLive, c.en.waitingForLive, c.ja.waitingForLive],
    ['正在等待直播內容…', 'Waiting for the live stream…', 'ライブ配信を待っています…']);
});

test('the three catalogues have the same keys, and a key is a function in all three or in none, with the same parameters', async () => {
  const c = await loadCatalogues();
  const keys = Object.keys(c['zh-Hant']).sort();
  assert.ok(keys.length > 75, 'the catalogue was read');
  for (const code of ['en', 'ja']) assert.deepEqual(Object.keys(c[code]).sort(), keys, code);
  for (const key of keys) {
    const shapes = Object.values(c).map(cat => typeof cat[key] === 'function' ? cat[key].length : null);
    assert.equal(new Set(shapes).size, 1, `${key}: ${shapes}`);
    assert.ok(['string', 'function'].includes(typeof c['zh-Hant'][key]), key);
    if (typeof c['zh-Hant'][key] === 'function') assert.ok(SAMPLES[key], `${key} is a function and has no sample`);
  }
  for (const key of Object.keys(SAMPLES)) assert.equal(typeof c['zh-Hant'][key], 'function', `${key} has a sample but is no function`);
});

// Words that are the same word in Traditional Chinese and in Japanese, or
// that carry only Latin letters, digits and full-width punctuation both use.
const SAME_IN_JAPANESE = ['sectionText', 'roleForced', 'volume', 'volumeToast', 'qualityAuto', 'qualityAutoNow',
  'keyHint', 'trackName', 'subtitlesState'];

test('en has no Chinese or Japanese character, and ja repeats no Traditional Chinese text but a short list of the same words', async () => {
  const c = await loadCatalogues();
  for (const [key, text] of textsOf(c.en)) {
    assert.equal(typeof text, 'string', key);
    assert.ok(!CJK.test(text), `en ${key}: ${text}`);
    assert.ok(text.trim(), `en ${key} is empty`);
  }
  const zh = new Map(textsOf(c['zh-Hant']).map(([key, text, args]) => [key + JSON.stringify(args), text]));
  const same = new Set();
  for (const [key, text, args] of textsOf(c.ja)) {
    assert.ok(text.trim(), `ja ${key} is empty`);
    if (zh.get(key + JSON.stringify(args)) === text) same.add(key);
  }
  assert.deepEqual([...same].sort(), [...SAME_IN_JAPANESE].sort());
});

test('the sentences that take values, whole, in English and in Japanese; the English plurals settle themselves', async () => {
  const { en, ja } = await loadCatalogues();
  assert.deepEqual([en.keyHint('Play', 'Space / K'), ja.keyHint('再生', 'Space / K')], ['Play (Space / K)', '再生（Space / K）']);
  assert.deepEqual([en.volumeToast(50), ja.volumeToast(50)], ['Volume 50%', '音量 50%']);
  assert.deepEqual([en.seekTo(30), ja.seekTo(30)], ['Jump to 30%', '30% の位置へ移動']);
  assert.deepEqual([en.seekBack(10), ja.seekBack(10)], ['Back 10 s', '10 秒戻る']);
  assert.deepEqual([en.seekForward(60), ja.seekForward(60)], ['Forward 60 s', '60 秒進む']);
  assert.deepEqual([en.healthHttp(500), ja.healthHttp(500)], ['health response HTTP 500', 'health の応答 HTTP 500']);
  assert.deepEqual([en.retryIn('Playback stalled. Trying to recover…', 4), ja.retryIn('再生が止まりました。復旧を試みています…', 4)],
    ['Playback stalled. Trying to recover… Retrying in 4 s…', '再生が止まりました。復旧を試みています… 4 秒後に再試行します…']);
  assert.deepEqual([en.qualityAutoNow(720), ja.qualityAutoNow(720)], ['Auto (720p)', '自動（720p）']);
  assert.deepEqual([en.qualityMenuPinned(1080), ja.qualityMenuPinned(1080)], ['Quality menu, set to 1080p', '画質メニュー、1080p を指定中']);
  assert.deepEqual([en.qualityMenuAutoNow(480), ja.qualityMenuAutoNow(480)], ['Quality menu, auto, now 480p', '画質メニュー、自動、現在 480p']);
  assert.deepEqual([en.subtitlesState('English'), ja.subtitlesState('英語')], ['Subtitles: English', '字幕：英語']);
  assert.deepEqual([[], ['Kids'], ['Kids', 'Forced']].map(a => en.trackName('English', a)), ['English', 'English (Kids)', 'English (Kids, Forced)']);
  assert.deepEqual([[], ['Kids'], ['Kids', '強制']].map(a => ja.trackName('英語', a)), ['英語', '英語（Kids）', '英語（Kids、強制）']);
  assert.deepEqual([1, 2, 3].map(en.channelsCount), ['1 channel', '2 channels', '3 channels']);
  assert.deepEqual([1, 3].map(ja.channelsCount), ['1ch', '3ch']);
});

test('no Chinese is left in the markup or in the code outside the catalogues, and every key the markup names exists', async () => {
  const dir = `${__dirname}/static/player`;
  const files = [];
  const walk = d => fs.readdirSync(d, { withFileTypes: true }).forEach(e => {
    const p = `${d}/${e.name}`;
    if (e.isDirectory()) walk(p); else if (/\.(js|mjs)$/.test(e.name)) files.push(p);
  });
  walk(dir);
  assert.ok(files.length > 12 && files.some(f => f.endsWith('/i18n/en.mjs')), 'the player files were found');
  const own = ['/i18n/zh-Hant.mjs', '/i18n/ja.mjs', '/roles.mjs'];
  const left = [...files.filter(f => !own.some(o => f.endsWith(o))), `${__dirname}/static/player.html`].filter(f => CJK.test(fs.readFileSync(f, 'utf8')));
  assert.deepEqual(left, []);
  const c = await loadCatalogues();
  const named = [...PLAYER_HTML.matchAll(/\bdata-t(?:-[\w-]+)?="([^"]+)"/g)].map(m => m[1]);
  assert.ok(named.length > 20, 'the markup names keys');
  for (const key of named) for (const code of Object.keys(c)) assert.ok(Object.hasOwn(c[code], key), `${code} lacks ${key}`);
});

test('the page looks its words up in its own catalogues, in each language', async t => {
  const i18n = await i18nModule;
  t.after(() => i18n.setLanguage('zh-Hant'));
  assert.deepEqual(i18n.LANGUAGES, ['zh-Hant', 'en', 'ja']);
  const words = { 'zh-Hant': '重試', en: 'Retry', ja: '再試行' };
  for (const code of i18n.LANGUAGES) {
    i18n.setLanguage(code);
    assert.equal(i18n.hasText('retry'), true, code);
    assert.equal(i18n.t('retry'), words[code]);
    assert.deepEqual(i18n.inEveryLanguage('retry'), [words[code], ...i18n.LANGUAGES.filter(l => l !== code).map(l => words[l])], code);
  }
});

test('in Chinese a label that says the role in Japanese is followed by the role, except in characters a Chinese reader reads', async () => {
  const said = label => nameOf(textTrack(3, 'fr', { label, roles: ['subtitle', 'commentary'] }));
  assert.deepEqual([await said('コメンタリー'), await said('解説'), await said('解说'), await said('Commentary')],
    ['法文（コメンタリー、解說）', '法文（解説）', '法文（解说）', '法文（Commentary）']);
});

// ── The role table (roles.mjs) ──────────────────────────────────────────────

test('the role table names catalogue keys, interface languages and lists that exist, and no spelling stands in two rows', async () => {
  const { ROLES } = await import('./static/player/roles.mjs');
  const c = await loadCatalogues();
  const { LANGUAGES } = await i18nModule;
  const spellings = new Set();
  for (const row of ROLES) {
    assert.ok(row.from.length, row.role);
    for (const spelling of row.from) {
      assert.ok(!spellings.has(spelling), `${spelling} is in two rows`);
      spellings.add(spelling);
    }
    if (row.word !== undefined) for (const code of LANGUAGES) assert.ok(Object.hasOwn(c[code], row.word), `${code} lacks ${row.word}`);
    for (const code of Object.keys(row.also || {})) assert.ok(LANGUAGES.includes(code), `${row.role}: ${code}`);
    for (const list of row.quiet || []) assert.ok(['text', 'audio'].includes(list), `${row.role}: ${list}`);
  }
});

// The subtitle names with and without the role, for one label. The strings the
// tests below pass are written out here, not read from the table.
const labelled = async (label, role) => ({
  plain: await nameOf(textTrack(1, 'fr', { label, roles: [], kind: null })),
  named: await nameOf(textTrack(1, 'fr', { label, roles: [role], kind: null })),
});
const useLanguage = async t => {
  const i18n = await i18nModule;
  t.after(() => i18n.setLanguage('zh-Hant'));
  return i18n;
};

test('a label with one of the interface language\'s further strings for a role says the role in that language, and not in English', async t => {
  const i18n = await useLanguage(t);
  const { en } = await loadCatalogues();
  for (const [code, role, key, label] of [
    ['zh-Hant', 'commentary', 'roleCommentary', '解说'], ['zh-Hant', 'commentary', 'roleCommentary', '解説'],
    ['zh-Hant', 'commentary', 'roleCommentary', '評論'],
    ['ja', 'caption', 'roleCaption', 'キャプション'], ['ja', 'commentary', 'roleCommentary', '解説'],
    ['ja', 'commentary', 'roleCommentary', '解說'], ['ja', 'commentary', 'roleCommentary', '解说'],
    ['ja', 'description', 'roleDescription', '音声ガイド'], ['ja', 'description', 'roleDescription', '解説'],
    ['ja', 'dub', 'roleDub', '吹替'],
  ]) {
    i18n.setLanguage(code);
    const own = await labelled(label, role);
    assert.equal(own.named, own.plain, `${code} ${role} ${label}`);
    i18n.setLanguage('en');
    assert.equal((await labelled(label, role)).named, `French (${label}, ${en[key]})`, `en ${role} ${label}`);
  }
});

test('a label with an English stem of a role says it in each interface language, and CC says caption only as a word', async t => {
  const i18n = await useLanguage(t);
  const c = await loadCatalogues();
  for (const code of i18n.LANGUAGES) {
    i18n.setLanguage(code);
    for (const [role, label] of [['caption', 'caption'], ['commentary', 'commentary'], ['description', 'description'],
      ['description', 'descriptive'], ['description', 'described'], ['dub', 'dub'], ['forced', 'forced'], ['caption', 'CC']]) {
      const { plain, named } = await labelled(label, role);
      assert.equal(named, plain, `${code} ${role} ${label}`);
    }
    for (const label of ['accent', 'CCTV', 'ACC']) {
      const { named } = await labelled(label, 'caption');
      assert.ok(named.includes(c[code].roleCaption), `${code}: ${named}`);
    }
  }
});

test('the Chinese or Japanese interface\'s own word for a role, as a label, says the role', async t => {
  const i18n = await useLanguage(t);
  const c = await loadCatalogues();
  for (const code of ['zh-Hant', 'ja']) {
    i18n.setLanguage(code);
    for (const [role, key] of [['caption', 'roleCaption'], ['commentary', 'roleCommentary'], ['description', 'roleDescription'],
      ['dub', 'roleDub'], ['forced', 'roleForced']]) {
      const { plain, named } = await labelled(c[code][key], role);
      assert.equal(named, plain, `${code} ${role}`);
    }
  }
});

test('an audio track with a forced spelling and no label reads the language and the interface\'s forced word', async t => {
  const i18n = await useLanguage(t);
  for (const [code, name] of [['zh-Hant', '英文（強制）'], ['en', 'English (Forced)'], ['ja', '英語（強制）']]) {
    i18n.setLanguage(code);
    for (const role of ['forced', 'forced-subtitle', 'forced_subtitle']) {
      assert.equal(await audioNameOf(audioTrack('en', { roles: [role] })), name, `${code} ${role}`);
    }
  }
});

test('a subtitle role on an audio track is shown as the origin wrote it', async () => {
  for (const role of ['subtitle', 'Subtitles']) assert.equal(await audioNameOf(audioTrack('en', { roles: [role] })), `英文（${role}）`, role);
});

test('a forced spelling in capitals with spaces around it makes a subtitle track forced', async () => {
  const { wantOf } = await tracksModule;
  const track = textTrack(1, 'en', { roles: [' Forced-Subtitle '] });
  assert.equal(await nameOf(track), '英文（強制）');
  assert.deepEqual(wantOf(track), { language: 'en', role: 'forced' });
});

test('a Track preference keeps the origin\'s spelling of a caption role', async () => {
  const { wantOf } = await tracksModule;
  for (const role of ['caption', 'captions']) {
    assert.deepEqual(wantOf(textTrack(1, 'en', { roles: [role] })), { language: 'en', role }, role);
  }
});

for (const [code, words] of Object.entries({
  en: { play: ['Play', 'Play (Space / K)'], pause: ['Pause', 'Pause (Space / K)'], error: 'Cannot reach the server. Check your network and try again.',
    detail: 'offline', retry: 'Retry', rows: ['Off', 'English (Commentary)', 'Unknown language'], group: 'Subtitles', tracks: 'Subtitles and audio', hint: 'Click the screen to turn on sound',
    said: ['French (評論, Commentary)', 'French (コメンタリー, Commentary)', 'French (Commentary track)', 'French (Kids, Commentary)', 'French (解説, Commentary)'] },
  ja: { play: ['再生', '再生（Space / K）'], pause: ['一時停止', '一時停止（Space / K）'], error: 'サーバーに接続できません。ネットワークを確認して、もう一度お試しください。',
    detail: 'offline', retry: '再試行', rows: ['オフ', '英語（コメンタリー）', '不明な言語'], group: '字幕', tracks: '字幕と音声', hint: '画面をクリックして音を出す',
    said: ['フランス語（評論、コメンタリー）', 'フランス語（コメンタリー）', 'フランス語（Commentary track）', 'フランス語（Kids、コメンタリー）', 'フランス語（解説）'] },
})) {
  test(`with ?lang=${code} the page, from its markup to its error and its track menu, speaks ${code}`, async t => {
    const pg = await pageHarness(t, { search: `?lang=${code}`, languages: ['zh-Hant'] });
    assert.equal(pg.document.documentElement.lang, code);
    assert.deepEqual(named(pg.el('btn-play')), words.play);
    pg.playback.emit({ type: 'state', state: { ...LOADING, ready: true, face: 'pause' } });
    assert.deepEqual(named(pg.el('btn-play')), words.pause);
    assert.equal(pg.el('trk-btn').getAttribute('aria-label'), words.tracks);
    assert.equal(pg.el('unmute-hint').children.find(c => c.tag === 'span').textContent, words.hint);
    assert.equal(pg.el('btn-retry').textContent, words.retry);
    // A track menu built by the real rules: the origin's roles in the interface language.
    const { menuModel } = await tracksModule;
    pg.playback.emit({ type: 'tracks', view: menuModel({ text: [
      textTrack(1, 'en', { roles: ['subtitle', 'commentary'] }), textTrack(2, 'und')] }) });
    assert.deepEqual(rowsOf(pg).map(r => r.firstElementChild.textContent), words.rows);
    assert.equal(pg.el('trk-menu').children[0].getAttribute('aria-label'), words.group);
    // A stream's own label does not follow the interface. The role follows it
    // in the viewer's language unless the label says it in words the viewer
    // reads: the interface's own, or English.
    const said = label => nameOf(textTrack(3, 'fr', { label, roles: ['subtitle', 'commentary'] }));
    assert.deepEqual([await said('評論'), await said('コメンタリー'), await said('Commentary track'), await said('Kids'), await said('解説')], words.said);
    // The same word in the other script's form is read too: no 解說 after 解説.
    assert.equal(await said(code === 'ja' ? '解說' : 'Commentary'), code === 'ja' ? 'フランス語（解說）' : 'French (Commentary)');
    if (code === 'ja') assert.equal(await said('解说'), 'フランス語（解说）');
    // The error of a health request that failed, through the real playback.
    const down = await pageHarness(t, { healthFails: true, real: true, search: `?lang=${code}` });
    assert.deepEqual([down.el('error-msg').textContent, down.el('error-detail').textContent, down.el('btn-retry').textContent],
      [words.error, words.detail, words.retry]);
    assert.equal(down.document.documentElement.lang, code);
  });
}

test('the page takes its language from the stored preference, then from the browser, and ?lang= wins over both', async t => {
  const lang = async (more) => (await pageHarness(t, more)).document.documentElement.lang;
  assert.equal(await lang({}), 'zh-Hant');
  assert.equal(await lang({ languages: ['fr', 'ja'] }), 'ja');
  assert.equal(await lang({ languages: ['fr'] }), 'en');
  assert.equal(await lang({ languages: ['ja'], storage: mapStorage({ 'sluice.lang': 'en' }) }), 'en');
  assert.equal(await lang({ languages: ['ja'], storage: mapStorage({ 'sluice.lang': 'en' }), search: '?lang=zh-Hant' }), 'zh-Hant');
  assert.equal(await lang({ languages: ['ja'], storage: mapStorage({ 'sluice.lang': 'nonsense' }) }), 'ja');
  const blocked = { getItem() { throw new Error('blocked'); }, setItem() {}, removeItem() {} };
  assert.equal(await lang({ languages: ['en'], storage: blocked }), 'en');
});
