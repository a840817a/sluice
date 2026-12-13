// Channel list rendering: a row per channel that opens into its detail.
//
// The list is reconciled, not rebuilt. The previous implementation reassigned
// innerHTML on the whole table every tick, which threw away hover, focus, text
// selection and scroll position, and — at a 2-second poll — would make the page
// unusable. Here each channel owns a persistent element, and a tick only writes
// the individual text nodes whose values actually changed.
//
// A channel's element holds its row and its detail, with the detail's track
// table and Exports list: this file writes every element of them, through the
// refs of the channel template. Which rows are open, and how the rows are
// sorted, are state of this file that a poll does not write.
//
// Nothing in this file ever assigns innerHTML or interpolates server data into
// markup. Channel titles, URLs and file names are operator-supplied strings that
// reach this page unescaped, so they are written exclusively via textContent.

import { exportFileURL } from './api.js';
import { DEFAULT_SORT, ariaSort, itemView, groupChannels, nextSort, sortGroups, trackRowView } from './item-view.mjs';
import { exportRowView, groupExports } from './export-drawer.mjs';
import * as fmt from './format.mjs';

/** id → { root, refs, trackRows } for every channel currently in the DOM. */
const items = new Map();

/** group key → the heading its channels sit under. A heading is made once and kept. */
const groupHeads = new Map();

/** ids of the channels whose detail is open. Written by the operator's clicks
 *  only: a poll, a filter and a re-sort leave it alone, and a channel that is
 *  gone leaves it. */
const openIDs = new Set();

/** Makes the id of each detail, which its toggle names. */
let detailSeq = 0;

/** The sort the operator chose in the column header (item-view.mjs). */
let sort = DEFAULT_SORT;

/** What the last render drew, so a click on a column can sort it again. */
let drawn = { container: null, groups: [], data: {} };

/** The groups with their channels in display order, and the membership they
 *  were worked out for: the order is worked out again when that changes or the
 *  sort does, not on every poll, so a rate that moved does not move a row. */
let shownGroups = [];
let shownMembers = '';

/** id → config, as of the last poll. The edit modal reads from here rather than
 *  from a serialised copy stashed in the DOM. */
const configs = new Map();

/** id → the fields an edit would restart the channel to apply, as of the last
 *  poll (the server's restart_fields; none while the channel is stopped). */
const restartFields = new Map();

/** id → the channel's resolved history (status.history) as of the last poll. */
const histories = new Map();

/** id → the channel's mode (status.mode) as of the last poll. */
const modes = new Map();

/** Returns the last-seen config for a channel, or null. */
export function configFor(id) {
  return configs.get(id) || null;
}

/** Returns the fields an edit of a channel would restart it to apply. */
export function restartFieldsFor(id) {
  return restartFields.get(id) || [];
}

/** Returns the history a channel runs under, as of the last poll, or null. */
export function historyFor(id) {
  return histories.get(id) || null;
}

/** ids of the channels the operator stopped (status.stopped), as of the last poll. */
const stoppedIDs = new Set();

/** Whether the operator stopped the channel, as of the last poll. */
export function isStopped(id) {
  return stoppedIDs.has(id);
}

/** Returns the mode a channel is in (live, vod, ...) as of the last poll, or ''. */
export function modeFor(id) {
  return modes.get(id) || '';
}

// ── patch helpers ───────────────────────────────────────────────────────────

export function patchText(el, value) {
  if (!el) return;
  const s = value == null ? '' : String(value);
  if (el.textContent !== s) el.textContent = s;
}

function patchAttr(el, name, value) {
  if (!el) return;
  const s = value == null ? '' : String(value);
  if (el.getAttribute(name) !== s) el.setAttribute(name, s);
}

function patchHidden(el, hidden) {
  if (!el) return;
  if (el.hidden !== hidden) el.hidden = hidden;
}

/** Replaces the variable part of an element's class list, keeping fixed classes. */
function patchVariantClass(el, fixed, variant) {
  if (!el) return;
  const next = variant ? `${fixed} ${variant}` : fixed;
  if (el.className !== next) el.className = next;
}

/**
 * Writes a failure into an element: the Chinese sentence, then the server's
 * untranslated words, if any, on a smaller second line. textContent only.
 */
export function fillError(el, text, detail = '') {
  el.textContent = text;
  if (detail) el.append(detailLine(detail));
}

/** The server's own words as the smaller second line of a note. */
function detailLine(detail) {
  const d = document.createElement('span');
  d.className = 'error-detail';
  d.textContent = `技術細節：${detail}`;
  return d;
}

/** element → the entries it last drew (as JSON), so a note can be left alone. */
const drawnEntries = new WeakMap();

/**
 * Draws a note's entries, each a sentence with the server's words below it. An
 * element whose entries have not changed is not touched: rebuilding it on every
 * poll would drop a selection inside it and make a live region announce the
 * same note again. Text only.
 */
function patchEntries(el, entries) {
  const key = JSON.stringify(entries);
  if (drawnEntries.get(el) === key) return;
  drawnEntries.set(el, key);
  el.replaceChildren();
  entries.forEach(({ text, details }) => {
    const entry = document.createElement('span');
    entry.className = 'note-entry';
    entry.append(text, ...details.map(detailLine));
    el.append(entry);
  });
}

/** Collects every [data-f] descendant into a lookup, done once per cloned node. */
export function collectRefs(root) {
  const refs = {};
  root.querySelectorAll('[data-f]').forEach(el => {
    refs[el.dataset.f] = el;
  });
  return refs;
}

/** A named ref of a channel; one the template lacks is a bug, not a value to skip. */
function itemRef(item, name) {
  const el = item.refs[name];
  if (!el) throw new Error(`item ref missing: ${name}`);
  return el;
}

// ── track rows ──────────────────────────────────────────────────────────────

const trackRowTpl = () => document.getElementById('trackRowTpl');

/**
 * Reconciles the per-track table for one channel, keyed on the track's identity.
 * A track is a <tbody> of two rows. The server sorts tracks stably, so they
 * keep their positions across polls.
 */
function renderTracks(item, tracks) {
  const list = tracks || [];
  const seen = new Set();
  list.forEach(t => {
    const key = `${t.period_id}/${t.as_id}/${t.rep_id}`;
    seen.add(key);

    let row = item.trackRows.get(key);
    if (!row) {
      const frag = trackRowTpl().content.cloneNode(true);
      const root = frag.querySelector('tbody');
      row = { root, refs: collectRefs(root) };
      item.trackRows.set(key, row);
      itemRef(item, 'tracksTable').appendChild(root);
    }

    applyRefs(row.refs, trackRowView(t).refs, 'track row');
  });

  item.trackRows.forEach((row, key) => {
    if (!seen.has(key)) {
      row.root.remove();
      item.trackRows.delete(key);
    }
  });
}

// ── export rows ─────────────────────────────────────────────────────────────

const exportRowTpl = () => document.getElementById('exportRowTpl');

/** ul element → (export id → { root, refs }). */
const lists = new WeakMap();

function newExportRow(job) {
  const frag = exportRowTpl().content.cloneNode(true);
  const root = frag.querySelector('li');
  const refs = collectRefs(root);
  refs.cancel.dataset.exportId = job.id;
  refs.del.dataset.exportId = job.id;
  refs.download.setAttribute('href', exportFileURL(job.id));
  return { root, refs };
}

/**
 * Reconciles one list of Exports, keyed on the Export's id: a row is made once,
 * rewritten in place on every call, moved only if out of place, and removed
 * when its Export is gone. `showChannel` is true for the page-level list, whose
 * rows name their channel.
 */
export function renderExportRows(ul, list, showChannel) {
  let rows = lists.get(ul);
  if (!rows) {
    rows = new Map();
    lists.set(ul, rows);
  }
  const seen = new Set();
  list.forEach((job, i) => {
    seen.add(job.id);
    let row = rows.get(job.id);
    if (!row) {
      row = newExportRow(job);
      rows.set(job.id, row);
    }
    applyRefs(row.refs, exportRowView(job, showChannel).refs, 'export row');
    if (ul.children[i] !== row.root) ul.insertBefore(row.root, ul.children[i] || null);
  });
  rows.forEach((row, id) => {
    if (!seen.has(id)) {
      row.root.remove();
      rows.delete(id);
    }
  });
}

// ── channel rendering ───────────────────────────────────────────────────────

/**
 * Writes a view's refs into the elements of one template instance. Every ref
 * the view names must be in the template: a missing one is a bug, not a value
 * to skip. `what` names the template in that error.
 */
export function applyRefs(refs, viewRefs, what) {
  Object.entries(viewRefs).forEach(([name, v]) => {
    const el = refs[name];
    if (!el) throw new Error(`${what} ref missing: ${name}`);
    if ('text' in v) patchText(el, v.text);
    if ('entries' in v) patchEntries(el, v.entries);
    if ('hidden' in v) patchHidden(el, v.hidden);
    Object.entries(v.attrs || {}).forEach(([k, value]) => {
      if (value == null) el.removeAttribute(k);
      else patchAttr(el, k, value);
    });
    if (v.variant) patchVariantClass(el, v.variant.fixed, v.variant.cls);
    if ('cls' in v && el.className !== v.cls) el.className = v.cls;
  });
}

/** Writes an itemView into a channel: its refs, then the channel element's own keys. */
function applyView(item, view) {
  applyRefs(item.refs, view.refs, 'item');

  const root = item.root;
  if (root.dataset.mode !== view.root.mode) root.dataset.mode = view.root.mode;
  if (root.dataset.degraded !== view.root.degraded) root.dataset.degraded = view.root.degraded;
  if (root.dataset.group !== view.root.group) root.dataset.group = view.root.group;
  if (root.dataset.search !== view.root.search) root.dataset.search = view.root.search;
  Object.entries(view.root.classes).forEach(([cls, on]) => root.classList.toggle(cls, on));
}

/** exports: this channel's Exports, newest first, or undefined for no news. */
function renderItem(item, id, cfg, status, exports) {
  applyView(item, itemView(id, cfg, status, exports));
  renderTracks(item, status.tracks);
  if (exports) renderExportRows(itemRef(item, 'exportsList'), exports, false);
}

// ── opening a row ───────────────────────────────────────────────────────────

/** Whether the channel's detail is open. */
export function isOpen(id) {
  return openIDs.has(id);
}

/**
 * Opens or closes a channel's detail, and writes what shows it: the toggle's
 * aria-expanded, the detail's hidden and the element's open class. Opening
 * moves no focus. Closing with the focus inside the detail, which is about to
 * stop taking it, moves it to the toggle.
 */
export function setOpen(id, open) {
  const item = items.get(id);
  if (!item || openIDs.has(id) === open) return;
  const { toggle, detail } = item.refs;
  const active = document.activeElement;
  const focusInside = !open && !!active && detail.contains(active);
  if (open) openIDs.add(id); else openIDs.delete(id);
  paintOpen(item, open);
  if (focusInside) toggle.focus();
}

/** Writes what shows a row open or closed: aria-expanded, hidden and the open class. */
function paintOpen(item, open) {
  patchAttr(item.refs.toggle, 'aria-expanded', String(open));
  patchHidden(item.refs.detail, !open);
  item.root.classList.toggle('open', open);
}

/** Opens a closed detail and closes an open one. */
export function toggleOpen(id) {
  setOpen(id, !openIDs.has(id));
}

/**
 * Makes a channel's row open and close its detail: its toggle button does, and
 * so does a click on the row anywhere that is not itself a button or a link
 * (the play link and the row's action keep their own meaning).
 */
function wireToggle(item, id) {
  item.refs.toggle.addEventListener('click', () => toggleOpen(id));
  item.refs.row.addEventListener('click', e => {
    if (e.target.closest('a, button')) return;
    toggleOpen(id);
  });
}

// ── sorting ─────────────────────────────────────────────────────────────────

/** The column header, once main.js has handed it over. */
let columns = null;

/** Marks the header cell of the sorted column: aria-sort and an arrow. */
function paintSort() {
  if (!columns) return;
  columns.querySelectorAll('[data-sort]').forEach(btn => {
    const key = btn.dataset.sort;
    patchAttr(btn, 'aria-sort', ariaSort(sort, key));
    patchText(btn.querySelector('.col-dir'), sort.key === key ? (sort.dir === 'desc' ? ' ↓' : ' ↑') : '');
  });
}

/** A click on a column's name: sort by it, then the other way, then not at all. */
export function sortBy(key) {
  sort = nextSort(sort, key);
  paintSort();
  shownGroups = sortGroups(drawn.groups, drawn.data, sort);
  if (drawn.container) place(drawn.container, shownGroups);
}

/** Gives the column header its clicks. */
export function initColumns(header) {
  columns = header;
  header.addEventListener('click', e => {
    const btn = e.target.closest('[data-sort]');
    if (btn) sortBy(btn.dataset.sort);
  });
  paintSort();
}

/** Puts the headings and channels of the groups in the container, in order. */
function place(container, groups) {
  placeInOrder(container, groups.flatMap(g => [groupHead(g), ...g.ids.map(id => items.get(id).root)]));
}

/**
 * The heading of one group. Its count is the number of channels showing under it,
 * which depends on the filter, so main.js writes it (and hides a heading with
 * none) each time it filters.
 */
function groupHead(group) {
  let head = groupHeads.get(group.key);
  if (!head) {
    head = document.createElement('h2');
    head.className = `ch-group ${group.key}`;
    head.dataset.group = group.key;
    const count = document.createElement('span');
    count.className = 'n';
    head.append(group.label, count);
    groupHeads.set(group.key, head);
  }
  return head;
}

/**
 * Puts nodes at the start of container in the order given, moving only the
 * ones that changed place: a channel that stays where it is keeps its focus, its
 * open menu and its text selection. Any other child ends up after them.
 *
 * When the wanted node sits right behind the one in its place, that one is
 * what moved (a channel leaving for a later group), so it steps out to the end
 * and is put in its own place when its turn comes. Pulling the wanted node
 * forward instead would move every channel the leaving one sat ahead of. A node
 * that stepped out is the one to move when its turn comes, whatever it is
 * behind by then.
 */
export function placeInOrder(container, nodes) {
  const steppedOut = new Set();
  nodes.forEach((node, i) => {
    while (container.children[i] !== node) {
      const at = container.children[i];
      if (at && !steppedOut.has(node) && container.children[i + 1] === node) {
        steppedOut.add(at);
        container.insertBefore(at, null);
      } else {
        container.insertBefore(node, at || null);
      }
    }
  });
}

/**
 * Renders the whole channel list from one poll response: a heading per group
 * (see groupChannels), each followed by its channels. Headings and channels are
 * all children of the one list, so a channel changes group by moving, not by
 * being rebuilt, and keeps its open detail when it does.
 *
 * The order inside a group is worked out when the set of channels or one's
 * group changes, and when the operator sorts: not on every poll, so rows do
 * not jump because a rate moved.
 *
 * @param {HTMLElement} container the #channelList element
 * @param {Object} data the /admin/api/channels payload: id → {config, status}
 * @param {Array|null} exports the /admin/api/exports payload, newest first, or
 *   null when that fetch failed: each channel then keeps the list it shows
 */
export function renderItems(container, data, exports) {
  const groups = groupChannels(data);
  const ids = groups.flatMap(g => g.ids);

  configs.clear();
  restartFields.clear();
  histories.clear();
  modes.clear();
  stoppedIDs.clear();
  ids.forEach(id => {
    configs.set(id, data[id].config || {});
    restartFields.set(id, data[id].restart_fields || []);
    histories.set(id, (data[id].status && data[id].status.history) || null);
    modes.set(id, (data[id].status && data[id].status.mode) || '');
    if (data[id].status && data[id].status.stopped) stoppedIDs.add(id);
  });

  if (!ids.length) {
    items.forEach(item => item.root.remove());
    items.clear();
    openIDs.clear();
    groupHeads.clear();
    drawn = { container, groups: [], data: {} };
    shownGroups = [];
    shownMembers = '';
    container.textContent = '';
    // Still .empty, so the first render with channels removes it.
    const box = document.createElement('div');
    box.className = 'empty state';
    const p = document.createElement('p');
    p.textContent = '還沒有頻道。新增一個 DASH 或 HLS 來源，gateway 就會開始擷取。';
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'btn btn-primary btn-lg';
    add.dataset.openAdd = '';
    add.textContent = '新增頻道';
    box.append(p, add);
    container.appendChild(box);
    return;
  }

  // Drop the placeholder/empty paragraph once there is something to show.
  container.querySelectorAll('.empty').forEach(el => el.remove());

  const tpl = document.getElementById('channelItemTpl');
  const byChannel = exports ? groupExports(exports, data).byChannel : null;

  ids.forEach(id => {
    let item = items.get(id);
    if (!item) {
      const frag = tpl.content.cloneNode(true);
      const root = frag.querySelector('.ch-item');
      root.dataset.channelId = id;
      item = { root, refs: collectRefs(root), trackRows: new Map() };
      // The toggle names its detail, which the page cannot find by anything
      // else: one id per channel, made once.
      itemRef(item, 'detail').id = `ch-detail-${++detailSeq}`;
      itemRef(item, 'toggle').setAttribute('aria-controls', item.refs.detail.id);
      wireToggle(item, id);
      paintOpen(item, false);
      items.set(id, item);
    }
    renderItem(item, id, data[id].config || {}, data[id].status || {}, byChannel ? byChannel.get(id) || [] : undefined);
  });

  // Remove channels that are gone, and forget that they were open.
  items.forEach((item, id) => {
    if (!(id in data)) {
      item.root.remove();
      items.delete(id);
      openIDs.delete(id);
    }
  });

  // Drop the heading of a group that has emptied.
  groupHeads.forEach((head, key) => {
    if (!groups.some(g => g.key === key)) {
      head.remove();
      groupHeads.delete(key);
    }
  });

  drawn = { container, groups, data };
  const members = JSON.stringify(groups.map(g => [g.key, g.ids]));
  if (members !== shownMembers) {
    shownMembers = members;
    shownGroups = sortGroups(groups, data, sort);
  }
  place(container, shownGroups);
}
