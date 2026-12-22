// The toast: one message fixed to the viewport, so it is seen wherever the page
// is scrolled.

import { t } from './i18n.mjs';

let msgTimer = null;

// How long a hidden toast keeps its words: longer than its fade-out.
const WIPE_MS = 400;
let wipeTimer = null;

// What is left clear above the toast, so the last thing on the page is not under it.
const ROOM_GAP = 16;

/**
 * Keeps the end of the page clear of the toast. The toast is fixed to the
 * viewport, so at the bottom of the page it would sit on the last row and its
 * buttons; #toastRoom, the last thing in the page, is as tall as the toast
 * stands (its height, its distance from the bottom and a gap) while the toast
 * shows, and nothing otherwise. The toast's text, and with it its height, changes
 * with the message and the width, so this runs on each of those.
 */
function reserveRoom() {
  const el = document.getElementById('msg');
  const room = el.hidden ? 0 : Math.ceil(innerHeight - el.getBoundingClientRect().top) + ROOM_GAP;
  const spacer = document.getElementById('toastRoom');
  const height = room ? `${room}px` : '';
  if (spacer.style.height !== height) spacer.style.height = height;
}

if (typeof ResizeObserver !== 'undefined') new ResizeObserver(reserveRoom).observe(document.getElementById('msg'));

/**
 * Shows a notification in the toast.
 *
 * Success clears itself after a few seconds; the timer handle is kept so a new
 * message cancels the previous countdown, otherwise an older timeout fires and
 * wipes the newer message off the screen. An error is sticky by default: one
 * that vanished while the operator looked elsewhere would never be read, so it
 * stays until closed or replaced.
 */
export function showMsg(text, type, { sticky = type === 'err', detail = '' } = {}) {
  const el = document.getElementById('msg');
  document.getElementById('msgText').textContent = text;
  // The server's own words, when this page could not translate them.
  const more = document.getElementById('msgDetail');
  more.textContent = detail ? t('technicalDetail', detail) : '';
  more.hidden = !detail;
  if (wipeTimer) {
    clearTimeout(wipeTimer);
    wipeTimer = null;
  }
  el.className = `toast ${type}`;
  el.setAttribute('aria-live', type === 'err' ? 'assertive' : 'polite');
  el.hidden = false;
  reserveRoom();
  if (msgTimer) {
    clearTimeout(msgTimer);
    msgTimer = null;
  }
  if (!sticky) {
    msgTimer = setTimeout(clearMsg, 4000);
  }
}

/**
 * Says something to a screen reader without showing it, in the page's one
 * status region (#announce). The text is replaced, so saying the same words
 * again after '' is a new announcement.
 */
export function announce(text) {
  document.getElementById('announce').textContent = text;
}

export function clearMsg() {
  const el = document.getElementById('msg');
  el.hidden = true;
  reserveRoom();
  // The toast fades out (admin.css) and is empty to a screen reader and to the
  // next message once it has: its words stay in it until then, so it does not
  // fade out as an empty box. `hidden` is not delayed.
  if (wipeTimer) clearTimeout(wipeTimer);
  wipeTimer = setTimeout(wipe, WIPE_MS);
  if (msgTimer) {
    clearTimeout(msgTimer);
    msgTimer = null;
  }
}

/** Empties the toast's text, unless a message has come in since it was hidden. */
function wipe() {
  wipeTimer = null;
  if (document.getElementById('msg').hidden) document.getElementById('msgText').textContent = '';
}

/**
 * Clears the toast only if it still shows `text`, so the notice that went away
 * is the one meant and not a message the operator has not read yet.
 */
export function clearMsgIf(text) {
  if (!document.getElementById('msg').hidden && document.getElementById('msgText').textContent === text) clearMsg();
}
