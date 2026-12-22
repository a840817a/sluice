// What the player's controls say and when they act, pure: the words of the
// messages the page shows for a key or a tap, and the side of the video each
// one belongs to. page.js draws them.
import { t } from './i18n.mjs';

// What a key that has no visible effect of its own says.
export const fullscreenRefused = () => t('fullscreenRefused');
export const muteMessage = muted => (muted ? t('mute') : t('unmute'));
// The digit keys: tenths is 0..9, the tenth of the video it jumps to.
export const seekToMessage = tenths => t('seekTo', tenths * 10);

// A seek's message, and the side of the video it is about: backward is the
// left half, forward the right. total is the signed seconds the message
// reports, a run of taps adding its skips up. side is -1 or +1; every other
// message stays in the centre (side 0).
export function seekMessage(total) {
  return total < 0
    ? { text: t('seekBack', -total), side: -1 }
    : { text: t('seekForward', total), side: +1 };
}

// What the play button is and says: a finite stream that played to its end
// offers a replay, a paused video play, a playing one pause. A live stream has
// no end to reach, so it never offers one. icon is the id suffix of the icon
// shown (ico-play, ico-pause, ico-replay).
export function playFace({ paused, ended, live }) {
  if (ended && !live) return { name: t('replay'), icon: 'replay' };
  return paused ? { name: t('play'), icon: 'play' } : { name: t('pause'), icon: 'pause' };
}

// Whether the controls that need a player to act can: from the page's load
// until the first load has finished they cannot, and after a fatal error they
// cannot again. The mute and volume controls and fullscreen do not wait: they
// work on the page's own video element.
export const canAct = ({ ready, failed }) => !!ready && !failed;

// The ids of the buttons that do nothing without it.
export const NEEDS_PLAYER_BUTTONS = ['btn-play', 'btn-back', 'btn-fwd', 'btn-live', 'trk-btn', 'qual-btn', 'btn-pip'];

// The keyboard follows the buttons. These are the shortcut actions (keys.mjs)
// that need the player; the volume, mute, fullscreen and Escape keys do not.
const KEYS_NEEDING_PLAYER = new Set(['toggle', 'back', 'forward', 'backLong', 'forwardLong', 'subtitles', 'seekTo', 'pip']);
export const keyActs = (action, able) => able || !KEYS_NEEDING_PLAYER.has(action);
