// The Quality preference of one channel in one browser: automatic, or one
// height. This module owns the rules (which track a height means, what is
// saved and restored, what the menu says) and drives the player's variant
// operations; the page only draws the view it hands out.
//
// player needs getVariantTracks(), configure(config) and
// selectVariantTrack(track, clearBuffer, safeMargin). storage is a
// getItem/setItem/removeItem object, or null for no persistence; a storage
// that throws never stops the preference from working for this session.

import { audioIdentity } from './tracks.mjs';
import { t } from './i18n.mjs';

// Keep nearby buffered media when manually switching quality, but drop farther
// future buffer so the new quality takes effect without a full rebuffer.
const QUALITY_SWITCH_SAFE_MARGIN = 3;

function chooseHighestBandwidth(tracks) {
  return tracks.reduce((best, t) => {
    if (!best) return t;
    return (t.bandwidth || 0) > (best.bandwidth || 0) ? t : best;
  }, null);
}

// The variant a height means: the one with the audio that is playing, else with
// the same audio in another codec (a low height may come in one of its own),
// else the highest bandwidth of that height.
function bestTrackForHeight(tracks, height) {
  const candidates = tracks.filter(t => (t.height || 0) === height);
  if (!candidates.length) return null;
  const active = tracks.find(t => t.active);
  for (const codec of active ? [true, false] : []) {
    const wanted = audioIdentity(active, { codec });
    const sameAudio = candidates.filter(t => audioIdentity(t, { codec }) === wanted);
    if (sameAudio.length) return chooseHighestBandwidth(sameAudio);
  }
  return chooseHighestBandwidth(candidates);
}

function heightsOf(tracks) {
  return [...new Set(tracks.map(t => t.height || 0).filter(h => h > 0))]
    .sort((a, b) => b - a);
}

export function createQuality({ player, storage, key }) {
  let pinned = null;     // null is automatic, else the height to keep to
  let offered = [];      // heights from the last tracks that could be read
  let unloaded = false;  // a reconnect is under way: choices are only recorded

  function save() {
    if (!storage) return;
    try {
      if (pinned === null) storage.removeItem(key);
      else storage.setItem(key, String(pinned));
    } catch (_) {}
  }

  function readTracks(what) {
    try {
      return player.getVariantTracks();
    } catch (err) {
      console.warn(`[quality ${what} tracks failed]`, err);
      return null;
    }
  }

  function remember() {
    const tracks = readTracks('offered');
    if (tracks) offered = heightsOf(tracks);
    return tracks;
  }

  function apply(clearBuffer) {
    if (pinned === null) {
      try {
        player.configure({ abr: { enabled: true } });
      } catch (err) {
        console.warn('[quality auto failed]', err);
      }
      return;
    }
    const tracks = readTracks('apply');
    if (!tracks) return;
    const target = bestTrackForHeight(tracks, pinned);
    try {
      player.configure({ abr: { enabled: false } });
    } catch (err) {
      console.warn('[quality fixed-mode failed]', err);
    }
    if (!target) return;
    try {
      if (clearBuffer) player.selectVariantTrack(target, true, QUALITY_SWITCH_SAFE_MARGIN);
      else player.selectVariantTrack(target, false);
    } catch (err) {
      console.warn('[quality select failed]', err);
    }
  }

  // A saved height the channel does not offer is dropped: keeping it would
  // turn ABR off with no track to select.
  function restore(tracks) {
    let height;
    try {
      height = storage ? parseInt(storage.getItem(key), 10) : NaN;
    } catch (_) {
      return;
    }
    if (!(height > 0) || !tracks) return;
    if (!tracks.some(t => t.height === height)) {
      save();
      return;
    }
    pinned = height;
  }

  return {
    loaded(initial) {
      unloaded = false;
      const tracks = remember();
      if (initial) restore(tracks);
      apply(false);
    },
    tracksChanged() {
      remember();
      apply(false);
    },
    unloaded() {
      unloaded = true;
    },
    choose(height) {
      pinned = height;
      save();
      if (!unloaded) apply(true);
    },
    view() {
      const tracks = readTracks('view');
      if (!tracks) return null;
      const active = tracks.find(t => t.active);
      const activeHeight = active && active.height ? active.height : null;
      const isPinned = pinned !== null;
      const items = [{
        label: activeHeight ? t('qualityAutoNow', activeHeight) : t('qualityAuto'),
        height: null,
        checked: !isPinned,
      }];
      for (const h of offered) items.push({ label: `${h}p`, height: h, checked: pinned === h });
      const badgeHeight = isPinned ? pinned : activeHeight;
      return {
        items,
        badge: badgeHeight ? String(badgeHeight) : '',
        pinned: isPinned,
        buttonLabel: isPinned
          ? t('qualityMenuPinned', pinned)
          : activeHeight ? t('qualityMenuAutoNow', activeHeight) : t('qualityMenuAuto'),
      };
    },
  };
}
