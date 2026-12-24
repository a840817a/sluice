// What a channel's row and detail show, decided from one poll's config and
// status.
//
// Nothing here touches the DOM. itemView returns, per data-f ref of the
// channel's template, the values to write; items.js applies them. The same
// refs are written for every state of a channel, apart from the Exports ones
// (see itemView). A property a ref leaves out keeps whatever the row and the
// detail already show, so a hidden ref can hold old text or entries.

import { actionLabel } from './channel-actions.mjs';
import * as fmt from './format.mjs';
import { t, language } from './i18n.mjs';

/** Public player URL for a channel. */
function playerURL(id) {
  return `/player/${encodeURIComponent(id)}`;
}

// What each decrypt warning kind means for the operator is the catalogue's
// `decrypt:<kind>`. The server's message is kept as the second line; a kind
// this page does not know says only that the content cannot be decrypted,
// with the kind beside the message.

/** One decrypt warning as a note entry: what it means, where, and the server's words. */
function decryptWarningEntry(w) {
  const sentence = fmt.codeText('decrypt', w.kind);
  return fmt.noteEntry(
    t('decryptLine', w.adaptation_set ? w.period || '—' : '', w.adaptation_set || '', sentence || t('decryptUnknown'), w.kids || []),
    sentence ? w.message : `${w.kind}: ${w.message}`);
}

// What a source error says about the stage that failed is the catalogue's
// `sourceError:<stage>`. The server's message is free-form, so it is kept as
// the second line.

/** The source error of a running channel as a note entry. */
function sourceErrorEntry(err) {
  return fmt.noteEntry(fmt.codeText('sourceError', err.stage) || t('sourceErrorDefault'), err.message);
}

// What failed in the segment pipeline, by stage, is the catalogue's
// `segStage:<stage>`.

/** The last segment error as a note entry. */
function segmentErrorEntry(err) {
  const what = fmt.codeText('segStage', err.stage) || t('segStageDefault');
  return fmt.noteEntry(t('segmentErrorLine', what, err.rep_id || '', err.seg_no), err.message);
}

/**
 * The VOD build's warnings as one entry: how many, what they mean for the
 * channel, and each warning's own words (free-form, with no code) below.
 */
function vodWarningEntry(warnings, failed) {
  const n = warnings.length;
  return fmt.noteEntry(failed ? t('vodWarningFailed', n) : t('vodWarningDone', n), ...warnings);
}

// The origin's own end-of-stream signal, by origin_type, is the catalogue's
// `origin:<type>`.

/** Renders the origin's end-of-stream signal, or '' when it has not said. */
export function sourceLabel(src) {
  if (!src) return '';
  if (src.origin_type) return fmt.codeText('origin', src.origin_type) || '';
  if (src.poll_targets) {
    return t('playlistsEnded', fmt.int(src.ended_targets || 0), fmt.int(src.poll_targets), Number(src.poll_targets));
  }
  return '';
}

/** Whether the server accepts action for this channel now (status.actions). */
function canDo(status, action) {
  return (status.actions || []).includes(action);
}

/**
 * What a status says the channel is doing, as { mode, running, progress }: a
 * status that names no mode is read as live, and progress is the figures of a
 * running channel, null when it is not running or has sent none.
 */
function stateOf(status) {
  const running = !!status.running;
  return { mode: status.mode || 'live', running, progress: (running && status.progress) || null };
}

/**
 * Whether a channel is running but unwell: its VOD build failed, or its
 * origin reports a source error. A channel that is not running is not
 * degraded.
 */
export function isDegraded(status) {
  const { mode, running, progress } = stateOf(status);
  return running && (mode === 'vod_failed' || !!progress?.source_error);
}

/**
 * The groups the channel list is laid out in, in the order they are shown;
 * each one's heading is the catalogue's `group:<key>`. The first two are both
 * running: the page summary's "running" counts them together, so the second
 * is named for what sets it apart.
 */
const GROUP_KEYS = ['attention', 'healthy', 'stopped'];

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
  return GROUP_KEYS
    .map(key => ({ key, label: t(`group:${key}`), ids: ids.filter(id => groupOf(data[id].status || {}) === key) }))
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
  const { mode, progress } = stateOf(status || {});
  const live = mode === 'live' && !!progress;
  const positive = n => (Number(n) > 0 ? Number(n) : null);
  switch (key) {
    case 'name': return cfg.title || id;
    case 'rate': return live ? positive(progress.segments_per_sec) : null;
    case 'bw': return live ? positive(progress.bytes_per_sec) : null;
    case 'stored': return progress?.bytes_stored != null ? Number(progress.bytes_stored) : null;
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
      const by = sort.key === 'name' ? x.localeCompare(y, language()) : x - y;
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
  if (canDo(status, 'export')) return { action: 'export', label: t('actionExport'), remedy: false };
  return null;
}

/**
 * The row and the detail of one channel: { refs, root }.
 *
 * refs maps a data-f name to what to write there: text, entries (a note's
 * sentences, each with the server's words below it: fmt.noteEntry), hidden,
 * attrs (a null value removes the attribute), variant (the variable class
 * beside fixed ones) and cls (the whole class name). root holds the channel's
 * filter, group and search keys and the state classes of its element.
 *
 * exports is the channel's Exports, newest first, or undefined when the poll
 * brought no news of them (the fetch failed); the Exports box and its count are
 * then left out of refs, and keep what they show. Every other ref is in refs
 * whatever the channel's state. The rows are filled in by items.js.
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

  const { mode } = stateOf(status);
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
  set('keysSummary', { text: t('keysSummary', kids.length) });
  set('keyIds', { text: kids.join('\n') });

  notesView(set, status);
  const headline = headlineView(set, status);
  factsView(set, status);
  exportProgressView(set, status.export);
  diskUsageView(set, status.disk);
  set('historyLine', { text: status.history ? fmt.historyText(status.history) : '' });
  historyTrimView(set, cfg, status.history);
  ingestHoldView(set, status.ingest_hold);
  startFailureView(set, status);

  // A row says how many warnings its detail holds, and a channel that needs
  // someone says why in a sentence instead: the warnings are in the detail.
  const warns = warningCount(refs);
  set('warnCount', { text: t('warnCount', warns), hidden: warns === 0 || group === 'attention' });
  const sentence = group === 'attention' ? attentionSentence(refs, status, headline) : '';
  set('rowNote', { text: sentence, hidden: !sentence });

  const tracks = status.tracks || [];
  set('tracksBox', { hidden: tracks.length === 0 });
  set('tracksSummary', { text: t('tracksSummary', tracks.length) });

  if (exports) {
    set('exportsBox', { hidden: exports.length === 0 });
    set('exportsSummary', { text: t('exportsSummary', exports.length) });
  }

  return {
    refs,
    // Filter, search and group keys (matchesFilter, and items.js for the group
    // headings), so that filtering does not read the payload again.
    root: {
      mode: !status.running ? 'stopped' : mode,
      degraded: degraded ? '1' : '',
      group,
      search: `${cfg.title || ''} ${cfg.source_url || ''} ${id}`.toLowerCase(),
      classes: { degraded, stopped: !status.running },
    },
  };
}

/** A chip's name → the item mode it shows. 'all' and 'degraded' are not modes. */
const FILTER_MODE = {
  live: 'live',
  ingesting: 'static_ingesting',
  vod: 'vod',
  stopped: 'stopped',
};

/**
 * Whether an item passes the active chip and the search box. The first argument
 * is the root keys of its view (itemView), of which mode, degraded and search
 * are read; `query` is already trimmed and lower-cased.
 */
export function matchesFilter({ mode, degraded, search }, filter, query) {
  let ok = true;
  if (filter === 'degraded') ok = !!degraded;
  else if (filter !== 'all') ok = mode === FILTER_MODE[filter];
  if (ok && query) ok = (search || '').includes(query);
  return ok;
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

/**
 * The one sentence a row in the needs-attention group shows under its line: the source error's
 * sentence; else, for a failed VOD build, the first sentence of the VOD
 * warning note; else the headline of the state (for a failed VOD build, the row's sentence when nothing says more). The server's own words are
 * left to the detail.
 */
function attentionSentence(refs, status, headline) {
  const first = name => (refs[name] && refs[name].hidden === false && refs[name].entries ? refs[name].entries[0].text : '');
  const fromSource = first('sourceError');
  if (fromSource) return fromSource;
  if (stateOf(status).mode === 'vod_failed') return first('vodWarning') || t('vodFailedHeadline');
  return headline;
}

/**
 * One track of the per-track table: { refs } over the track row template.
 * detail says what the track is, in one line: its type, its spec and its
 * language or name, leaving out what the manifest did not give.
 */
export function trackRowView(track) {
  const spec = fmt.trackSpec(track);
  return {
    refs: {
      repId: { text: track.rep_id },
      detail: { text: [fmt.mediaLabel(track.media_type), spec === '—' ? '' : spec, track.language || track.name].filter(Boolean).join(' · ') },
      published: { text: fmt.int(track.published) },
      committed: { text: fmt.int(track.committed) },
      expired: { text: fmt.int(track.expired) },
      maxSegNo: { text: fmt.int(track.max_seg_no) },
    },
  };
}

/** A note's ref: shown with its entries, or hidden when there are none. */
function note(entries) {
  return entries.length ? { hidden: false, entries } : { hidden: true };
}

/**
 * The notes of the detail about the VOD build, decryption, the source and the
 * segments. All four are hidden for a channel that is not running, and the
 * last two for one that has sent no progress.
 */
function notesView(set, status) {
  const { mode, running, progress } = stateOf(status);

  // A VOD completes even when a restart-safety step fails; say what a restart
  // may lose rather than hiding it behind a finished progress line. A failed
  // attempt keeps its warnings too, since they may explain the failure.
  const vodWarnings = running ? status.vod_warnings || [] : [];
  set('vodWarning', note(vodWarnings.length ? [vodWarningEntry(vodWarnings, mode === 'vod_failed')] : []));

  // A DASH decrypt channel says what it keeps encrypted, and why it is not
  // served as HLS, in every mode.
  const decryptWarnings = running ? status.decrypt_warnings || [] : [];
  set('decryptWarning', note(decryptWarnings.map(decryptWarningEntry)));

  const srcErr = progress?.source_error;
  set('sourceError', note(srcErr ? [sourceErrorEntry(srcErr)] : []));
  const segErr = progress?.last_segment_error;
  set('segError', note(segErr ? [segmentErrorEntry(segErr)] : []));
}

/**
 * A headline that stands over the rate and bandwidth cells: `text` is the
 * figure with its unit, which is also the cell's tooltip.
 */
function cellHeadline(main, unit = '', bar) {
  return { main, unit, bar, text: unit ? t('quantity', main, unit) : main, inCell: true };
}

/**
 * The headline of a channel's state: { main, unit, bar, text, inCell }. text is
 * what the row can say as a sentence; main, unit and bar are what the headline
 * cell holds; inCell marks a headline whose text is that cell's tooltip.
 *
 * The mode decides the shape, and the important case is `live`: it gets
 * figures and no bar at all. A live stream has no total, and the bug this
 * replaces came from inventing a denominator for it — so the fix is to stop
 * dividing rather than to divide more carefully.
 */
function headlineOf(status) {
  const { mode, progress: p } = stateOf(status);
  if (!p) return cellHeadline('—');

  const stored = p.segments_stored || 0;
  const total = p.total_segments || 0;

  if (mode === 'static_ingesting' && p.total_known && total > 0) {
    // A capped total is a floor, so it is shown with a ≥ and drives no bar.
    if (p.total_capped) {
      return cellHeadline(`${fmt.int(stored)} / ≥${fmt.int(total)}`, t('unitSegmentsCapped'));
    }
    return cellHeadline(`${fmt.int(stored)} / ${fmt.int(total)}`, t('unitSegmentsPct', fmt.pct(stored, total), total), {
      hidden: false,
      attrs: { max: String(total), value: String(Math.min(stored, total)) },
      variant: { fixed: 'prog-bar', cls: stored >= total ? 'done' : '' },
    });
  }
  if (mode === 'vod_failed') {
    // No figures come with a failed build; its headline is the row's sentence.
    const text = t('vodFailedHeadline');
    return { main: text, text };
  }
  if (mode === 'transitioning') {
    // Completion includes draining downloads and rebuilding the index; there
    // is no reliable percentage for the whole operation.
    return cellHeadline(t('progTransitioning'), '', { hidden: false, attrs: { value: null }, variant: { fixed: 'prog-bar', cls: '' } });
  }
  if (mode === 'vod') {
    const hasTotal = !!p.total_known && total > 0 && !p.total_capped;
    return cellHeadline(t('progVodDone', fmt.int(stored)),
      hasTotal && total !== stored ? t('unitSegmentsOfTotal', fmt.int(total), total) : t('unitSegments', stored));
  }
  if (mode !== 'live') {
    // An ingest whose total is not known yet: a cumulative count, no bar.
    return cellHeadline(t('progProcessed', fmt.int(stored)), t('unitSegmentsBytes', fmt.bytes(p.bytes_stored || 0), stored));
  }
  return { main: '', text: t('processedSegments', fmt.int(stored), stored) };
}

/**
 * The headline and the figure cells of a channel's row. Returns the headline
 * of its state as text, which the row says in place of the figures a channel
 * of that state has none of.
 *
 * The cells (ingest rate, bandwidth, stored), by state:
 *   live              the three figures
 *   ingest, VOD       the headline over the rate and bandwidth cells; stored
 *   vod_failed        a dash in the rate and bandwidth cells; stored
 *   not running       a dash in each
 * A figure the gateway did not send is a dash, never 0.
 */
function headlineView(set, status) {
  const { mode, running, progress: p } = stateOf(status);
  const headline = headlineOf(status);
  set('progMain', { text: headline.main });
  set('progUnit', { text: headline.unit || '' });
  set('progBar', headline.bar || { hidden: true });

  const live = mode === 'live' && !!p;
  // The states whose headline stands over the rate and bandwidth cells.
  const headed = running && (mode === 'static_ingesting' || mode === 'transitioning' || mode === 'vod');
  set('cellHead', {
    hidden: !headed,
    // The cell cuts what does not fit; the tooltip has all of it.
    ...(headline.inCell && { attrs: { title: headline.text, 'data-none': headline.main === '—' ? '' : null } }),
  });
  set('cellRate', { hidden: headed });
  set('cellBw', { hidden: headed });

  figure(set, 'cellRate', 'statRate', 'statRateU', live ? fmt.segRateParts(p.segments_per_sec) : null);
  figure(set, 'cellBw', 'statBw', 'statBwU', live ? fmt.byteRateParts(p.bytes_per_sec) : null);
  figure(set, 'cellStored', 'statBytes', 'statBytesU', p && p.bytes_stored != null ? fmt.byteParts(p.bytes_stored) : null);
  // The uptime is not 0 when the gateway did not say: a running channel
  // without a start time shows a dash, and one that is not running, nothing.
  set('rowUp', { text: running ? (p && fmt.since(p.started_at)) || '—' : '' });

  return headline.text;
}

/** The facts line of the detail, empty for a channel that has sent no progress. */
function factsView(set, status) {
  const { mode, progress: p } = stateOf(status);
  if (!p) {
    ['factSegs', 'metaRate', 'metaEta', 'metaQueue', 'metaUptime', 'metaSource', 'metaExtra']
      .forEach(k => set(k, { text: '' }));
    return;
  }

  // A live channel has no headline to count by, so the detail says how many
  // segments it has handled; the rate is in its row.
  const live = mode === 'live';
  const stored = p.segments_stored || 0;
  set('factSegs', { text: live ? t('processedSegments', fmt.int(stored), stored) : '' });
  // Live shows the rate in its row, so the line leaves it out.
  const rate = live ? '' : fmt.segRate(p.segments_per_sec);
  const bps = fmt.byteRate(p.bytes_per_sec);
  set('metaRate', { text: rate ? (bps ? t('rateWithBytes', rate, bps) : rate) : '' });

  set('metaEta', { text: p.eta_seconds != null ? t('etaRemaining', fmt.duration(p.eta_seconds)) : '' });

  set('metaQueue', { text: p.queue_depth ? t('queueDepth', fmt.int(p.queue_depth)) : '' });

  // The row has the uptime on a wide screen; the detail has it where the row
  // has no room for it.
  const up = fmt.since(p.started_at);
  set('metaUptime', { text: up ? t('uptime', up) : '' });

  // Why the channel has or has not settled into VOD: the origin's own
  // end-of-stream signal. A single playlist that never reaches ENDLIST holds
  // the whole channel in live, and this line is what names it.
  set('metaSource', { text: sourceLabel(status.source_status) });

  // Only surface failures and drops when there are some: a permanent "0 failed"
  // is noise that trains the eye to skip the line where it matters.
  const extra = [];
  if (p.segments_dropped) extra.push(t('segmentsDropped', fmt.int(p.segments_dropped), Number(p.segments_dropped)));
  if (p.segments_failed) extra.push(t('segmentsFailed', fmt.int(p.segments_failed), Number(p.segments_failed)));
  set('metaExtra', { text: extra.join(' · ') });
}

/**
 * A quantity such as 1.3 MiB/s, given as its figure and its unit ({ num, unit },
 * from format.mjs), in the cell named cellRef: the figure, and the unit
 * smaller. A quantity that is idle or missing is null and shows as a dash; the
 * cell is marked, so a phone can leave it out.
 */
function figure(set, cellRef, numRef, unitRef, parts) {
  set(numRef, { text: parts ? parts.num : '—' });
  set(unitRef, { text: parts ? parts.unit : '' });
  set(cellRef, { attrs: { 'data-none': parts ? null : '' } });
}

/**
 * The newest Export of the channel, in any state, as one line and a bar. The
 * bar is determinate only while a running Export reports a total; its list of
 * files and their buttons are the detail's Exports box, drawn by items.js.
 */
function exportProgressView(set, job) {
  set('exportBox', { hidden: !job });
  if (!job) {
    // The box is hidden; its line is emptied and its bar hidden too.
    set('exportLine', { text: '' });
    set('exportBar', { hidden: true });
    return;
  }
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
    text: files > 0 ? t('historyTrimmed', fmt.int(files), fmt.bytes(history.trimmed_bytes), files) : '',
  });
  const over = limited && !!history.over_limit;
  set('historyOver', { hidden: !over, text: over ? t('historyOver') : '' });
  set('historyBox', { hidden: !(cfg.history || files > 0 || over) });
}

// Why a channel's ingest is held, by the reason the status gives, is the
// catalogue's `hold:<reason>`.

/**
 * A held ingest is the gateway's doing, not a fault of the channel: the detail
 * says so in the warning box and keeps its mode badge and its group. A reason
 * this page has no words for still reads as held.
 */
function ingestHoldView(set, hold) {
  set('ingestHold', { hidden: !hold });
  if (!hold) return;
  const reason = fmt.codeText('hold', hold.reason);
  const when = fmt.shortTime(hold.since);
  set('ingestHold', {
    text: t('ingestHeld', reason || '', when),
    attrs: { title: fmt.fullTime(hold.since) || null },
  });
}

/**
 * Why a channel that is not running did not start: the gateway's words for
 * its last failed start, kept until a start works. The channel stays where it
 * is, in the not-running group with its start button; this is the one place
 * that says why. notesView hides its notes for a channel that is not running;
 * this one is shown only for such a channel.
 */
function startFailureView(set, status) {
  const failure = !status.running && status.start_failure;
  set('startFailure', { hidden: !failure });
  if (!failure) return;
  const when = fmt.shortTime(failure.at);
  set('startFailure', {
    entries: [fmt.noteEntry(t('startFailed', when), failure.message)],
    attrs: { title: fmt.fullTime(failure.at) || null },
  });
}

/**
 * What the channel holds on disk, its Exports apart. Unlike "stored"
 * (bytes written since the channel last started) it counts what is there now,
 * and it is absent from the status until the first measurement has finished:
 * that says "measuring", never 0. Exports are named only when there are some.
 */
function diskUsageView(set, disk) {
  set('diskMeasuring', { hidden: !!disk });
  set('diskFigures', { hidden: !disk });
  if (!disk) {
    // The figures are hidden; their texts are emptied and the Export part
    // hidden too.
    ['diskData', 'diskExport'].forEach(k => set(k, { text: '' }));
    set('diskExportBox', { hidden: true });
    return;
  }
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
    const { mode, running, progress } = stateOf(st);
    s.total++;
    if (!running) { s.stopped++; return; }
    s.running++;
    if (mode === 'live') s.live++;
    else if (mode === 'static_ingesting') s.ingesting++;
    else if (mode === 'vod') s.vod++;
    else if (mode === 'transitioning') s.transition++;
    if (isDegraded(st)) s.degraded++;
    s.bytesPerSec += Number(progress?.bytes_per_sec) || 0;
  });
  return s;
}
