// The add form, the edit modal, and the header key/value editor.

import * as api from './api.js';
import { channelFor, fillError } from './items.js';
import {
  FIELDS, FormSession, HISTORY_FIELDS, channelBody, drmHints, fieldError, fieldIds, fieldLabel, fieldVisibility,
  historyConfirm, keyModeDescription, loadedValues, parseKeyLines, restartFields, shownHistory, sourceURLPlaceholder,
} from './channel-form.mjs';
import { confirmAction } from './dialog.js';
import * as fmt from './format.mjs';
import { t } from './i18n.mjs';
import { closeOverlay, openOverlay } from './overlay.js';

let showMsg = () => {};
let onChanged = () => {};

/** Wires in the toast function and the "reload now" callback from main.js. */
export function configure({ message, changed }) {
  showMsg = message;
  onChanged = changed;
}

// ── header rows ─────────────────────────────────────────────────────────────

function addHeaderRow(containerId, name = '', value = '') {
  const tpl = document.getElementById('headerRowTpl');
  const frag = tpl.content.cloneNode(true);
  const row = frag.querySelector('.header-row');
  row.querySelector('.hdr-name').value = name;
  row.querySelector('.hdr-value').value = value;
  row.querySelector('.btn-remove').addEventListener('click', () => row.remove());
  document.getElementById(containerId).appendChild(row);
}

function collectHeaders(containerId) {
  const rows = document.getElementById(containerId).querySelectorAll('.header-row');
  const result = [];
  rows.forEach(row => {
    const name = row.querySelector('.hdr-name').value.trim();
    const value = row.querySelector('.hdr-value').value.trim();
    if (name) result.push({ name, value });
  });
  return result;
}

function clearHeaders(containerId) {
  document.getElementById(containerId).replaceChildren();
}

function loadHeaders(containerId, headers) {
  clearHeaders(containerId);
  (headers || []).forEach(h => addHeaderRow(containerId, h.name, h.value));
}

/**
 * What the form with this prefix submits, as channelBody takes it: the fields
 * FormData gives, each enabled checkbox's state, the decryption key text and the
 * header lists.
 */
function formValues(form, prefix) {
  const values = Object.fromEntries(new FormData(form).entries());
  const ids = fieldIds(prefix);
  for (const { name, kind, rows } of FIELDS) {
    const el = form.elements[name];
    if (kind === 'headers') values[name] = collectHeaders(ids[rows]);
    else if (kind === 'keys') values[name] = el ? el.value : '';
    else if (kind === 'checkbox') {
      // FormData leaves out an unticked box as it does a disabled one.
      if (el && !el.disabled) values[name] = el.checked;
      else delete values[name];
    }
  }
  return values;
}

/**
 * Writes values, keyed and typed as formValues gives them, to the controls of
 * the form with this prefix. Fields values does not name keep what they show.
 */
function fillForm(prefix, values) {
  const { elements } = document.getElementById(`${prefix}Form`);
  const ids = fieldIds(prefix);
  for (const { name, kind, rows } of FIELDS) {
    if (!(name in values)) continue;
    if (kind === 'headers') loadHeaders(ids[rows], values[name]);
    else if (kind === 'checkbox') elements[name].checked = values[name];
    else elements[name].value = values[name];
  }
}

// ── shared fields ───────────────────────────────────────────────────────────

/**
 * Stamps the shared channel-fields template into a form. Both forms carry the
 * same sections, so the markup lives once in #channelFieldsTpl and the ids the
 * rest of this file relies on (`addFetchHeaders`, `editSourceType`, ...) are
 * derived here from the prefix.
 */
function mountFields(form, prefix, { showRestart, editing = false }) {
  const tpl = document.getElementById('channelFieldsTpl');
  const frag = tpl.content.cloneNode(true);

  const ids = fieldIds(prefix);
  frag.querySelectorAll('[data-role]').forEach(el => {
    el.id = ids[el.dataset.role];
  });
  // A label points at its field by the id just stamped, so a click on the label
  // focuses the field and the field is named by it.
  frag.querySelectorAll('label[data-for]').forEach(el => {
    el.htmlFor = ids[el.dataset.for];
  });
  // Each "+ add" button targets the header list it sits under.
  frag.querySelectorAll('[data-add-header]').forEach(btn => {
    btn.dataset.addHeader = btn.previousElementSibling.id;
  });
  if (editing) {
    // The key mode is fixed at creation and keys are added from the channel's
    // detail, so an edit shows the mode read-only (a disabled field is not
    // submitted) and has no key input.
    frag.querySelectorAll('[data-role="key-mode"] input').forEach(el => { el.disabled = true; });
    frag.querySelector('[data-role="key-mode-hint"]').hidden = false;
    frag.querySelector('[data-role="keys-field"]').remove();
  }
  if (showRestart) {
    frag.querySelectorAll('[data-restart]').forEach(el => { el.hidden = false; });
  }

  // Prepend, so anything already in the container (the edit form's restart
  // note) stays below the fields.
  form.querySelector('[data-fields]').prepend(frag);
}

/**
 * Shows only the fields that apply to the chosen source and key mode
 * (fieldVisibility). The hidden DRM fields are disabled too, so the form does
 * not submit them.
 */
function applyVisibility(prefix) {
  // Read through the form: each is a radio group, whose RadioNodeList value is
  // the checked option's.
  const form = document.getElementById(`${prefix}Form`);
  const sourceType = form.elements['source_type'].value;
  const keyMode = form.elements['key_mode'].value;
  const history = form.elements['history'].value;
  const show = fieldVisibility({ source_type: sourceType, key_mode: keyMode, history });
  document.getElementById(`${prefix}SourceURL`).placeholder = sourceURLPlaceholder(sourceType);
  const drm = document.getElementById(`${prefix}DrmSection`);
  drm.hidden = !show['drm-section'];
  drm.querySelectorAll('input, select, textarea').forEach(el => { el.disabled = drm.hidden; });
  // A header row has no name, so nothing is submitted from here by itself:
  // what is in the hidden rows is left out by channelBody.
  document.getElementById(`${prefix}LicenseHeadersSection`).hidden = !show['license-headers-section'];
  const keysField = document.getElementById(`${prefix}KeysField`);
  if (keysField) keysField.hidden = !show['keys-field'];
  // Limits that do not apply are disabled too, so the form does not submit them.
  const limits = document.getElementById(`${prefix}HistoryLimits`);
  limits.hidden = !show['history-limits'];
  limits.querySelectorAll('input').forEach(el => { el.disabled = limits.hidden; });
  const desc = document.getElementById(`${prefix}KeyModeDesc`);
  if (desc) desc.textContent = keyModeDescription(keyMode);
  applyDrmHints(prefix);
}

/**
 * Shows the hint under a licence URL that is filled in while its system's box
 * is unticked (drmHints). It is only a hint: the form still saves.
 */
function applyDrmHints(prefix) {
  const el = document.getElementById(`${prefix}Form`).elements;
  const hints = drmHints({
    source_type: el['source_type'].value,
    enable_playready: el['enable_playready'].checked,
    playready_license_url: el['playready_license_url'].value,
    enable_widevine: el['enable_widevine'].checked,
    widevine_license_url: el['widevine_license_url'].value,
  });
  for (const [role, id] of [['playready-hint', 'PlayReadyHint'], ['widevine-hint', 'WidevineHint']]) {
    document.getElementById(`${prefix}${id}`).hidden = !hints[role];
  }
}

function bindVisibility(prefix) {
  ['SourceType', 'KeyMode', 'History'].forEach(name => {
    document.getElementById(`${prefix}${name}`).addEventListener('change', () => {
      if (name === 'History') historyTouched[prefix] = true;
      applyVisibility(prefix);
    });
  });
  document.getElementById(`${prefix}HistoryLimits`).addEventListener('input', () => { historyTouched[prefix] = true; });
  // The hints follow what is typed and ticked as it happens.
  const form = document.getElementById(`${prefix}Form`);
  ['input', 'change'].forEach(type => form.addEventListener(type, () => applyDrmHints(prefix)));
  applyVisibility(prefix);
}

// ── drawers ─────────────────────────────────────────────────────────────────

// The add, edit and delete drawers' submits (FormSession).
const addSession = new FormSession();
const editSession = new FormSession();
const deleteSession = new FormSession();

/**
 * Shows a failed submit inside the form that caused it, rather than in the
 * toast behind the overlay (fieldError). lead names the action ("could not save").
 * The field an error is about is marked invalid and takes focus (scrolling it
 * into view).
 */
function showFormError(form, err, lead) {
  const failure = fieldError(err, lead);
  const box = form.querySelector('[data-form-error]');
  if (!box) { showMsg(failure.text, 'err', { detail: failure.detail }); return; }
  clearFormError(form);
  const target = fieldTarget(failure.field && form.elements[failure.field]);
  if (target) {
    const note = document.createElement('p');
    note.className = 'field-error';
    note.id = `${form.id}-${failure.field}-error`;
    note.textContent = failure.note;
    target.mark.insertAdjacentElement('afterend', note);
    target.mark.setAttribute('aria-invalid', 'true');
    target.focus.setAttribute('aria-describedby', note.id);
    fillError(box, failure.named);
    box.hidden = false;
    target.focus.focus();
    return;
  }
  fillError(box, failure.text, failure.detail);
  box.hidden = false;
}

/**
 * Where to show that a field is invalid and what to focus. A radio group comes
 * back from form.elements as a RadioNodeList: the outline goes on its
 * segmented box and focus on the checked option, as Tab would land there.
 */
function fieldTarget(el) {
  if (!el) return null;
  if (typeof el.setAttribute === 'function') return el.disabled ? null : { mark: el, focus: el };
  const radios = el.length != null ? Array.from(el).filter(r => !r.disabled) : [];
  if (!radios.length) return null;
  const box = radios[0].closest('.segmented');
  return box ? { mark: box, focus: radios.find(r => r.checked) || radios[0] } : null;
}

function clearFormError(form) {
  const box = form.querySelector('[data-form-error]');
  if (box) { box.hidden = true; box.textContent = ''; }
  form.querySelectorAll('.field-error').forEach(el => el.remove());
  form.querySelectorAll('[aria-invalid="true"]').forEach(el => el.removeAttribute('aria-invalid'));
  form.querySelectorAll('[aria-describedby]').forEach(el => el.removeAttribute('aria-describedby'));
}

// A form whose request is out is aria-busy and its submit button disabled; the
// stylesheet draws a spinner on the button of a busy form.
function setSubmitting(form, pending) {
  form.querySelector('button[type="submit"]').disabled = pending;
  form.setAttribute('aria-busy', String(pending));
}

// ── add form ────────────────────────────────────────────────────────────────

export function openAdd() {
  addSession.open();
  clearFormError(document.getElementById('addForm'));
  openOverlay(document.getElementById('addOverlay'), { dismiss: closeAdd });
}

/**
 * Closing keeps what was typed, on purpose: Escape or a click outside the
 * drawer must not throw away a half-filled channel. Only a channel that was
 * created empties the form.
 */
function closeAdd() {
  addSession.close();
  closeOverlay(document.getElementById('addOverlay'));
}

function initAddForm() {
  const form = document.getElementById('addForm');
  mountFields(form, 'add', { showRestart: false });
  showHistory('add', null);
  bindVisibility('add');

  document.getElementById('openAdd').addEventListener('click', openAdd);

  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (addSession.busy) return;
    const body = channelBody(formValues(form, 'add'));
    const r = await addSession.submit(() => {
      clearFormError(form);
      setSubmitting(form, true);
      return api.createChannel(body);
    });
    setSubmitting(form, false);
    if (r.status === 'ok') {
      const d = r.value;
      showMsg(t('channelAdded', (d && (d.title || d.id)) || ''), 'ok');
      if (r.current) {
        form.reset();
        showHistory('add', null);
        applyVisibility('add');
        clearHeaders('addFetchHeaders');
        clearHeaders('addLicenseHeaders');
        closeAdd();
      }
      onChanged();
    } else if (r.current) {
      showFormError(form, r.error, t('addFailedLead'));
    } else {
      toastFailure(t('addFailedLead'), r.error);
    }
  });
}

// ── edit modal ──────────────────────────────────────────────────────────────

let editingID = null;
// editingCfg is the config as loaded, so the form can tell which of the fields
// the server lists in restart_fields the operator has actually changed. The
// server decides whether a save restarts; this is only a preview.
let editingCfg = null;

// What the page knows of the gateway, from /admin/api/disk: its history
// default (null until the first answer) and store.cleanup ('' until then).
let historyDef = null;
let gwCleanup = '';

// Whether the operator has changed a form's history controls since they were
// filled: what a default that arrives late must not overwrite.
const historyTouched = { add: false, edit: false };
// The select's "as the gateway's default" option while the default is not known.
const fallbackOption = {};

/**
 * Fills a form's history controls with what cfg runs under (shownHistory;
 * null for the add form), and untouched.
 */
function showHistory(prefix, cfg) {
  syncFallback(prefix);
  fillForm(prefix, shownHistory(cfg, historyDef));
  historyTouched[prefix] = false;
}

/**
 * The select offers "as the gateway's default", which sends no history, only while the
 * gateway default is not known: a form must not claim a mode it cannot know.
 */
function syncFallback(prefix) {
  const select = document.getElementById(`${prefix}History`);
  if (!historyDef && !fallbackOption[prefix]) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = t('historyFromGateway');
    select.prepend(option);
    fallbackOption[prefix] = option;
  } else if (historyDef && fallbackOption[prefix]) {
    fallbackOption[prefix].remove();
    delete fallbackOption[prefix];
  }
}

/** The history fields of a config or of the form's values. */
function historyOf(src) {
  return Object.fromEntries(HISTORY_FIELDS.map(k => [k, src[k] || '']));
}

/** A field's value in a form: a checkbox's state, any other control's value. */
function formValue(form, name) {
  const { kind } = FIELDS.find(f => f.name === name) || {};
  return kind === 'checkbox' ? form.elements[name].checked : form.elements[name].value;
}

function refreshRestartNote() {
  if (!editingCfg) return;
  const f = document.getElementById('editForm');
  const { restart_fields: fields = [] } = channelFor(editingID) || {};
  // The history fields are compared resolved and parsed, as the server does,
  // so they are read whether or not the server listed them.
  const read = [...new Set([...fields, ...HISTORY_FIELDS])];
  const changed = restartFields(fields, editingCfg, Object.fromEntries(read.map(k => [k, formValue(f, k)])), historyDef);
  const note = document.getElementById('editRestartNote');
  if (changed.length) {
    note.textContent = t('restartNote', changed.map(fieldLabel));
  }
  note.hidden = changed.length === 0;
}

/**
 * Opens the edit modal for a channel. The config comes from the last poll's data
 * held in items.js — it is never round-tripped through a DOM attribute, which is
 * both an escaping hazard and pointless work on every tick.
 */
export function openEdit(id) {
  const channel = channelFor(id);
  if (!channel) {
    showMsg(t('channelConfigMissing'), 'err');
    return;
  }
  const cfg = channel.config;
  editSession.open();
  editingID = id;
  editingCfg = cfg;

  document.getElementById('editTitle').textContent = cfg.title || id;
  const f = document.getElementById('editForm');
  fillForm('edit', loadedValues(cfg, historyDef));
  historyTouched.edit = false;

  applyVisibility('edit');
  refreshRestartNote();
  clearFormError(f);
  openOverlay(document.getElementById('editOverlay'), { dismiss: closeEdit });
}

function closeEdit() {
  editSession.close();
  editingID = null;
  editingCfg = null;
  document.getElementById('editRestartNote').hidden = true;
  closeOverlay(document.getElementById('editOverlay'));
}

function initEditModal() {
  const form = document.getElementById('editForm');
  mountFields(form, 'edit', { showRestart: true, editing: true });
  syncFallback('edit');
  bindVisibility('edit');

  // Re-evaluate on every edit so the warning appears the moment a restart-forcing
  // field diverges, rather than only on submit.
  form.addEventListener('input', refreshRestartNote);
  form.addEventListener('change', refreshRestartNote);

  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (!editingID || editSession.busy) return;
    const id = editingID;
    const values = formValues(form, 'edit');
    const body = channelBody(values, editingCfg);
    // A save that deletes more than the channel's history does today asks
    // first; declining leaves the form as it is and sends nothing.
    const { config = {} } = channelFor(id) || {};
    const ask = historyConfirm(historyOf(editingCfg), historyOf(values), historyDef, gwCleanup, {
      name: config.title || id, vod: !!config.is_vod,
    });
    if (ask && !(await confirmAction(ask))) return;
    if (editingID !== id || editSession.busy) return;
    const r = await editSession.submit(() => {
      clearFormError(form);
      setSubmitting(form, true);
      return api.updateChannel(id, body);
    });
    setSubmitting(form, false);
    if (r.status === 'ok') {
      const d = r.value;
      const { stopped } = (channelFor(id) || {}).status || {};
      // Report what the server actually did: most edits no longer interrupt the
      // channel, and claiming a restart that did not happen is misleading.
      const fields = ((d && d.restart_fields) || []).map(fieldLabel);
      // A channel the operator stopped stays stopped: the edit is only stored.
      showMsg(d && d.restarted
        ? (fields.length ? t('savedRestartedFields', fields) : t('savedRestarted'))
        : stopped ? t('savedStopped') : t('savedLive'), 'ok');
      if (r.current) closeEdit();
      onChanged();
    } else if (r.current) {
      showFormError(form, r.error, t('saveFailedLead'));
    } else {
      toastFailure(t('saveFailedLead'), r.error);
    }
  });
}

/**
 * Takes the gateway's default history (history_default of /admin/api/disk)
 * and store.cleanup, which the confirmations and the restart note use. A form
 * whose history controls the operator has not touched (or left on the
 * fallback) is filled from the default; one they changed keeps its choice and
 * only loses the fallback option.
 */
export function setHistoryDefault(def, cleanup = '') {
  historyDef = def || null;
  gwCleanup = cleanup;
  for (const prefix of ['add', 'edit']) {
    const cfg = prefix === 'edit' ? editingCfg : null;
    const open = prefix === 'add' || cfg;
    const el = document.getElementById(`${prefix}Form`).elements;
    if (open && (!historyTouched[prefix] || el.history.value === '')) {
      showHistory(prefix, cfg);
      applyVisibility(prefix);
    } else {
      syncFallback(prefix);
    }
  }
  refreshRestartNote();
}

// ── channel actions ─────────────────────────────────────────────────────────

// The channel the delete modal is open for, or null.
let deletingID = null;

export function deleteChannel(id) {
  const channel = channelFor(id);
  deletingID = id;
  document.getElementById('deleteTitle').textContent = (channel && channel.config.title) || id;
  document.getElementById('deletePurge').checked = false;
  refreshPurgeWarning();
  showDeleteGone(false);
  clearFormError(document.getElementById('deleteForm'));
  openOverlay(document.getElementById('deleteOverlay'), { dismiss: closeDelete });
}

// Ticking the purge box makes what the button will do impossible to miss.
function refreshPurgeWarning() {
  const purge = document.getElementById('deletePurge').checked;
  document.getElementById('deletePurgeWarning').hidden = !purge;
  document.getElementById('deleteSubmit').textContent = purge ? t('deletePurgeSubmit') : t('delete');
}

// After a purge that left data behind the channel is already gone, so the
// dialog stops offering to delete it: the title and the message stay, and the
// one button left closes it. Focus moves there because the button that had it
// is hidden.
function showDeleteGone(gone) {
  document.getElementById('deleteHint').hidden = gone;
  document.getElementById('deleteBody').hidden = gone;
  document.getElementById('deleteSubmit').hidden = gone;
  const close = document.getElementById('deleteCancel');
  close.textContent = gone ? t('close') : t('cancel');
  if (gone) close.focus();
}

function closeDelete() {
  deletingID = null;
  closeOverlay(document.getElementById('deleteOverlay'));
}

function initDeleteModal() {
  document.getElementById('deletePurge').addEventListener('change', refreshPurgeWarning);
  document.getElementById('deleteForm').addEventListener('submit', async e => {
    e.preventDefault();
    if (!deletingID || deleteSession.busy) return;
    const id = deletingID;
    const purge = document.getElementById('deletePurge').checked;
    // Not setSubmitting: this form's button is found by id, and a purge that
    // leaves data behind hides it.
    const form = document.getElementById('deleteForm');
    const submit = document.getElementById('deleteSubmit');
    const pending = on => {
      submit.disabled = on;
      form.setAttribute('aria-busy', String(on));
    };
    const r = await deleteSession.submit(() => {
      clearFormError(form);
      pending(true);
      return api.deleteChannel(id, { purge });
    });
    pending(false);
    if (r.status === 'ok') {
      closeDelete();
      showMsg(purge ? t('channelPurged') : t('channelDeleted'), 'ok');
    } else {
      // A failed purge still deleted the channel, so the list must refresh
      // either way. The dialog stays open with the reason in it.
      showFormError(document.getElementById('deleteForm'), r.error, t('deleteFailedLead'));
      if (r.error.code === 'purge_incomplete') {
        deletingID = null;
        showDeleteGone(true);
      }
    }
    onChanged();
  });
}

/** An action's failure in the toast, with any untranslated server words below. */
function toastFailure(lead, err) {
  const failure = fmt.failureText(lead, err);
  showMsg(failure.text, 'err', { detail: failure.detail });
}

/**
 * Submits the detail's "add keys" form. Failures (a KID already stored is a 409)
 * are shown on the detail, next to the rejected text the operator is looking at.
 */
async function submitKeys(form) {
  const item = form.closest('[data-channel-id]');
  if (!item || form.dataset.busy) return;
  const id = item.dataset.channelId;
  const box = form.querySelector('[data-f="keysError"]');
  const keys = parseKeyLines(form.elements['content_keys'].value);
  const fail = (text, detail) => { fillError(box, text, detail); box.hidden = false; };
  if (!keys.length) { fail(t('keysRequired')); return; }

  box.hidden = true;
  form.dataset.busy = '1';
  setSubmitting(form, true);
  try {
    const d = await api.addKeys(id, keys);
    form.elements['content_keys'].value = '';
    showMsg(t('keysAdded', ((d && d.added_kids) || keys).length), 'ok');
    onChanged();
  } catch (err) {
    const failure = fmt.failureText(t('addKeysFailedLead'), err);
    fail(failure.text, failure.detail);
  } finally {
    delete form.dataset.busy;
    setSubmitting(form, false);
  }
}

// ── init ────────────────────────────────────────────────────────────────────

export function initForms() {
  initAddForm();
  initEditModal();
  initDeleteModal();

  // One delegated handler for every "+ add" button, in both the add form and the
  // modal, so no markup needs an inline onclick (which a module cannot provide).
  document.addEventListener('click', e => {
    const btn = e.target.closest('[data-add-header]');
    if (btn) addHeaderRow(btn.dataset.addHeader);
    // The empty channel list offers its own add-channel button.
    if (e.target.closest('[data-open-add]')) openAdd();
  });

  document.addEventListener('click', e => {
    if (e.target.closest('[data-action="close-edit"]')) closeEdit();
    if (e.target.closest('[data-action="close-add"]')) closeAdd();
    if (e.target.closest('[data-action="close-delete"]')) closeDelete();
  });

  document.addEventListener('submit', e => {
    const form = e.target.closest && e.target.closest('[data-keys-form]');
    if (!form) return;
    e.preventDefault();
    submitKeys(form);
  });
}
