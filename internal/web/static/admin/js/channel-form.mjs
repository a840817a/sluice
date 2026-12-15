// What the add and edit forms decide: which fields apply, what a submit sends,
// which edits restart the channel, how a failure reads, and whether a
// response still belongs to the drawer that is open. Nothing here touches the
// DOM; forms.js reads the form into plain values and applies the answers.

import { failureText } from './format.mjs';

/**
 * Every field of the add and edit forms, by its name in the Config. What a
 * form loads (loadedValues) and what it sends (channelBody) both follow from
 * this table, so a field missing here is neither shown nor sent; an edit
 * replaces the whole config, which would clear it.
 *
 * kind is how the control holds the value: text (inputs, radio groups and the
 * select), size (text the server reads without a space), checkbox, headers
 * (the rows under the data-role rows), or keys (one kid:key per line).
 * section is the data-role of the block the field is in, for a block that does
 * not always apply (fieldVisibility). While it does not, an edit sends the
 * stored value, unless the field is dropped: the server refuses history limits
 * under another mode, and never takes keys from an edit.
 */
export const FIELDS = [
  { name: 'source_url', kind: 'text' },
  { name: 'title', kind: 'text' },
  { name: 'source_type', kind: 'text' },
  { name: 'key_mode', kind: 'text' },
  { name: 'content_keys', kind: 'keys', section: 'keys-field', dropped: true },
  { name: 'enable_playready', kind: 'checkbox', section: 'drm-section' },
  { name: 'playready_license_url', kind: 'text', section: 'drm-section' },
  { name: 'enable_widevine', kind: 'checkbox', section: 'drm-section' },
  { name: 'widevine_license_url', kind: 'text', section: 'drm-section' },
  { name: 'forward_client_ip', kind: 'checkbox', section: 'drm-section' },
  { name: 'history', kind: 'text' },
  { name: 'history_max_age', kind: 'text', section: 'history-limits', dropped: true },
  { name: 'history_max_bytes', kind: 'size', section: 'history-limits', dropped: true },
  { name: 'fetch_headers', kind: 'headers', rows: 'fetch-headers' },
  { name: 'license_headers', kind: 'headers', rows: 'license-headers', section: 'license-headers-section' },
];

/** Field names as the form labels them, for the band beside the buttons. */
const FIELD_LABELS = {
  source_url: '來源 URL',
  source_type: '來源類型',
  key_mode: '加密內容處理',
  content_keys: '解密金鑰',
  history: '保留多少歷史',
  history_max_age: '最長保存時間',
  history_max_bytes: '容量上限',
};

/** A field as the form labels it, or its name when it has no label here. */
export function fieldLabel(name) {
  return FIELD_LABELS[name] || name;
}

// What each key mode does, under its segmented control: the options themselves
// stay short enough to fit side by side in a half-width field.
const KEY_MODE_DESC = {
  passthrough: '內容維持加密：HLS 由 gateway 代理金鑰，DASH 由 gateway 代理授權請求。',
  decrypt: '入庫時用解密金鑰解密，以明文重新發布；需要填解密金鑰。',
};

/** The description under the key mode control. */
export function keyModeDescription(keyMode) {
  return KEY_MODE_DESC[keyMode] || '';
}

/**
 * The id each data-role element of #channelFieldsTpl gets in the form with this
 * prefix (add, edit). Both forms stamp the same markup into one document, so an
 * id carries the prefix; forms.js also points each label's `for` through this.
 */
export function fieldIds(prefix) {
  return {
    'title': `${prefix}TitleInput`,
    'source-type': `${prefix}SourceType`,
    'source-url': `${prefix}SourceURL`,
    'fetch-headers': `${prefix}FetchHeaders`,
    'license-headers': `${prefix}LicenseHeaders`,
    'license-headers-section': `${prefix}LicenseHeadersSection`,
    'key-mode': `${prefix}KeyMode`,
    'key-mode-hint': `${prefix}KeyModeHint`,
    'key-mode-desc': `${prefix}KeyModeDesc`,
    'keys-field': `${prefix}KeysField`,
    'content-keys': `${prefix}ContentKeys`,
    'drm-section': `${prefix}DrmSection`,
    'playready-hint': `${prefix}PlayReadyHint`,
    'widevine-hint': `${prefix}WidevineHint`,
    'history': `${prefix}History`,
    'history-limits': `${prefix}HistoryLimits`,
  };
}

/** The source URL's placeholder, which follows the protocol. */
export function sourceURLPlaceholder(sourceType) {
  return sourceType === 'hls'
    ? 'https://cdn.example.com/master.m3u8'
    : 'https://cdn.example.com/stream.mpd';
}

/**
 * The history option and limits a form shows, as {history, history_max_age,
 * history_max_bytes} strings. cfg is the channel's config (null for a new
 * channel): its own setting if it has a mode, else the gateway default def
 * (history_default of /admin/api/disk, as written in the config) that an
 * inheriting channel runs under, limits copied as spelled so the server parses
 * them exactly as it does for inheriting. A default that is not known yet
 * shows the empty choice, which sends nothing.
 */
export function shownHistory(cfg, def) {
  const from = cfg && cfg.history ? cfg : def && def.history ? def : {};
  const limited = from.history === 'limited' || from === cfg;
  return {
    history: from.history || '',
    history_max_age: (limited && from.history_max_age) || '',
    history_max_bytes: (limited && from.history_max_bytes) || '',
  };
}

/**
 * What the edit form shows of cfg, the channel's config: a value for every
 * field, in the form channelBody takes, so that sending them back unchanged
 * changes nothing. def is the gateway's history default (shownHistory). The
 * keys have none: the server tells only their KIDs, and an edit cannot change
 * them.
 */
export function loadedValues(cfg, def) {
  const values = {};
  for (const { name, kind } of FIELDS) {
    if (kind === 'keys') continue;
    values[name] = kind === 'checkbox' ? !!cfg[name] : cfg[name] || (kind === 'headers' ? [] : '');
  }
  return { ...values, ...shownHistory(cfg, def) };
}

/** Splits a textarea of one key per line into a list, dropping blank lines. */
export function parseKeyLines(text) {
  return String(text || '').split('\n').map(l => l.trim()).filter(Boolean);
}

/**
 * Which blocks of the form apply to the chosen source and key mode, by their
 * data-role: DRM licence servers, and the headers sent to them, are meaningless
 * for HLS, and decryption keys exist only for DASH that decrypts.
 */
export function fieldVisibility({ source_type, key_mode, history }) {
  return {
    'drm-section': source_type !== 'hls',
    'license-headers-section': source_type !== 'hls',
    'keys-field': source_type === 'dash' && key_mode === 'decrypt',
    // The limits belong to history limited alone; under any other choice the
    // server rejects them, so they are neither shown nor sent.
    'history-limits': history === 'limited',
  };
}

/**
 * Which hints under the licence URLs show, by their data-role: one shows when
 * its URL is filled in while its system's box is unticked, which the server
 * saves but never signals in the manifest, and whose licence requests it
 * refuses. A source without a DRM section has none. values holds what
 * channelBody takes.
 */
export function drmHints(values) {
  const drm = fieldVisibility(values)['drm-section'];
  const unlit = (box, url) => drm && !values[box] && String(values[url] || '').trim() !== '';
  return {
    'playready-hint': unlit('enable_playready', 'playready_license_url'),
    'widevine-hint': unlit('enable_widevine', 'widevine_license_url'),
  };
}

// A field's value as the request carries it, or undefined for one that does
// not go in: a control the form does not have or has disabled, and on an add
// (editing false) anything left empty, which takes the server's default. An
// edit sends empty values too, because they are how a setting is removed.
function sentValue(kind, value, editing) {
  if (value === undefined) return undefined;
  switch (kind) {
    case 'checkbox': return typeof value === 'boolean' ? value : undefined;
    case 'keys': { const keys = parseKeyLines(value); return keys.length ? keys : undefined; }
    case 'headers': return editing || value.length ? value : undefined;
    case 'size': return editing || value ? sizeForServer(value) : undefined;
    default: return editing || value ? value : undefined;
  }
}

// A stored setting as an edit sends it on, or undefined when there is none.
const storedValue = value => (value === '' || (Array.isArray(value) && !value.length) ? undefined : value);

/**
 * The request body shared by the add and edit forms.
 *
 * values holds what the form submits, keyed by input name: the fields FormData
 * gives (strings), each enabled checkbox as a boolean, content_keys as the
 * textarea's text, and fetch_headers and license_headers as [{name, value}].
 * stored is the config an edit was loaded from, null for an add: the request
 * replaces the config, so the fields of a section that does not apply are sent
 * as stored (FIELDS says which are not).
 */
export function channelBody(values, stored = null) {
  const show = fieldVisibility(values);
  const body = { enabled: true };
  for (const { name, kind, section, dropped } of FIELDS) {
    const value = !section || show[section]
      ? sentValue(kind, values[name], !!stored)
      : stored && !dropped ? storedValue(stored[name]) : undefined;
    if (value !== undefined) body[name] = value;
  }
  return body;
}

// ── History ─────────────────────────────────────────────────────────────────

/** The three fields that make up a channel's history setting. */
export const HISTORY_FIELDS = ['history', 'history_max_age', 'history_max_bytes'];

const DURATION_UNITS = { ns: 1e-9, us: 1e-6, 'µs': 1e-6, 'μs': 1e-6, ms: 1e-3, s: 1, m: 60, h: 3600 };
const SIZE_UNITS = { B: 1n, KiB: 1n << 10n, MiB: 1n << 20n, GiB: 1n << 30n, TiB: 1n << 40n };

/**
 * A Go duration (168h, 90m, 1h30m, 0) in seconds, as the server reads it; ''
 * is 0, a value that does not parse or is negative is null.
 */
function parseAge(text) {
  const s = String(text ?? '').trim();
  if (s === '' || s === '0') return 0;
  if (!/^(\d+(\.\d*)?|\.\d+)(ns|us|µs|μs|ms|s|m|h)((\d+(\.\d*)?|\.\d+)(ns|us|µs|μs|ms|s|m|h))*$/.test(s)) return null;
  let total = 0;
  for (const [, n, unit] of s.matchAll(/(\d+(?:\.\d*)?|\.\d+)(ns|us|µs|μs|ms|s|m|h)/g)) total += Number(n) * DURATION_UNITS[unit];
  return Math.round(total * 1e6) / 1e6;
}

// A size as the form takes it: digits, then a unit, with or without a space
// between (「500 GiB」 is how the hint spells it).
const SIZE_TEXT = /^(\d+)\s*(B|KiB|MiB|GiB|TiB)$/;

/**
 * A size field's text as the server wants it: the server reads 500GiB and not
 * 500 GiB, so the space the operator may type is dropped. Anything that is not
 * a size is sent as typed, for the server to refuse.
 */
export function sizeForServer(text) {
  const s = String(text ?? '').trim();
  const m = SIZE_TEXT.exec(s);
  return m ? `${m[1]}${m[2]}` : s;
}

/** A size such as 500GiB or 0 in bytes, as the server reads it; '' is 0, anything else is null. */
function parseSize(text) {
  const s = String(text ?? '').trim();
  if (s === '' || s === '0') return 0n;
  const m = SIZE_TEXT.exec(s);
  return m ? BigInt(m[1]) * SIZE_UNITS[m[2]] : null;
}

/**
 * A history setting as the channel runs under it: {mode, age, bytes}, with the
 * limits 0 when unset and only for limited. An empty mode is the gateway
 * default def (history_default of /admin/api/disk; unknown reads as all, as
 * the server's unset default does). Null for a setting the server would
 * reject, which the server's validation then answers.
 */
function resolveHistory(setting, def) {
  const own = setting || {};
  const from = own.history ? own : (def && def.history ? def : { history: 'all' });
  if (!['all', 'limited', 'window'].includes(from.history)) return null;
  if (from.history !== 'limited') return { mode: from.history, age: 0, bytes: 0n };
  const age = parseAge(from.history_max_age);
  const bytes = parseSize(from.history_max_bytes);
  if (age === null || bytes === null || (age === 0 && bytes === 0n)) return null;
  return { mode: 'limited', age, bytes };
}

// A limit that is new or lower than before deletes more: 0 is no limit.
const tighter = (before, after) => after !== 0 && after !== 0n && (before === 0 || before === 0n || after < before);

const DELETE_WARNING = '刪除後無法復原。直播視窗內的片段、金鑰與 Export 不會刪除。';
const SAVE_AND_DELETE = '儲存並刪除';

/**
 * What a live channel under a resolved history mode deletes, and when; null
 * when it deletes nothing. A limited channel's first trimming pass runs about
 * a minute after it starts; a window deletes what falls out of it when the
 * channel stores its next segment, only under store.cleanup on_expire.
 * cleanup is that setting, disabled or on_expire; anything else is taken for
 * on_expire, the safe side.
 */
export function historyDeletes(mode, cleanup) {
  if (mode === 'limited') return { when: '約一分鐘內', what: '超過上限的舊片段' };
  if (mode === 'window' && cleanup !== 'disabled') return { when: '一存入新片段', what: '直播視窗以外的舊片段' };
  return null;
}

/**
 * The dialog an edit of the history setting calls for, or null when none is
 * due. old and next are {history, history_max_age, history_max_bytes} (the
 * config as loaded and the form); def is the gateway's default, cleanup its
 * store.cleanup. name is the channel's name for the title; vod says
 * the channel is a VOD, where the setting is stored and takes effect when it
 * is restored to live.
 *
 * Both settings are resolved first, so inherit and the same explicit value
 * are no change. It asks when the resolved setting deletes more than it did:
 * limited from all or window, a limit added or lowered, window from all or
 * limited under on_expire. A value that does not parse asks nothing; the
 * server rejects it.
 */
export function historyConfirm(old, next, def, cleanup, { name = '', vod = false } = {}) {
  const before = resolveHistory(old, def), after = resolveHistory(next, def);
  const deletes = before && after && historyDeletes(after.mode, cleanup);
  if (!deletes) return null;
  // A VOD deletes nothing until it is restored to live.
  const then = `${vod ? '這個設定會在頻道還原成直播後生效，之後' : '頻道重新啟動後，'}${deletes.when}就會刪除`;
  const dialog = (body, warning = DELETE_WARNING) => ({
    title: `儲存「${name}」並刪除舊片段？`,
    body: [body],
    warning,
    confirmLabel: SAVE_AND_DELETE,
    destructive: true,
  });
  if (after.mode === 'limited') {
    if (before.mode !== 'limited') return dialog(`「保留多少歷史」改為「有上限」：${then}${deletes.what}。`);
    if (tighter(before.age, after.age) || tighter(before.bytes, after.bytes)) {
      return dialog(`降低上限：${then}超過新上限的舊片段。`);
    }
    return null;
  }
  if (before.mode === 'window') return null;
  return dialog(`「保留多少歷史」改為「只保留直播視窗」：${then}${deletes.what}。`, '刪除後無法復原。金鑰與 Export 不會刪除。');
}

/**
 * The fields of restart_fields (the server's list of what an edit would
 * restart the channel to apply) whose value in the form differs from cfg, the
 * config as loaded. The server decides whether a save restarts; this is only
 * a preview. The history fields are compared as the server does, resolved
 * against the gateway default def and parsed: 60m and 1h, or inherit and the
 * default spelled out, are no change. values must hold all three history
 * fields.
 */
export function restartFields(fields, cfg, values, def = null) {
  const before = resolveHistory(cfg, def), after = resolveHistory(values, def);
  const same = {
    history: () => before.mode === after.mode,
    history_max_age: () => before.age === after.age,
    history_max_bytes: () => before.bytes === after.bytes,
  };
  // A field the config leaves out (history is omitted when empty) is the
  // form's empty string.
  return (fields || []).filter(k => (before && after && k in same
    ? !same[k]()
    : (values[k] ?? '') !== (cfg[k] ?? '')));
}

/**
 * How a failed submit shows in its form. lead names the action (「無法儲存」).
 *
 * An error about one field (field) is written under that field (note), and
 * the band above the footer then only names the field (named), for an
 * operator looking at the buttons. Any other error, or one whose field the
 * form cannot mark, goes in the band in full (text, then detail).
 */
export function fieldError(err, lead) {
  const failure = failureText(lead, err);
  return {
    field: failure.field,
    text: failure.text,
    detail: failure.detail,
    note: failure.field ? failureText('', err).text : '',
    named: failure.field ? `${lead}：請修正「${fieldLabel(failure.field)}」。` : '',
  };
}

/**
 * One drawer's submits. Each opening owns its completion effects, even when the
 * same channel is reopened before an earlier save returns; pending requests
 * still finish. A submit while one is in flight runs nothing.
 */
export class FormSession {
  #opened = 0;
  #busy = false;

  /** Starts a new opening of the drawer; returns its number. */
  open() {
    return ++this.#opened;
  }

  /** Ends the current opening. */
  close() {
    this.#opened++;
  }

  get busy() {
    return this.#busy;
  }

  /**
   * Runs run unless a submit is in flight. current says whether the drawer
   * was neither opened nor closed from the start of the submit to its end.
   */
  async submit(run) {
    if (this.#busy) return { status: 'busy' };
    const opening = this.#opened;
    this.#busy = true;
    try {
      const value = await run();
      return { status: 'ok', value, current: opening === this.#opened };
    } catch (error) {
      return { status: 'error', error, current: opening === this.#opened };
    } finally {
      this.#busy = false;
    }
  }
}
