// What a channel's row and detail show, decided from one poll's config and
// status.
//
// Nothing here touches the DOM. itemView returns, per data-f ref of the
// channel's template, the values to write; items.js applies them. A ref the
// view leaves out, or a property a ref leaves out, keeps whatever the row and
// the detail already show.

import { actionLabel } from './channel-actions.mjs';
import * as fmt from './format.mjs';

/** Public player URL for a channel. */
function playerURL(id) {
  return `/player/${encodeURIComponent(id)}`;
}

// What each decrypt warning kind means for the operator. The server's message
// is kept as the second line; a kind this page does not know says only that
// the content cannot be decrypted, with the kind beside the message.
const DECRYPT_SENTENCE = new Map([
  ['missing_key', '缺少這些 KID 的解密金鑰，內容維持加密或被略過。請在下方的「解密金鑰」新增。'],
  ['unsupported_scheme', '不支援這種加密方式，內容維持加密。'],
  ['malformed', '加密資料的格式有問題，無法解密。'],
  ['key_unmatched', '這些金鑰還沒有任何內容用到，請確認 KID 是否正確。'],
  ['conversion_failed', '已存的內容沒能轉成明文，仍然維持加密。'],
  ['hls_closed', '還有內容維持加密，所以這個頻道不提供 HLS。'],
]);

/** One decrypt warning as a note entry: what it means, where, and the server's words. */
function decryptWarningEntry(w) {
  const where = w.adaptation_set ? `（時段 ${w.period || '—'}、軌道群組 ${w.adaptation_set}）` : '';
  const kids = w.kids && w.kids.length ? `（KID：${w.kids.join('、')}）` : '';
  const sentence = DECRYPT_SENTENCE.get(w.kind);
  return fmt.noteEntry(`解密警告${where}：${sentence || '無法解密。'}${kids}`, sentence ? w.message : `${w.kind}: ${w.message}`);
}

// What a source error says about the stage that failed. The server's message
// is free-form, so it is kept as the second line.
const SOURCE_ERROR_SENTENCE = new Map([
  ['manifest', '來源異常：無法讀取來源的 MPD，gateway 會持續重試。'],
  ['playlist', '來源異常：無法讀取來源的播放清單，gateway 會持續重試。'],
]);

/** The source error of a running channel as a note entry. */
function sourceErrorEntry(err) {
  return fmt.noteEntry(SOURCE_ERROR_SENTENCE.get(err.stage) || '來源異常，gateway 會持續重試。', err.message);
}

// What failed in the segment pipeline, by stage.
const SEGMENT_STAGE_TEXT = new Map([
  ['fetch', '下載片段失敗'],
  ['init', '讀取初始化片段失敗'],
  ['decrypt', '解密片段失敗'],
  ['validate', '片段內容不正確'],
  ['write', '片段寫入磁碟失敗'],
]);

/** The last segment error as a note entry. */
function segmentErrorEntry(err) {
  const what = SEGMENT_STAGE_TEXT.get(err.stage) || '處理片段失敗';
  const where = err.rep_id ? `（${err.rep_id} #${err.seg_no}）` : '';
  return fmt.noteEntry(`最近一次片段錯誤：${what}${where}`, err.message);
}

/**
 * The VOD build's warnings as one entry: how many, what they mean for the
 * channel, and each warning's own words (free-form, with no code) below.
 */
function vodWarningEntry(warnings, failed) {
  const n = warnings.length;
  return fmt.noteEntry(failed
    ? `轉成 VOD 失敗，過程中有 ${n} 個問題。`
    : `已轉成 VOD，但過程中有 ${n} 個問題，部分內容可能無法播放，或在重啟後遺失。`, ...warnings);
}

// The origin's own end-of-stream signal, by origin_type.
const ORIGIN_LABEL = new Map([['dynamic', '來源直播中'], ['static', '來源已結束']]);

/** Renders the origin's end-of-stream signal, or '' when it has not said. */
export function sourceLabel(src) {
  if (!src) return '';
  if (src.origin_type) return ORIGIN_LABEL.get(src.origin_type) || '';
  if (src.poll_targets) {
    return `已結束 ${fmt.int(src.ended_targets || 0)}/${fmt.int(src.poll_targets)} 個播放清單`;
  }
  return '';
}

/** Whether the server accepts action for this channel now (status.actions). */
function canDo(status, action) {
  return (status.actions || []).includes(action);
}

/**
 * Whether a channel is running but unwell: its VOD build failed, or its
 * origin reports a source error. A channel that is not running is not
 * degraded.
 */
export function isDegraded(status) {
  const mode = status.mode || 'live';
  return !!(status.running && (mode === 'vod_failed' || status.progress?.source_error));
}

/**
 * The groups the channel list is laid out in, in the order they are shown.
 * The first two are both running: the page summary's 執行中 counts them
 * together, so the second is named for what sets it apart.
 */
const GROUPS = [
  { key: 'attention', label: '需要處理' },
  { key: 'healthy', label: '正常' },
  { key: 'stopped', label: '未執行' },
];

/** The group a channel's row sits in. */
function groupOf(status) {
  if (!status.running) return 'stopped';
  return isDegraded(status) ? 'attention' : 'healthy';
}

/**
 * The channel list as groups, in display order: [{ key, label, ids }]. What
 * needs someone comes first, so a problem is on screen without scrolling or
 * filtering, and channels that are not running come last. Ids are sorted
 * within a group; a group with no channel is left out.
 */
export function groupChannels(data) {
  const ids = Object.keys(data).sort();
  return GROUPS
    .map(g => ({ ...g, ids: ids.filter(id => groupOf(data[id].status || {}) === g.key) }))
    .filter(g => g.ids.length > 0);
}

/** The sort the list starts in, and returns to: by id inside each group. */
export const DEFAULT_SORT = { key: '', dir: '' };

/**
 * The sort after the header cell for `key` is clicked: that column ascending,
 * again descending, a third time the default order.
 */
export function nextSort(sort, key) {
  if (sort.key !== key) return { key, dir: 'asc' };
  if (sort.dir === 'asc') return { key, dir: 'desc' };
  return DEFAULT_SORT;
}

/** The aria-sort value of the header cell for `key` under `sort`. */
export function ariaSort(sort, key) {
  if (sort.key !== key) return 'none';
  return sort.dir === 'desc' ? 'descending' : 'ascending';
}

/**
 * What a column sorts by, as the row shows it: the text of the channel's name,
 * or the number in its figure cell. null when the cell shows a dash, which
 * sorts after every figure, in either direction.
 */
function sortValue(key, id, { config, status }) {
  const cfg = config || {};
  const st = status || {};
  const p = st.progress;
  const live = !!st.running && (st.mode || 'live') === 'live' && !!p;
  const positive = n => (Number(n) > 0 ? Number(n) : null);
  switch (key) {
    case 'name': return cfg.title || id;
    case 'rate': return live ? positive(p.segments_per_sec) : null;
    case 'bw': return live ? positive(p.bytes_per_sec) : null;
    case 'stored': return st.running && p && p.bytes_stored != null ? Number(p.bytes_stored) : null;
    default: return null;
  }
}

/**
 * The groups with their ids in the order `sort` asks for, each group on its
 * own: a sort never moves a channel into another group. Ties, and channels
 * with no value, keep id order. The default sort returns the groups as given.
 */
export function sortGroups(groups, data, sort) {
  if (!sort.key) return groups;
  const sign = sort.dir === 'desc' ? -1 : 1;
  return groups.map(g => {
    const value = new Map(g.ids.map(id => [id, sortValue(sort.key, id, data[id])]));
    const ids = g.ids.slice().sort((a, b) => {
      const x = value.get(a), y = value.get(b);
      if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
      const by = sort.key === 'name' ? x.localeCompare(y, 'zh-Hant') : x - y;
      return sign * by;
    });
    return { ...g, ids };
  });
}

/** What a button of `action` carries while that action is in flight, and what clears it. */
function busyAttrs(busy, action) {
  const on = !!action && busy.includes(action);
  return { disabled: on ? '' : null, 'aria-busy': on ? 'true' : null };
}

/**
 * The one action a channel's state calls for, or null when it is fine as it is.
 * Restart doubles as "start" on a stopped channel; a failed rebuild retries
 * with the same stopped ingest and recorded files; only a running VOD channel
 * has stored segments to export. Every action must be one the server offers.
 * `remedy` marks an action that puts the channel right: its row carries it,
 * solid. An export is a choice, and sits with the other buttons of the detail.
 */
function primaryAction(status, degraded) {
  const remedy = action => ({ action, label: actionLabel(action, status), remedy: true });
  if (!status.running) return canDo(status, 'restart') ? remedy('restart') : null;
  if (status.mode === 'vod_failed' && canDo(status, 'transition_to_vod')) return remedy('vod');
  if (degraded && canDo(status, 'restart')) return remedy('restart');
  if (canDo(status, 'export')) return { action: 'export', label: '匯出', remedy: false };
  return null;
}

/**
 * The row and the detail of one channel: { refs, root }.
 *
 * refs maps a data-f name to what to write there: text, entries (a note's
 * sentences, each with the server's words below it: fmt.noteEntry), hidden,
 * attrs (a null value removes the attribute), variant (the variable class
 * beside fixed ones) and cls (the whole class name). root holds the channel
 * element's filter, group and search keys and its state classes.
 *
 * exports is the channel's Exports, newest first, or undefined when the poll
 * brought no news of them (the fetch failed); the Exports box and its count are
 * then left as they are. The rows are filled in by items.js.
 *
 * busy lists the actions (their data-action names) whose request for this
 * channel is in flight: each button of such an action is disabled and marked
 * aria-busy, which the stylesheet draws as a spinner.
 */
export function itemView(id, cfg, status, exports, busy = []) {
  const refs = {};
  const set = (name, props) => {
    const prev = refs[name] || {};
    refs[name] = { ...prev, ...props, ...(props.attrs ? { attrs: { ...prev.attrs, ...props.attrs } } : {}) };
  };

  // A channel with no title shows its id as the title, and no second id.
  set('title', { text: cfg.title || id });
  set('id', { text: id, hidden: !cfg.title });
  // The detail's own copy, for the widths where the row has no room for the id.
  set('detailId', { text: id });
  // The detail's line is too narrow for a whole URL: it shows the two parts
  // that tell sources apart, and the tooltip has the rest.
  const source = fmt.splitURL(cfg.source_url);
  set('url', { attrs: { title: cfg.source_url || '' } });
  set('urlHead', { text: source.head });
  set('urlTail', { text: source.tail });

  // The row has the source tag; the detail repeats it where the row has none.
  const srcTag = { variant: { fixed: 'tag src', cls: fmt.sourceClass(cfg.source_type) }, text: fmt.sourceLabel(cfg.source_type) };
  set('sourceBadge', srcTag);
  set('detailSourceBadge', srcTag);

  const mode = status.mode || 'live';
  const degraded = isDegraded(status);
  const group = groupOf(status);

  // One tag carries the whole state: a channel that is not running has no
  // mode worth showing, and a degraded one is still running, so the warning replaces the
  // mode rather than sitting beside it.
  let tagClass, tagText;
  if (!status.running) {
    // The operator's stop and a start that failed look alike on the list, but
    // only the first is something the operator did.
    tagClass = 'stopped'; tagText = fmt.modeLabel(status.stopped ? 'stopped' : 'not_running');
  } else if (degraded && mode !== 'vod_failed') {
    tagClass = 'degraded'; tagText = fmt.modeLabel('degraded');
  } else {
    tagClass = fmt.modeClass(mode); tagText = fmt.modeLabel(mode);
  }
  set('modeBadge', { variant: { fixed: 'tag', cls: tagClass }, text: tagText });

  // A channel that is not running answers every public endpoint as one that is
  // not there (ADR-0018), so its player would only say so.
  set('playLink', { hidden: !status.running, attrs: { href: playerURL(id) } });

  // The row carries the action that puts the channel right (start, restart,
  // retry); the detail carries edit, stop, an export, and everything else in
  // the "more" menu.
  const primary = primaryAction(status, degraded);
  const remedy = !!primary && primary.remedy;
  // Stop is a button of its own, not the headline: a running channel is
  // usually fine, and stopping it is an act, not a remedy.
  set('stopBtn', { hidden: !canDo(status, 'stop'), attrs: busyAttrs(busy, 'stop') });
  set('primaryBtn', { hidden: !remedy, variant: { fixed: 'btn', cls: 'btn-main' }, attrs: busyAttrs(busy, remedy ? primary.action : null) });
  set('detailPrimaryBtn', { hidden: !primary || remedy });
  if (primary) {
    const to = remedy ? 'primaryBtn' : 'detailPrimaryBtn';
    set(to, { attrs: { 'data-action': primary.action }, text: primary.label });
  }
  const inMenu = action => action !== (primary && primary.action);
  const showRestart = status.running && canDo(status, 'restart') && inMenu('restart');
  const showVod = canDo(status, 'transition_to_vod') && inMenu('vod');
  const showRestore = canDo(status, 'restore_to_live');
  // Export is a VOD channel's headline, unless a source error makes restart
  // the headline instead; then it must still be reachable here.
  const showExport = canDo(status, 'export') && inMenu('export');
  set('menuRestart', { hidden: !showRestart, attrs: busyAttrs(busy, 'restart') });
  set('menuVod', { hidden: !showVod, attrs: busyAttrs(busy, 'vod') });
  set('menuRestore', { hidden: !showRestore, attrs: busyAttrs(busy, 'restore-live') });
  set('menuExport', { hidden: !showExport });
  set('menuSep', { hidden: !(showRestart || showVod || showRestore || showExport) });

  // Keys can be added to a DASH channel that decrypts; the list shows KIDs only.
  const kids = cfg.content_key_ids || [];
  set('keysBox', { hidden: !canDo(status, 'add_keys') });
  set('keysSummary', { text: `解密金鑰（${kids.length}）` });
  set('keyIds', { text: kids.join('\n') });

  const headline = progressView(set, status);
  exportProgressView(set, status.export);
  diskUsageView(set, status.disk);
  set('historyLine', { text: status.history ? fmt.historyText(status.history) : '' });
  historyTrimView(set, cfg, status.history);
  ingestHoldView(set, status.ingest_hold);
  startFailureView(set, status);

  // A row says how many warnings its detail holds, and a channel that needs
  // someone says why in a sentence instead: the warnings are in the detail.
  const warns = warningCount(refs);
  set('warnCount', { text: `${warns} 則警告`, hidden: warns === 0 || group === 'attention' });
  const sentence = group === 'attention' ? attentionSentence(refs, status, headline) : '';
  set('rowNote', { text: sentence, hidden: !sentence });

  const tracks = status.tracks || [];
  set('tracksBox', { hidden: tracks.length === 0 });
  set('tracksSummary', { text: `每軌明細（${tracks.length}）` });

  if (exports) {
    set('exportsBox', { hidden: exports.length === 0 });
    set('exportsSummary', { text: `匯出檔案（${exports.length}）` });
  }

  return {
    refs,
    // Filter and search keys, read by main.js without re-parsing the payload.
    root: {
      mode: !status.running ? 'stopped' : mode,
      degraded: degraded ? '1' : '',
      group,
      search: `${cfg.title || ''} ${cfg.source_url || ''} ${id}`.toLowerCase(),
      classes: { degraded, stopped: !status.running },
    },
  };
}

/**
 * How many sentences the detail's warning notes hold (the .note.warn ones):
 * a segment error, the VOD build's warnings (one sentence over them all), each
 * decrypt warning, a held ingest, a failed start, a history over its limit. Counted from what
 * the view writes, so the row cannot say a number the detail does not show.
 */
function warningCount(refs) {
  const shown = name => refs[name] && refs[name].hidden === false;
  const entries = name => (shown(name) && refs[name].entries ? refs[name].entries.length : 0);
  return entries('segError') + entries('vodWarning') + entries('decryptWarning')
    + (shown('ingestHold') ? 1 : 0) + (shown('startFailure') ? 1 : 0) + (shown('historyOver') ? 1 : 0);
}

/** The headline of a failed VOD build: the row's sentence when nothing says more. */
const VOD_FAILED_HEADLINE = '轉成 VOD 失敗，可以重試';

/**
 * The one sentence a row in 需要處理 shows under its line: the source error's
 * sentence; else, for a failed VOD build, the first sentence of the VOD
 * warning note; else the headline of the state. The server's own words are
 * left to the detail.
 */
function attentionSentence(refs, status, headline) {
  const first = name => (refs[name] && refs[name].hidden === false && refs[name].entries ? refs[name].entries[0].text : '');
  const fromSource = first('sourceError');
  if (fromSource) return fromSource;
  if ((status.mode || 'live') === 'vod_failed') return first('vodWarning') || VOD_FAILED_HEADLINE;
  return headline;
}

/**
 * One track of the per-track table: { refs } over the track row template.
 * detail says what the track is, in one line: its type, its spec and its
 * language or name, leaving out what the manifest did not give.
 */
export function trackRowView(t) {
  const spec = fmt.trackSpec(t);
  return {
    refs: {
      repId: { text: t.rep_id },
      detail: { text: [fmt.mediaLabel(t.media_type), spec === '—' ? '' : spec, t.language || t.name].filter(Boolean).join(' · ') },
      published: { text: fmt.int(t.published) },
      committed: { text: fmt.int(t.committed) },
      expired: { text: fmt.int(t.expired) },
      maxSegNo: { text: fmt.int(t.max_seg_no) },
    },
  };
}

/**
 * The progress of one channel: what its row's figure cells hold, the notes
 * about its source and segments, and the facts line of its detail. Returns the
 * headline of its state as text, which the row says in place of the figures a
 * channel of that state has none of.
 *
 * The mode decides the shape, and the important case is `live`: it gets
 * figures and no bar at all. A live stream has no total, and the bug this
 * replaces came from inventing a denominator for it — so the fix is to stop
 * dividing rather than to divide more carefully.
 *
 * The cells (擷取速率, 頻寬, 已存), by state:
 *   live              the three figures
 *   ingest, VOD       the headline over the rate and bandwidth cells; 已存
 *   vod_failed        a dash in the rate and bandwidth cells; 已存
 *   not running       a dash in each
 * A figure the gateway did not send is a dash, never 0.
 */
function progressView(set, status) {
  const p = status.progress;
  const mode = status.mode || 'live';
  const running = !!status.running;

  // A VOD completes even when a restart-safety step fails; say what a restart
  // may lose rather than hiding it behind a finished progress line. A failed
  // attempt keeps its warnings too, since they may explain the failure.
  const vodWarnings = running ? status.vod_warnings || [] : [];
  set('vodWarning', { hidden: vodWarnings.length === 0 });
  if (vodWarnings.length) {
    set('vodWarning', { entries: [vodWarningEntry(vodWarnings, mode === 'vod_failed')] });
  }

  // A DASH decrypt channel says what it keeps encrypted, and why it is not
  // served as HLS, in every mode.
  const decryptWarnings = running ? status.decrypt_warnings || [] : [];
  set('decryptWarning', { hidden: decryptWarnings.length === 0 });
  if (decryptWarnings.length) {
    set('decryptWarning', { entries: decryptWarnings.map(decryptWarningEntry) });
  }

  const live = mode === 'live' && running && !!p;
  // The states whose headline stands over the rate and bandwidth cells.
  const headed = running && (mode === 'static_ingesting' || mode === 'transitioning' || mode === 'vod');
  set('cellHead', { hidden: !headed });
  set('cellRate', { hidden: headed });
  set('cellBw', { hidden: headed });

  figure(set, 'cellRate', 'statRate', 'statRateU', live ? fmt.segRate(p.segments_per_sec) : '');
  figure(set, 'cellBw', 'statBw', 'statBwU', live ? fmt.byteRate(p.bytes_per_sec) : '');
  figure(set, 'cellStored', 'statBytes', 'statBytesU', running && p && p.bytes_stored != null ? fmt.bytes(p.bytes_stored) : '');
  // The uptime is not 0 when the gateway did not say: a running channel
  // without a start time shows a dash, and one that is not running, nothing.
  set('rowUp', { text: running ? (p && fmt.since(p.started_at)) || '—' : '' });

  const head = headline => {
    set('progMain', { text: headline.main });
    set('progUnit', { text: headline.unit || '' });
    set('progBar', headline.bar || { hidden: true });
    const text = `${headline.main}${headline.unit ? ` ${headline.unit}` : ''}`;
    // The cell cuts what does not fit; the tooltip has all of it.
    set('cellHead', { attrs: { title: text, 'data-none': headline.main === '—' ? '' : null } });
    return text;
  };

  if (!running || !p) {
    set('factSegs', { text: '' });
    ['metaRate', 'metaEta', 'metaQueue', 'metaUptime', 'metaSource', 'metaExtra']
      .forEach(k => set(k, { text: '' }));
    return head({ main: '—' });
  }

  const stored = p.segments_stored || 0;
  const total = p.total_segments || 0;
  const hasTotal = !!p.total_known && total > 0 && !p.total_capped;
  let headlineText = '';

  if (mode === 'static_ingesting' && p.total_known && total > 0) {
    // A capped total is a floor, so it is shown with a ≥ and drives no bar.
    if (p.total_capped) {
      headlineText = head({ main: `${fmt.int(stored)} / ≥${fmt.int(total)}`, unit: '段（來源數量過大，總數為下限）' });
    } else {
      headlineText = head({
        main: `${fmt.int(stored)} / ${fmt.int(total)}`,
        unit: `段（${fmt.pct(stored, total)}%）`,
        bar: {
          hidden: false,
          attrs: { max: String(total), value: String(Math.min(stored, total)) },
          variant: { fixed: 'prog-bar', cls: stored >= total ? 'done' : '' },
        },
      });
    }
  } else if (mode === 'vod_failed') {
    headlineText = VOD_FAILED_HEADLINE;
    // No figures come with a failed build; its headline is the row's sentence.
    set('progMain', { text: headlineText });
    set('progUnit', { text: '' });
    set('progBar', { hidden: true });
  } else if (mode === 'transitioning') {
    // Completion includes draining downloads and rebuilding the index; there
    // is no reliable percentage for the whole operation.
    headlineText = head({ main: '正在轉成 VOD…', bar: { hidden: false, attrs: { value: null }, variant: { fixed: 'prog-bar', cls: '' } } });
  } else if (mode === 'vod') {
    headlineText = head({
      main: `完成 · ${fmt.int(stored)}`,
      unit: hasTotal && total !== stored ? `/ ${fmt.int(total)} 段` : '段',
    });
  } else if (!live) {
    // An ingest whose total is not known yet: a cumulative count, no bar.
    headlineText = head({ main: `已處理 ${fmt.int(stored)}`, unit: `段 · ${fmt.bytes(p.bytes_stored || 0)}` });
  } else {
    headlineText = `已處理 ${fmt.int(stored)} 段`;
    set('progMain', { text: '' });
    set('progUnit', { text: '' });
    set('progBar', { hidden: true });
  }

  // ── facts line of the detail ──
  // A live channel has no headline to count by, so the detail says how many
  // segments it has handled; the rate is in its row.
  set('factSegs', { text: live ? `已處理 ${fmt.int(stored)} 段` : '' });
  // Live shows the rate in its row, so the line leaves it out.
  const rate = live ? '' : fmt.segRate(p.segments_per_sec);
  const bps = fmt.byteRate(p.bytes_per_sec);
  set('metaRate', { text: rate ? (bps ? `${rate}（${bps}）` : rate) : '' });

  set('metaEta', { text: p.eta_seconds != null ? `剩餘約 ${fmt.duration(p.eta_seconds)}` : '' });

  set('metaQueue', { text: p.queue_depth ? `佇列 ${fmt.int(p.queue_depth)}` : '' });

  // The row has the uptime on a wide screen; the detail has it where the row
  // has no room for it.
  const up = fmt.since(p.started_at);
  set('metaUptime', { text: up ? `已執行 ${up}` : '' });

  // Why the channel has or has not settled into VOD: the origin's own
  // end-of-stream signal. A single playlist that never reaches ENDLIST holds
  // the whole channel in live, and this line is what names it.
  set('metaSource', { text: sourceLabel(status.source_status) });

  // Only surface failures and drops when there are some: a permanent "0 失敗"
  // is noise that trains the eye to skip the line where it matters.
  const extra = [];
  if (p.segments_dropped) extra.push(`已放棄 ${fmt.int(p.segments_dropped)} 段`);
  if (p.segments_failed) extra.push(`失敗 ${fmt.int(p.segments_failed)} 次`);
  set('metaExtra', { text: extra.join(' · ') });

  // ── errors ──
  const srcErr = p.source_error;
  set('sourceError', { hidden: !srcErr });
  if (srcErr) {
    set('sourceError', { entries: [sourceErrorEntry(srcErr)] });
  }

  const segErr = p.last_segment_error;
  set('segError', { hidden: !segErr });
  if (segErr) {
    set('segError', { entries: [segmentErrorEntry(segErr)] });
  }
  return headlineText;
}

/**
 * A formatted quantity such as "1.3 MiB/秒" as a figure and a smaller unit, in
 * the cell named cellRef. A quantity that is idle or missing formats as '' and
 * shows as a dash; the cell is marked, so a phone can leave it out.
 */
function figure(set, cellRef, numRef, unitRef, formatted) {
  const at = formatted.lastIndexOf(' ');
  set(numRef, { text: formatted ? formatted.slice(0, at) : '—' });
  set(unitRef, { text: formatted ? formatted.slice(at + 1) : '' });
  set(cellRef, { attrs: { 'data-none': formatted ? null : '' } });
}

/**
 * The newest Export of the channel, in any state, as one line and a bar. The
 * bar is determinate only while a running Export reports a total; its list of
 * files and their buttons are the detail's Exports box, drawn by items.js.
 */
function exportProgressView(set, job) {
  set('exportBox', { hidden: !job });
  if (!job) return;
  set('exportLine', { text: fmt.exportLine(job) });
  const running = job.state === 'running';
  set('exportBar', { hidden: !running });
  if (!running) return;
  const pc = fmt.exportPercent(job);
  if (pc == null) {
    set('exportBar', { attrs: { value: null } });
  } else {
    set('exportBar', { attrs: { max: '100', value: String(pc) } });
  }
}

/**
 * What a limited channel has deleted since it started, and, when it is over
 * its limit, that the live window keeps it there. Other modes, and a limited
 * channel that has deleted nothing, show neither. The history line itself is
 * there only when it says something a default would not: the channel sets its
 * own history, or something was deleted, or it is over its limit.
 */
function historyTrimView(set, cfg, history) {
  const limited = !!history && history.mode === 'limited';
  const files = limited ? Number(history.trimmed_files) || 0 : 0;
  set('historyTrimmed', {
    hidden: files <= 0,
    text: files > 0 ? `已刪除 ${fmt.int(files)} 個舊片段（${fmt.bytes(history.trimmed_bytes)}）` : '',
  });
  const over = limited && !!history.over_limit;
  set('historyOver', { hidden: !over, text: over ? '容量超過上限，直播視窗內的片段不會刪除' : '' });
  set('historyBox', { hidden: !(cfg.history || files > 0 || over) });
}

/** Why a channel's ingest is held, by the reason the status gives. */
const HOLD_REASON = { low_disk_space: '磁碟空間不足' };

/**
 * A held ingest is the gateway's doing, not a fault of the channel: the detail
 * says so in the warning box and keeps its mode badge and its group. A reason
 * this page has no words for still reads as held.
 */
function ingestHoldView(set, hold) {
  set('ingestHold', { hidden: !hold });
  if (!hold) return;
  const reason = HOLD_REASON[hold.reason];
  const when = fmt.shortTime(hold.since);
  set('ingestHold', {
    text: `擷取暫停${reason ? `：${reason}` : ''}${when ? `（自 ${when} 起）` : ''}`,
    attrs: { title: fmt.fullTime(hold.since) || null },
  });
}

/**
 * Why a channel that is not running did not start: the gateway's words for
 * its last failed start, kept until a start works. The channel stays where it
 * is, in 未執行 with its 啟動 button; this is the one place that says why. It
 * is the detail's only note about a channel that is not running, so unlike
 * the notes progressView writes, it is not hidden with the rest of that
 * state. A running channel never shows it, whatever its status carries.
 */
function startFailureView(set, status) {
  const failure = !status.running && status.start_failure;
  set('startFailure', { hidden: !failure });
  if (!failure) return;
  const when = fmt.shortTime(failure.at);
  set('startFailure', {
    entries: [fmt.noteEntry(`上次啟動失敗${when ? `（${when}）` : ''}`, failure.message)],
    attrs: { title: fmt.fullTime(failure.at) || null },
  });
}

/**
 * What the channel holds on disk, its Exports apart. Unlike 已存
 * (bytes written since the channel last started) it counts what is there now,
 * and it is absent from the status until the first measurement has finished:
 * that says 計算中, never 0. Exports are named only when there are some.
 */
function diskUsageView(set, disk) {
  set('diskMeasuring', { hidden: !!disk });
  set('diskFigures', { hidden: !disk });
  if (!disk) return;
  set('diskData', { text: fmt.bytes(disk.data_bytes) });
  set('diskExport', { text: fmt.bytes(disk.export_bytes) });
  set('diskExportBox', { hidden: !(disk.export_bytes > 0) });
}

/**
 * Aggregates one poll response for the page summary and filter counts.
 * Pure: reads the payload only, so main.js can render it however it likes.
 */
export function summarize(data) {
  const s = {
    total: 0, running: 0, degraded: 0,
    live: 0, ingesting: 0, vod: 0, transition: 0, stopped: 0,
    bytesPerSec: 0,
  };
  Object.keys(data).forEach(id => {
    const st = data[id].status || {};
    const p = st.progress || {};
    s.total++;
    if (!st.running) { s.stopped++; return; }
    s.running++;
    const mode = st.mode || 'live';
    if (mode === 'live') s.live++;
    else if (mode === 'static_ingesting') s.ingesting++;
    else if (mode === 'vod') s.vod++;
    else if (mode === 'transitioning') s.transition++;
    if (isDegraded(st)) s.degraded++;
    s.bytesPerSec += Number(p.bytes_per_sec) || 0;
  });
  return s;
}
