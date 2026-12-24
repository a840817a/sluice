// Boot: wires the poll loop, the summary and the filters to the page.

import * as api from './api.js';
import { summarize } from './item-view.mjs';
import { channelFor, fillError, initColumns, patchText, renderItems, setBusy } from './items.js';
import { chromeView, createPoller, markFilter, matchesFilter, summaryView } from './dashboard.mjs';
import { channelActions } from './channel-actions.mjs';
import * as forms from './forms.js';
import * as exportsUI from './exports.js';
import { initMenus } from './menu.js';
import { initLanguageSwitch } from './lang-switch.js';
import { confirmAction, initDialog } from './dialog.js';
import { renderDisk } from './disk.js';
import { announce, clearMsg, clearMsgIf, showMsg } from './toast.js';
import { t, setLanguage, language, fillTexts } from './i18n.mjs';
import { languageForPage } from '../../shared/lang.mjs';

// The language is chosen before anything is drawn: a valid ?lang=, else this
// browser's saved preference, else the browser's languages. The markup carries
// keys, not words: this writes the words of that language into the page, and
// into each <template> once, so every clone comes out with its words.
setLanguage(languageForPage({ search: location.search, storage: browserStorage(), languages: navigator.languages }));
document.documentElement.lang = language();
document.title = t('pageTitle');
fillTexts(document);
document.querySelectorAll('template').forEach(tpl => fillTexts(tpl.content));

// Reading the property can itself throw (storage blocked), and then there is
// simply no saved preference.
function browserStorage() {
  try { return localStorage; } catch (_) { return null; }
}

// ── poll loop ───────────────────────────────────────────────────────────────

/** The gateway's store.cleanup, '' until the disk's first answer. */
let cleanup = '';

/** The outage notice on screen, so recovery clears that one and no other. */
let outageText = null;

const poller = createPoller({
  // Exports ride along on the same tick. Their list failing must not take the
  // channel list down with it, so it degrades to "unchanged". The disk's
  // answer degrades to "unknown": the page then says so rather than show
  // figures it can no longer vouch for.
  fetch: async signal => {
    const [channels, exports, disk] = await Promise.all([
      api.listChannels(signal),
      api.listExports(signal).catch(() => null),
      api.getDisk(signal).catch(() => null),
    ]);
    return { channels, exports, disk };
  },
  render({ channels, exports, disk }) {
    renderItems(document.getElementById('channelList'), channels || {}, exports);
    exportsUI.renderExports(exports, channels || {});
    renderDisk(disk);
    if (disk && disk.history_default) {
      cleanup = disk.cleanup;
      forms.setHistoryDefault(disk.history_default, cleanup);
    }
    renderSummary(summarize(channels || {}));
    renderChrome(channels ? Object.keys(channels).length : null);
    applyFilter();
  },
  onOutage(kind, text, detail) {
    if (kind === 'toast') {
      outageText = text;
      announce('');
      showMsg(text, 'err', { sticky: true, detail });
    } else {
      showLoadFailed(text);
    }
  },
  // The loss was announced by its toast, so the way back is announced once too:
  // the toast going away says nothing to a screen reader. Only for a loss that
  // had a toast; one before the first load only had the list.
  onRecover() {
    if (outageText) {
      clearMsgIf(outageText);
      announce(t('gwAnnounce'));
    }
    outageText = null;
  },
  onHealth: setGateway,
  isHidden: () => document.hidden,
});

/**
 * Replaces the "loading" placeholder when the very first poll fails: the page
 * has nothing to show, and saying it is loading would be untrue. The first
 * successful render removes it like any .empty placeholder.
 */
function showLoadFailed(reason) {
  const list = document.getElementById('channelList');
  list.textContent = '';
  const box = document.createElement('div');
  box.className = 'empty state failed';
  const p = document.createElement('p');
  fillError(p, t('loadFailed'), reason);
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'btn';
  retry.textContent = t('retryNow');
  retry.addEventListener('click', refreshNow);
  box.append(p, retry);
  list.append(box);
}

/** Refreshes now, resetting the cadence. Used after a mutating action. */
function refreshNow() {
  poller.now();
}

// ── summary, filters, gateway status ────────────────────────────────────────

function setSum(key, text) {
  const el = document.querySelector(`[data-sum="${key}"]`);
  if (el && el.textContent !== text) el.textContent = text;
}

function setCount(key, text) {
  const el = document.querySelector(`[data-count="${key}"]`);
  if (el && el.textContent !== text) el.textContent = text;
}

/**
 * Writes a figure and its unit, with the unit in its own element, so it can be
 * set small without markup in the data. The summary view gives them apart.
 */
function setFigure(key, { text, num, unit }) {
  const el = document.querySelector(`[data-sum="${key}"]`);
  if (el.dataset.v === text) return;
  el.dataset.v = text;
  el.textContent = '';
  el.append(num);
  if (unit) {
    const u = document.createElement('span');
    u.className = 'unit';
    u.textContent = ` ${unit}`;
    el.append(u);
  }
}

/** Fills the summary and the filter-chip counts from one poll's summary. */
function renderSummary(s) {
  const v = summaryView(s);
  setSum('total', v.total.text);
  setSum('running', v.running.text);
  document.querySelector('[data-sum="running"]').classList.toggle('ok', v.running.hot);
  document.querySelector('[data-filter="degraded"]').classList.toggle('none', !v['count.degraded'].hot);
  setFigure('throughput', v.throughput);

  for (const chip of ['all', 'live', 'ingesting', 'vod', 'degraded', 'stopped']) {
    setCount(chip, v[`count.${chip}`].text);
  }
}

/** Hides the summary, the toolbar and the header's add button while there are no channels. */
function renderChrome(count) {
  const view = chromeView(count);
  for (const [id, part] of [['summary', view.summary], ['toolbar', view.toolbar], ['openAdd', view.headerAdd]]) {
    const el = document.getElementById(id);
    if (el.hidden !== part.hidden) el.hidden = part.hidden;
  }
}

let activeFilter = 'all';
let query = '';

/**
 * Hides channels that fail the active chip or the search box: a channel's
 * element holds its row and its detail, so both go together, and an open
 * detail is still open when the channel shows again. A channel carries its
 * keys as data attributes, written by items.js on every render, so this never
 * needs the payload and can run on every keystroke. A group's heading counts
 * the channels showing under it, and hides when there are none; so does the
 * column header when there is no row to name.
 */
function applyFilter() {
  const list = document.getElementById('channelList');
  let shown = 0;
  const shownIn = {};
  // A row that is fading out after its channel went is not one of the channels.
  list.querySelectorAll('.ch-item:not(.leaving)').forEach(item => {
    const ok = matchesFilter({
      mode: item.dataset.mode,
      degraded: item.dataset.degraded === '1',
      search: item.dataset.search || '',
    }, activeFilter, query);
    item.hidden = !ok;
    if (!ok) return;
    shown++;
    shownIn[item.dataset.group] = (shownIn[item.dataset.group] || 0) + 1;
  });
  const cols = document.getElementById('channelCols');
  if (cols.hidden !== (shown === 0)) cols.hidden = shown === 0;
  list.querySelectorAll('.ch-group').forEach(head => {
    const n = shownIn[head.dataset.group] || 0;
    head.hidden = n === 0;
    patchText(head.querySelector('.n'), n);
  });

  // "No match" is distinct from "no channels": the latter is rendered by
  // items.js and must not be duplicated here.
  let note = list.querySelector('.empty.filtered');
  const hasItems = list.querySelector('.ch-item:not(.leaving)') !== null;
  if (hasItems && shown === 0) {
    if (!note) {
      note = document.createElement('p');
      note.className = 'empty filtered';
      note.textContent = t('noMatch');
      list.appendChild(note);
    }
  } else if (note) {
    note.remove();
  }
}

function initFilters() {
  const chips = document.getElementById('filters');
  chips.addEventListener('click', e => {
    const btn = e.target.closest('[data-filter]');
    if (!btn) return;
    activeFilter = btn.dataset.filter;
    markFilter(chips.querySelectorAll('[data-filter]'), activeFilter);
    applyFilter();
  });

  const search = document.getElementById('search');
  search.addEventListener('input', () => {
    query = search.value.trim().toLowerCase();
    applyFilter();
  });
}

function setGateway(ok) {
  const box = document.getElementById('gwStatus');
  const state = ok ? 'ok' : 'err';
  if (box.dataset.state !== state) {
    box.dataset.state = state;
    document.getElementById('gwText').textContent = ok ? t('gwOk') : t('gwDown');
  }
}

// ── channel actions ─────────────────────────────────────────────────────────

const ACTIONS = {
  edit: forms.openEdit,
  delete: forms.deleteChannel,
  // restart, stop, vod and restore-live, which ask first.
  ...channelActions({
    api, confirm: confirmAction, notify: showMsg, changed: refreshNow, channel: channelFor, cleanup: () => cleanup, setBusy,
  }),
  export: exportsUI.openExport,
  // These two sit on a row of an Exports list, which names its Export by id.
  'export-cancel': exportsUI.cancelExport,
  'export-delete': exportsUI.deleteExport,
};

/**
 * One delegated listener for every channel button, attached to the container
 * rather than to the buttons. Channels are reconciled in place and can be added
 * or removed on any tick, so per-button handlers would need re-binding
 * constantly; this one survives every update. The page-level Exports list is
 * handled by the same function: a button naming an Export (`data-export-id`)
 * acts on that Export, any other acts on the channel it sits in, in its row or
 * its detail.
 */
function initItemActions() {
  const onClick = e => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const channel = btn.closest('[data-channel-id]');
    const id = btn.dataset.exportId || (channel && channel.dataset.channelId);
    if (!id) return;
    const fn = ACTIONS[btn.dataset.action];
    if (fn) fn(id);
  };
  document.getElementById('channelList').addEventListener('click', onClick);
  document.getElementById('orphanExports').addEventListener('click', onClick);
}

// ── boot ────────────────────────────────────────────────────────────────────

forms.configure({ message: showMsg, changed: refreshNow });
forms.initForms();
exportsUI.configure({ message: showMsg, changed: refreshNow });
exportsUI.initExports();
initItemActions();
initColumns(document.getElementById('channelCols'));
initMenus();
initLanguageSwitch();
initDialog();
document.getElementById('msgClose').addEventListener('click', clearMsg);
initFilters();

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) poller.now();
});

poller.start();
