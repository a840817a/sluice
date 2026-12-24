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
// refs of the channel template. Which rows are open, how the rows are sorted
// and what the list is filtered by are state of this file: openIDs, sort and
// filter below.
//
// Nothing in this file ever assigns innerHTML or interpolates server data into
// markup. Channel titles, URLs and file names are operator-supplied strings that
// reach this page unescaped, so they are written exclusively via textContent.

import { exportFileURL } from './api.js';
import { t } from './i18n.mjs';
import { DEFAULT_SORT, ariaSort, itemView, groupChannels, matchesFilter, nextSort, sortGroups, trackRowView } from './item-view.mjs';
import { exportRowView, groupExports } from './export-drawer.mjs';

/** id → { root, refs, trackRows, keys } for every channel currently in the DOM.
 *  keys is the root of its last view, which the filter reads. */
const items = new Map();

/** group key → { head, count }: the heading its channels sit under and the
 *  element in it that counts them. A heading is kept while its group is drawn. */
const groupHeads = new Map();

/** ids of the channels whose detail is open. Written by the operator's clicks
 *  only: a poll, a filter and a re-sort leave it alone, and a channel that is
 *  gone leaves it. */
const openIDs = new Set();

/** id → the actions of that channel whose request is in flight (setBusy). */
const busy = new Map();

/** The rows that are fading out: gone from `items`, still in the list until the
 *  fade ends. */
const leaving = new Set();

/** Whether renderItems has run: the first render fades the whole list in, and
 *  each channel that comes later fades in by itself. */
let rendered = false;

/** Makes the id of each detail, which its toggle names. */
let detailSeq = 0;

/** The sort the operator chose in the column header (item-view.mjs). */
let sort = DEFAULT_SORT;

/** The chip and the search text the list is filtered by (filterBy). */
let filter = { chip: 'all', query: '' };

/** The "no match" note, while it is in the list. */
let noMatch = null;

/** What the last render drew, so a click on a column can sort it again. */
let drawn = { container: null, groups: [], data: {} };

/** The groups with their channels in display order, and the membership they
 *  were worked out for: the order is worked out again when that changes or the
 *  sort does, not on every poll, so a rate that moved does not move a row. */
let shownGroups = [];
let shownMembers = '';

/**
 * Returns what the last poll said of a channel, its ChannelInfo, or null for
 * one that is not in the list. The forms and the actions read from here rather
 * than from a copy stashed in the DOM.
 */
export function channelFor(id) {
  return drawn.data[id] || null;
}

// ── motion ──────────────────────────────────────────────────────────────────
// Entrances and the fade of a leaving row are keyframe animations that hang on
// a transient class, added when the thing is made or the operator opens it and
// taken off when its animation ends. The class is not on the base selector: a
// keyframe animation starts again whenever the element or an ancestor goes from
// display: none to shown, and the filter does that to every row. Nothing here
// waits for an animation: the DOM state is written first, the class only
// dresses it.

/** What ends a transient class or a leave when no animation event comes: a
 *  longer time than any of the animations, and the only end under reduced
 *  motion or in a tab that is not drawn. */
const MOTION_FALLBACK_MS = 400;

/**
 * Calls done once, when el's own animation ends or is cancelled, or after
 * MOTION_FALLBACK_MS if neither happens. An event from a descendant (a spinner
 * turning in a button) is not el's.
 */
function afterMotion(el, done) {
  let over = false;
  let timer = null;
  const end = e => {
    if (over || (e && e.target && e.target !== el)) return;
    over = true;
    clearTimeout(timer);
    done();
  };
  el.addEventListener('animationend', end);
  el.addEventListener('animationcancel', end);
  timer = setTimeout(end, MOTION_FALLBACK_MS);
}

/** Puts a class on el for as long as its entrance animation runs. */
function transient(el, cls) {
  el.classList.add(cls);
  afterMotion(el, () => el.classList.remove(cls));
}

/** Fades a channel's element out and takes it out of the list. The element is
 *  already out of `items`: a channel of the same id coming back gets its own. */
function leave(item) {
  const { root } = item;
  leaving.add(root);
  root.classList.add('leaving');
  afterMotion(root, () => {
    leaving.delete(root);
    root.remove();
  });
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
 * Writes a failure into an element: the sentence, then the server's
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
  d.textContent = t('technicalDetail', detail);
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
 * A track is a <tbody> of two rows. placeInOrder puts the rows in the order of
 * the list, after the table's other children (its head).
 */
function renderTracks(item, tracks) {
  const list = tracks || [];
  const seen = new Set();
  const bodies = new Set();
  list.forEach(track => {
    const key = `${track.period_id}/${track.as_id}/${track.rep_id}`;
    seen.add(key);

    let row = item.trackRows.get(key);
    if (!row) {
      const frag = trackRowTpl().content.cloneNode(true);
      const root = frag.querySelector('tbody');
      row = { root, refs: collectRefs(root) };
      item.trackRows.set(key, row);
    }
    bodies.add(row.root);

    applyRefs(row.refs, trackRowView(track).refs, 'track row');
  });

  item.trackRows.forEach((row, key) => {
    if (!seen.has(key)) {
      row.root.remove();
      item.trackRows.delete(key);
    }
  });

  const table = itemRef(item, 'tracksTable');
  const head = [...table.children].filter(child => !bodies.has(child));
  placeInOrder(table, [...head, ...bodies]);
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
  item.keys = view.root;
  // The stylesheet reads the group.
  if (root.dataset.group !== view.root.group) root.dataset.group = view.root.group;
  Object.entries(view.root.classes).forEach(([cls, on]) => root.classList.toggle(cls, on));
}

/** The actions of the channel with a request in flight. */
const busyOf = id => [...(busy.get(id) || [])];

/**
 * Says that an action of a channel is in flight, or no longer is: its buttons
 * are disabled and marked while it is. The state is kept here, not on the
 * buttons, so a poll that draws the row again does not undo it.
 */
export function setBusy(id, action, on) {
  const actions = busy.get(id) || new Set();
  if (on) actions.add(action); else actions.delete(action);
  if (actions.size) busy.set(id, actions); else busy.delete(id);
  const item = items.get(id);
  const channel = drawn.data[id];
  if (item && channel) applyView(item, itemView(id, channel.config || {}, channel.status || {}, undefined, busyOf(id)));
}

/** exports: this channel's Exports, newest first, or undefined for no news. */
function renderItem(item, id, cfg, status, exports) {
  applyView(item, itemView(id, cfg, status, exports, busyOf(id)));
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
  // Only the operator's own opening moves the detail in.
  if (open) transient(detail, 'opening');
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

// ── filtering ───────────────────────────────────────────────────────────────

/**
 * Hides the channels that fail the active chip or the search box: a channel's
 * element holds its row and its detail, so both go together, and an open detail
 * is still open when the channel shows again. A group's heading counts the
 * channels showing under it, and hides when there are none; so does the column
 * header when there is no row to name. A row that is fading out is no longer in
 * `items`, so it is neither hidden nor counted here.
 */
function filterRows(container) {
  let shown = 0;
  const shownIn = {};
  items.forEach(({ root, keys }) => {
    const ok = matchesFilter(keys, filter.chip, filter.query);
    patchHidden(root, !ok);
    if (!ok) return;
    shown++;
    shownIn[keys.group] = (shownIn[keys.group] || 0) + 1;
  });
  groupHeads.forEach(({ head, count }, key) => {
    const n = shownIn[key] || 0;
    patchHidden(head, n === 0);
    patchText(count, n);
  });
  patchHidden(columns, shown === 0);

  // "No match" is distinct from "no channels", which renderItems says.
  if (items.size > 0 && shown === 0) {
    if (!noMatch) {
      noMatch = document.createElement('p');
      noMatch.className = 'empty filtered';
      noMatch.textContent = t('noMatch');
      container.appendChild(noMatch);
    }
  } else if (noMatch) {
    noMatch.remove();
    noMatch = null;
  }
}

/**
 * Changes the part of the filter given, { chip } (a chip's name) or { query }
 * (the search text, trimmed and lower-cased), and filters the list by both.
 */
export function filterBy(part) {
  filter = { ...filter, ...part };
  if (drawn.container) filterRows(drawn.container);
}

/**
 * Puts the headings and channels of the groups in the container, in order, and
 * filters them.
 */
function place(container, groups) {
  const nodes = groups.flatMap(g => [groupHead(g), ...g.ids.map(id => items.get(id).root)]);
  // A row that is fading out stays where it was, not at the end of the list.
  const there = [...container.children];
  [...leaving].map(root => [there.indexOf(root), root]).filter(([at]) => at >= 0).sort((a, b) => a[0] - b[0])
    .forEach(([at, root]) => nodes.splice(Math.min(at, nodes.length), 0, root));
  placeInOrder(container, nodes);
  filterRows(container);
}

/**
 * The heading of one group. Its count is the number of channels showing under it,
 * which depends on the filter, so filterRows writes it.
 */
function groupHead(group) {
  let made = groupHeads.get(group.key);
  if (!made) {
    const head = document.createElement('h2');
    head.className = `ch-group ${group.key}`;
    head.dataset.group = group.key;
    const count = document.createElement('span');
    count.className = 'n';
    head.append(group.label, count);
    made = { head, count };
    groupHeads.set(group.key, made);
  }
  return made.head;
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
  const first = !rendered;
  rendered = true;
  const groups = groupChannels(data);
  const ids = groups.flatMap(g => g.ids);

  // The filter appends the note again, behind what this render places.
  noMatch?.remove();
  noMatch = null;

  if (!ids.length) {
    items.forEach(item => item.root.remove());
    leaving.clear();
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
    p.textContent = t('emptyChannels');
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'btn btn-primary btn-lg';
    add.dataset.openAdd = '';
    add.textContent = t('addChannel');
    box.append(p, add);
    container.appendChild(box);
    filterRows(container);
    return;
  }

  // Drop the placeholder/empty paragraph once there is something to show.
  container.querySelectorAll('.empty').forEach(el => el.remove());
  // The list as a whole comes in once, with the first channels; a channel that
  // comes later comes in by itself.
  if (first) transient(container, 'list-enter');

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
      if (!first) transient(root, 'entering');
    }
    renderItem(item, id, data[id].config || {}, data[id].status || {}, byChannel ? byChannel.get(id) || [] : undefined);
  });

  // Remove channels that are gone, and forget that they were open.
  items.forEach((item, id) => {
    if (!(id in data)) {
      leave(item);
      items.delete(id);
      openIDs.delete(id);
    }
  });

  // Drop the heading of a group that has emptied.
  groupHeads.forEach(({ head }, key) => {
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
