// Pure formatting helpers. Nothing here touches the DOM or fetches anything, so
// each function can be reasoned about (and eyeballed in a console) on its own.

import { codecName, languageName, languageUnknown, qualityName } from './track-names.mjs';

const NUM = new Intl.NumberFormat('zh-Hant');

/** Thousands-separated integer. */
export function int(n) {
  return NUM.format(Math.round(Number(n) || 0));
}

const BYTE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];

/** Human byte size, e.g. 34.2 GiB. */
export function bytes(n) {
  let v = Number(n) || 0;
  if (v < 1024) return `${Math.round(v)} B`;
  let i = 0;
  while (v >= 1024 && i < BYTE_UNITS.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${BYTE_UNITS[i]}`;
}

/** Throughput in segments per second, or '' when idle. */
export function segRate(segPerSec) {
  const v = Number(segPerSec) || 0;
  if (v <= 0) return '';
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} 段/秒`;
}

/** Throughput in bytes per second, or '' when idle. */
export function byteRate(bps) {
  const v = Number(bps) || 0;
  if (v <= 0) return '';
  return `${bytes(v)}/秒`;
}

/**
 * Coarse duration in Traditional Chinese. Deliberately never more precise than
 * two units — an ETA good to the second implies confidence the estimate has not
 * earned.
 */
export function duration(totalSeconds) {
  let s = Math.max(0, Math.round(Number(totalSeconds) || 0));
  if (s < 60) return `${s} 秒`;
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return h > 0 ? `${d} 天 ${h} 小時` : `${d} 天`;
  if (h > 0) return m > 0 ? `${h} 小時 ${m} 分` : `${h} 小時`;
  return `${m} 分`;
}

/**
 * A channel's resolved history (status.history) in words: 全部保留,
 * 上限 7 天 · 500 GiB (one limit alone shows alone), 只保留直播視窗.
 */
export function historyText({ mode, max_age_seconds, max_bytes } = {}) {
  if (mode === 'window') return '只保留直播視窗';
  if (mode === 'limited') {
    const limits = [];
    if (max_age_seconds) limits.push(duration(max_age_seconds));
    if (max_bytes) limits.push(bytes(max_bytes));
    return `上限 ${limits.join(' · ')}`;
  }
  return '全部保留';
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

// The words on a row's state tag. Where a filter pill names the same state,
// the tag uses the pill's word, except 異常: the pill carries the name of its
// group (需要處理), while the tag says what is wrong with this one channel.
const MODE_LABEL = {
  live: '直播',
  vod: 'VOD',
  static_ingesting: '下載中',
  transitioning: '轉成 VOD 中',
  vod_failed: '轉成 VOD 失敗',
  degraded: '異常',
  stopped: '已停止',
  not_running: '未執行',
};

const MODE_CLASS = {
  live: 'live',
  vod: 'vod',
  static_ingesting: 'ingesting',
  transitioning: 'transition',
  vod_failed: 'degraded',
};

export function modeLabel(mode) {
  return MODE_LABEL[mode] || mode || '';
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

const MEDIA_LABEL = { video: '影像', audio: '音訊', subtitle: '字幕', text: '字幕' };

export function mediaLabel(mediaType) {
  return MEDIA_LABEL[mediaType] || mediaType || '—';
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

const REASON_TEXT = {
  not_vod: '頻道還不是 VOD，要先轉成 VOD 才能匯出',
  channel_not_running: '頻道沒有在執行，請先啟動',
  rep_unknown: '找不到所選的軌道，請重新選擇',
  rep_missing_in_period: '所選的軌道不在這個時段內，請改選另一個',
  rep_ambiguous: '這個頻道有重複的軌道 ID，無法匯出',
  missing_key: '缺少解密金鑰，請先在頻道的「解密金鑰」新增',
  passthrough_encrypted: '這個頻道維持加密，內容無法匯出',
  unsupported_scheme: '不支援的加密方式',
  hls_cenc: 'HLS fMP4 的 CENC 加密不支援匯出',
  ts_sample_aes: 'TS SAMPLE-AES 加密不支援匯出',
  unsupported_codec: '不支援的編碼',
  codec_params_differ: '各時段的編碼參數不同，無法接成一個檔案，可以改選單一時段',
  discontinuity_mismatch: '影像與音訊中斷的位置不一致，無法接成一個檔案',
  disk_insufficient: '磁碟可用空間不足，請先刪除不需要的匯出檔或資料',
  holes: '所選軌道缺少片段，可以勾選「仍要匯出」略過',
};

const FAILURE_TEXT = {
  disk_full: '磁碟已滿，請釋出空間後重新匯出',
  gateway_restarted: 'gateway 重新啟動，匯出中斷，請重新匯出',
  file_missing: '匯出檔已經不在磁碟上，請重新匯出',
  channel_stopped: '頻道在匯出途中停止，請啟動後重新匯出',
  io_error: '讀寫磁碟時發生錯誤，請檢查磁碟後重新匯出',
  timeline_regression: '片段的時間倒退，無法接成一個檔案',
  missing_key: '缺少解密金鑰，請先在頻道的「解密金鑰」新增',
  internal: 'gateway 內部錯誤，請查看 gateway 的記錄',
  malformed_media: '媒體片段格式損毀，無法讀取',
};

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
  const base = REASON_TEXT[r.code] || r.code || '';
  const where = [r.rep_id && `軌道 ${r.rep_id}`, r.period_id && `時段 ${r.period_id}`].filter(Boolean).join('、');
  return { text: where ? `${base}（${where}）` : base, detail: r.detail || '' };
}

/**
 * Why a job produced no file, as { text, detail }: what happened and, where the
 * operator can act, what to do; then the server's words on their own line.
 */
export function exportErrorText(err) {
  if (!err) return { text: '', detail: '' };
  // A failure takes the code of the first Reason that stopped the job, so
  // the Reason texts apply too. A code neither table knows still reads as text.
  const known = FAILURE_TEXT[err.code] || REASON_TEXT[err.code];
  const base = known || (err.code ? `未知錯誤（${err.code}）` : '失敗');
  const reasons = (err.reasons || []).map(reasonText);
  if (!reasons.length) return { text: base, detail: err.detail || '' };
  return {
    text: reasons.map(r => r.text).join('；'),
    detail: reasons.map(r => r.detail).filter(Boolean).join('；'),
  };
}

const EXPORT_STATE_LABEL = {
  queued: '排隊中',
  running: '匯出中',
  completed: '已完成',
  failed: '失敗',
  canceled: '已中止',
};

export function exportStateLabel(state) {
  return EXPORT_STATE_LABEL[state] || state || '';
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
    if (p && pc != null) return `匯出中 ${pc}% · ${bytes(p.done_bytes)} / ${bytes(p.total_bytes)}`;
    return label;
  }
  if (job.state === 'completed') return `匯出完成 · ${bytes(job.size_bytes)}`;
  if (job.state === 'failed') return `匯出失敗：${exportErrorText(job.error).text}`;
  if (job.state === 'canceled') return '匯出已中止';
  return `匯出${label}`;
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
  return r.length > limit ? `${r.slice(0, limit).join('、')}…` : r.join('、');
}

/**
 * A track as one option label, what it is first and its id last: a video reads
 * "1080p · H.264 · 2.0 GiB · 1,800 段 · v1080", an audio track "中文 · AAC ·
 * 120 MiB · 1,800 段 · a-zh". A muxed video adds its language when it has one.
 */
export function repOptionLabel(o) {
  const audio = o.kind === 'audio';
  const language = audio ? languageName(o.language) : o.muxed && !languageUnknown(o.language) ? languageName(o.language) : '';
  const parts = [audio ? '' : qualityName(o.height), language, codecName(o.codec), bytes(o.bytes), `${int(o.segments)} 段`];
  if (o.muxed) parts.push(`影音合封（內嵌音訊${o.audio_codec ? ` ${codecName(o.audio_codec)}` : ''}）`);
  if (o.encrypted) parts.push('加密');
  parts.push(o.rep_id);
  return parts.filter(Boolean).join(' · ');
}

/**
 * One track the file will hold, as a line named the way its option is:
 * "影像：1080p · H.264 · v1080", "音訊：中文 · AAC · a-zh", and for the audio
 * inside a muxed video "音訊（內嵌於 v-mux）：英文 · AAC". The track itself
 * carries no height, so a video's quality is read from its option in
 * `options`.
 */
export function includedText(t, options) {
  const audio = t.kind === 'audio';
  const kind = audio ? '音訊' : t.kind === 'video' ? '影像' : '軌道';
  const option = t.kind === 'video' && (options || []).find(o => o.rep_id === t.rep_id);
  const parts = [option ? qualityName(option.height) : '', audio ? languageName(t.language) : '', codecName(t.codec)];
  if (!t.embedded) parts.push(t.rep_id);
  return `${kind}${t.embedded ? `（內嵌於 ${t.rep_id}）` : ''}：${parts.filter(Boolean).join(' · ')}`;
}

// ── API errors ──────────────────────────────────────────────────────────────

/**
 * What the operator reads when a request is answered 401: api.js is already
 * taking the page to the login page, and this shows until it arrives.
 */
export const SESSION_ENDED_TEXT = '登入已失效，正在前往登入頁…';

/**
 * The admin API's errors as text an operator can read, keyed by the error
 * body's field and code (`field/code`), or by code alone for an error about no
 * field. A function takes the body's item: the 1-based position in the list
 * the field holds, which for content_keys counts keys as sent (blank lines are
 * dropped first), hence 「第 N 組」. content_keys/required and
 * content_keys/not_applicable come both from a create and from add-keys, so
 * their text fits either.
 */
const ERROR_TEXT = {
  'source_url/required': '請填寫來源 URL。',
  'source_url/invalid_url': '來源 URL 的格式不正確。',
  'source_url/unsupported_scheme': '來源 URL 必須以 http:// 或 https:// 開頭。',
  'source_url/missing_host': '來源 URL 缺少主機名稱。',
  'source_type/invalid_value': '來源類型只能是 DASH 或 HLS。',
  'source_type/strands_keys': '入庫時解密的頻道不能改來源類型：加密設定和金鑰在新增時就固定了。要換來源類型，請刪除頻道後再新增一次。',
  'key_mode/invalid_value': '加密內容處理的選項不正確。',
  'key_mode/fixed_at_creation': '加密內容處理在頻道新增後就不能更改。',
  'history/invalid_value': '「保留多少歷史」的選項不正確。',
  'history/required': '「有上限」要填最長保存時間或容量上限，至少一項。',
  'history_max_age/invalid_value': '最長保存時間的格式不正確：請用 168h、90m 這樣的時間長度（沒有「天」），不能是負數。',
  'history_max_age/not_applicable': '只有「有上限」才能設定最長保存時間。',
  'history_max_bytes/invalid_value': '容量上限的格式不正確：請用 500 GiB、100 MiB 這樣的大小。',
  'history_max_bytes/not_applicable': '只有「有上限」才能設定容量上限。',
  'content_keys/not_applicable': '只有 DASH 來源選擇「入庫時解密」的頻道才能使用解密金鑰。',
  'content_keys/required': '請輸入至少一組解密金鑰（每行一組 kid:key）。',
  'content_keys/malformed_key': it => `第 ${it} 組金鑰格式不正確：每行一組 kid:key，各 32 位十六進位。`,
  'content_keys/duplicate_kid': it => `第 ${it} 組金鑰的 KID 和前面重複。`,
  'content_keys/key_exists': it => `第 ${it} 組金鑰的 KID 已經有金鑰，不能更改。`,
  'id/invalid_channel_id': '頻道 ID 只能用英數字、- 和 _，最多 64 個字。',
  unauthorized: SESSION_ENDED_TEXT,
  channel_not_found: '找不到這個頻道，可能已經被刪除。',
  channel_exists: '已經有相同 ID 的頻道。',
  channel_not_running: '這個頻道沒有在執行，請先按「啟動」。',
  wrong_mode: '頻道現在不能做這個操作（例如正在轉成 VOD 時不能停止），請等目前的工作結束後再試。',
  purge_incomplete: '頻道已刪除，但有些資料沒能從磁碟移除。留下的資料夾列在本頁最下方的「已刪除頻道留下的資料」，要在主機上手動刪除。',
  export_active: '這個頻道有匯出正在排隊或進行中；要等匯出結束，才能停止、重啟，或儲存需要重啟的修改。',
  export_not_found: '找不到這個匯出，可能已經被刪除。',
  export_running: '匯出正在排隊或進行中，請先中止。',
  export_not_active: '這個匯出已經結束，不需要中止。',
  export_no_file: '這個匯出沒有產生檔案。',
  export_runner_closed: 'gateway 正在關閉，無法處理匯出。請等 gateway 重新啟動後再試。',
};

// Errors whose text says the action half worked. A lead such as 「無法刪除頻道：」
// would contradict that, so the text stands alone.
const WITHOUT_LEAD = new Set(['purge_incomplete']);

/**
 * An action's failure, for a form band or the toast: { text, field, detail }.
 *
 * text is always Chinese and starts with what failed (lead), e.g.
 * 「重啟失敗：找不到這個頻道…」. field is the form control the error is about
 * (the body's field), or null. detail is the server's own words when this
 * page has no text for the error, shown on a second, smaller line rather than
 * run into the sentence, so nothing is hidden and the main line stays readable.
 */
export function failureText(lead, err) {
  const e = err || {};
  const field = e.field || null;
  const known = ERROR_TEXT[`${e.field}/${e.code}`] || ERROR_TEXT[e.code];
  if (known) {
    const text = typeof known === 'function' ? known(e.item) : known;
    return { text: lead && !WITHOUT_LEAD.has(e.code) ? `${lead}：${text}` : text, field, detail: '' };
  }
  return { text: lead ? `${lead}。` : '操作失敗。', field, detail: String(e.message || '').trim() };
}
