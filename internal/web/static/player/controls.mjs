// What the player's controls say and when they act, pure: the words of the
// messages the page shows for a key or a tap, and the side of the video each
// one belongs to. page.js draws them.

// What a key that has no visible effect of its own says.
export const FULLSCREEN_REFUSED = '無法進入全螢幕';
export const muteMessage = muted => (muted ? '靜音' : '取消靜音');
// The digit keys: tenths is 0..9, the tenth of the video it jumps to.
export const seekToMessage = tenths => `跳到 ${tenths * 10}%`;

// A seek's message, and the side of the video it is about: backward is the
// left half, forward the right. total is the signed seconds the message
// reports, a run of taps adding its skips up. side is -1 or +1; every other
// message stays in the centre (side 0).
export function seekMessage(total) {
  return total < 0
    ? { text: `倒退 ${-total} 秒`, side: -1 }
    : { text: `快轉 ${total} 秒`, side: +1 };
}
