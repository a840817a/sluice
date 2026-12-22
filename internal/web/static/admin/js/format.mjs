// Pure formatting helpers. Nothing here touches the DOM or fetches anything, so
// each function can be reasoned about (and eyeballed in a console) on its own.

import { codecName, languageName, languageUnknown, qualityName } from './track-names.mjs';
import { t, hasText, language } from './i18n.mjs';

// The words of a table keyed by a server's code (an error, a reason, a mode)
// are the catalogue's keys `<table>:<code>`, the code as the server writes it.
// This is the text for one, or null for a code the catalogue lacks: those are
// shown as the code itself, or by the server's own words.
export function codeText(table, code, ...args) {
  if (code === undefined || code === null || code === '') return null;
  const key = `${table}:${code}`;
  return hasText(key) ? t(key, ...args) : null;
}

// One formatter per interface language, made when first used.
const numberFormats = new Map();

/** Thousands-separated integer, in the interface language. */
export function int(n) {
  const code = language();
  if (!numberFormats.has(code)) numberFormats.set(code, new Intl.NumberFormat(code));
  return numberFormats.get(code).format(Math.round(Number(n) || 0));
}

const BYTE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];

/** A byte size as its figure and its unit, e.g. { num: '34.2', unit: 'GiB' }. */
export function byteParts(n) {
  let v = Number(n) || 0;
  if (v < 1024) return { num: String(Math.round(v)), unit: 'B' };
  let i = 0;
  while (v >= 1024 && i < BYTE_UNITS.length - 1) {
    v /= 1024;
    i++;
  }
  return { num: v.toFixed(v < 10 ? 1 : 0), unit: BYTE_UNITS[i] };
}

/** A figure with its unit as the interface language writes them: { num, unit } as one text. */
export function quantity({ num, unit }) {
  return t('quantity', num, unit);
}

/** Human byte size, e.g. 34.2 GiB. */
export function bytes(n) {
  return quantity(byteParts(n));
}

/** Throughput in segments per second as { num, unit }, or null when idle. */
export function segRateParts(segPerSec) {
  const v = Number(segPerSec) || 0;
  if (v <= 0) return null;
  return { num: v < 10 ? v.toFixed(1) : String(Math.round(v)), unit: t('unitSegPerSec') };
}

/** Throughput in bytes per second as { num, unit }, or null when idle. */
export function byteRateParts(bps) {
  const v = Number(bps) || 0;
  if (v <= 0) return null;
  const { num, unit } = byteParts(v);
  return { num, unit: t('unitBytesPerSec', unit) };
}

/** Throughput in segments per second, or '' when idle. */
export function segRate(segPerSec) {
  const parts = segRateParts(segPerSec);
  return parts ? quantity(parts) : '';
}

/** Throughput in bytes per second, or '' when idle. */
export function byteRate(bps) {
  const parts = byteRateParts(bps);
  return parts ? quantity(parts) : '';
}

/**
 * Coarse duration in the interface language. Deliberately never more precise than
 * two units — an ETA good to the second implies confidence the estimate has not
 * earned.
 */
export function duration(totalSeconds) {
  let s = Math.max(0, Math.round(Number(totalSeconds) || 0));
  if (s < 60) return t('durSeconds', s);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return h > 0 ? t('durDaysHours', d, h) : t('durDays', d);
  if (h > 0) return m > 0 ? t('durHoursMinutes', h, m) : t('durHours', h);
  return t('durMinutes', m);
}

/**
 * A channel's resolved history (status.history) in words: keep all, a limit
 * (7 days · 500 GiB; one limit alone shows alone), or the live window only.
 */
export function historyText({ mode, max_age_seconds, max_bytes } = {}) {
  if (mode === 'window') return t('historyWindow');
  if (mode === 'limited') {
    const limits = [];
    if (max_age_seconds) limits.push(duration(max_age_seconds));
    if (max_bytes) limits.push(bytes(max_bytes));
    return t('historyLimited', limits);
  }
  return t('historyAll');
}

/** Percentage of a/b as an integer, clamped to 0..100. */
export function pct(a, b) {
  const den = Number(b) || 0;
  if (den <= 0) return 0;
  const v = Math.round((Number(a) || 0) / den * 100);
  return Math.max(0, Math.min(100, v));
}

/** Elapsed time since an ISO timestamp, or '' if absent/unparseable. */
export function since(iso) {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  return duration((Date.now() - t) / 1000);
}

// The words on a row's state tag are the catalogue's `mode:<mode>`. Where a
// filter pill names the same state, the tag uses the pill's word, except
// `degraded`: the pill carries the name of its group (needs attention), while
// the tag says what is wrong with this one channel.
const MODE_CLASS = {
  live: 'live',
  vod: 'vod',
  static_ingesting: 'ingesting',
  transitioning: 'transition',
  vod_failed: 'degraded',
};

export function modeLabel(mode) {
  return codeText('mode', mode) || mode || '';
}

export function modeClass(mode) {
  return MODE_CLASS[mode] || '';
}

/**
 * A source URL in two parts for a narrow line: `head`, the host and directory,
 * which may be cut short, and `tail`, the slash and file name, which tells two
 * sources on one host apart and so must stay whole. The scheme and the query
 * are left out. A string with no file name is all head.
 */
export function splitURL(url) {
  const bare = String(url || '').replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/[?#].*$/, '');
  const cut = bare.lastIndexOf('/');
  if (cut < 0 || cut === bare.length - 1) return { head: bare, tail: '' };
  return { head: bare.slice(0, cut), tail: bare.slice(cut) };
}

/**
 * Origin protocol label. An absent source_type means DASH, which is what every
 * channel created before HLS support has.
 */
export function sourceLabel(sourceType) {
  return sourceType === 'hls' ? 'HLS' : 'DASH';
}

export function sourceClass(sourceType) {
  return sourceType === 'hls' ? 'src-hls' : 'src-dash';
}

export function mediaLabel(mediaType) {
  return codeText('media', mediaType) || mediaType || '—';
}

/**
 * One-line technical spec for a track: resolution, frame rate and bitrate as
 * available. Returns '—' when the manifest gave nothing to show.
 */
export function trackSpec(track) {
  const parts = [];
  if (track.width && track.height) parts.push(`${track.width}×${track.height}`);
  if (track.frame_rate) parts.push(`${Math.round(track.frame_rate)}fps`);
  if (track.bandwidth) parts.push(`${(track.bandwidth / 1_000_000).toFixed(2)} Mbps`);
  if (track.channels) parts.push(`${track.channels}ch`);
  if (!parts.length && track.codecs) parts.push(track.codecs);
  return parts.length ? parts.join(' · ') : '—';
}

// ── Exports ─────────────────────────────────────────────────────────────────

/**
 * An item note's entry: the sentence the operator reads, and the server's own
 * words on smaller lines below it. Falsy details are dropped, so a note with
 * no server text has no second line.
 */
export function noteEntry(text, ...details) {
  return { text, details: details.filter(Boolean) };
}

/**
 * One Reason as { text, detail }: the readable cause and where it applies, and
 * on its own second line the server's words (detail, '' when it has none).
 */
export function reasonText(r) {
  const base = codeText('reason', r.code) || r.code || '';
  return { text: r.rep_id || r.period_id ? t('reasonAt', base, r.rep_id, r.period_id) : base, detail: r.detail || '' };
}

/**
 * Why a job produced no file, as { text, detail }: what happened and, where the
 * operator can act, what to do; then the server's words on their own line.
 */
export function exportErrorText(err) {
  if (!err) return { text: '', detail: '' };
  // A failure takes the code of the first Reason that stopped the job, so
  // the Reason texts apply too. A code neither table knows still reads as text.
  const known = codeText('failure', err.code) || codeText('reason', err.code);
  const base = known || (err.code ? t('exportFailedUnknown', err.code) : t('exportFailedPlain'));
  const reasons = (err.reasons || []).map(reasonText);
  if (!reasons.length) return { text: base, detail: err.detail || '' };
  return {
    text: t('sentenceList', reasons.map(r => r.text)),
    detail: t('sentenceList', reasons.map(r => r.detail).filter(Boolean)),
  };
}

export function exportStateLabel(state) {
  return codeText('exportState', state) || state || '';
}

export function exportActive(job) {
  return !!job && (job.state === 'queued' || job.state === 'running');
}

/** Share of a running job's bytes written, 0..100, or null when it has no total. */
export function exportPercent(job) {
  const p = job && job.progress;
  if (!p || !(p.total_bytes > 0)) return null;
  return pct(p.done_bytes, p.total_bytes);
}

/** The one-line status of a job, as the item shows it. */
export function exportLine(job) {
  if (!job) return '';
  const label = exportStateLabel(job.state);
  if (job.state === 'running') {
    const p = job.progress;
    const pc = exportPercent(job);
    if (p && pc != null) return t('exportLineRunning', pc, bytes(p.done_bytes), bytes(p.total_bytes));
    return label;
  }
  if (job.state === 'completed') return t('exportLineDone', bytes(job.size_bytes));
  if (job.state === 'failed') return t('exportLineFailed', exportErrorText(job.error).text);
  if (job.state === 'canceled') return t('exportLineCanceled');
  return t('exportLineOther', label);
}

const pad2 = n => String(n).padStart(2, '0');

/**
 * A timestamp as local "MM-DD HH:MM" when it falls in the year of `now`
 * (milliseconds, as Date.now() gives), else "YYYY-MM-DD HH:MM"; '' when absent
 * or unparseable. Without the year a time of last December would read as this
 * one's. fullTime says the rest, for the element's title.
 */
export function shortTime(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (!t) return '';
  const d = new Date(t);
  const date = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const year = d.getFullYear() === new Date(now).getFullYear() ? '' : `${d.getFullYear()}-`;
  return `${year}${date} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * A timestamp as local "YYYY-MM-DD HH:MM:SS UTC+8": the date with its year,
 * the seconds, and the zone the clock is in as an offset from UTC. '' when
 * absent or unparseable.
 */
export function fullTime(iso) {
  const t = Date.parse(iso);
  if (!t) return '';
  const d = new Date(t);
  const east = -d.getTimezoneOffset();
  const zone = `UTC${east < 0 ? '-' : '+'}${Math.floor(Math.abs(east) / 60)}${Math.abs(east) % 60 ? `:${pad2(Math.abs(east) % 60)}` : ''}`;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())} ${zone}`;
}

/** Missing segment numbers of one Hole, e.g. "#3–5, #9"; long lists end in "…". */
export function holeRanges(hole, limit = 6) {
  const r = (hole.ranges || []).map(x => (x.from === x.to ? `#${x.from}` : `#${x.from}–${x.to}`));
  return t('holeRanges', r.slice(0, limit), r.length > limit);
}

/**
 * A track as one option label, what it is first and its id last: a video reads
 * "1080p · H.264 · 2.0 GiB · 1,800 segments · v1080", an audio track
 * "Chinese · AAC · 120 MiB · 1,800 segments · a-zh" (in the interface
 * language). A muxed video adds its language when it has one.
 */
export function repOptionLabel(o) {
  const audio = o.kind === 'audio';
  const language = audio ? languageName(o.language) : o.muxed && !languageUnknown(o.language) ? languageName(o.language) : '';
  const parts = [audio ? '' : qualityName(o.height), language, codecName(o.codec), bytes(o.bytes), t('segmentCount', int(o.segments), Number(o.segments) || 0)];
  if (o.muxed) parts.push(t('optionMuxed', o.audio_codec ? codecName(o.audio_codec) : ''));
  if (o.encrypted) parts.push(t('optionEncrypted'));
  parts.push(o.rep_id);
  return parts.filter(Boolean).join(' · ');
}

/**
 * One track the file will hold, as a line named the way its option is: the
 * kind, then quality, language, codec and id; for the audio inside a muxed
 * video the kind says which track it is inside. The track itself carries no
 * height, so a video's quality is read from its option in `options`.
 */
export function includedText(track, options) {
  const audio = track.kind === 'audio';
  const kind = audio ? t('media:audio') : track.kind === 'video' ? t('media:video') : t('trackWord');
  const option = track.kind === 'video' && (options || []).find(o => o.rep_id === track.rep_id);
  const parts = [option ? qualityName(option.height) : '', audio ? languageName(track.language) : '', codecName(track.codec)];
  if (!track.embedded) parts.push(track.rep_id);
  return t('includedLine', kind, track.embedded ? track.rep_id : '', parts.filter(Boolean).join(' · '));
}

// ── API errors ──────────────────────────────────────────────────────────────

/**
 * The admin API's errors as text an operator can read: the catalogue's
 * `error:<field>/<code>` for an error about one field of the form, or
 * `error:<code>` alone for one about no field. A function takes the body's
 * item: the 1-based position in the list the field holds, which for
 * content_keys counts keys as sent (blank lines are dropped first).
 * content_keys/required and content_keys/not_applicable come both from a
 * create and from add-keys, so their text fits either.
 * `error:unauthorized` is what the operator reads when a request is answered
 * 401: api.js is already taking the page to the login page, and this shows
 * until it arrives.
 */

// Errors whose text says the action half worked. A lead such as "could not
// delete the channel:" would contradict that, so the text stands alone.
const WITHOUT_LEAD = new Set(['purge_incomplete']);

/**
 * An action's failure, for a form band or the toast: { text, field, detail }.
 *
 * text is in the interface language and starts with what failed (lead), e.g.
 * "Restart failed: channel not found". field is the form control the error is about
 * (the body's field), or null. detail is the server's own words when this
 * page has no text for the error, shown on a second, smaller line rather than
 * run into the sentence, so nothing is hidden and the main line stays readable.
 */
export function failureText(lead, err) {
  const e = err || {};
  const field = e.field || null;
  const text = (e.field ? codeText('error', `${e.field}/${e.code}`, e.item) : null) || codeText('error', e.code, e.item);
  if (text) {
    return { text: lead && !WITHOUT_LEAD.has(e.code) ? t('withLead', lead, text) : text, field, detail: '' };
  }
  return { text: lead ? t('leadOnly', lead) : t('actionFailed'), field, detail: String(e.message || '').trim() };
}
