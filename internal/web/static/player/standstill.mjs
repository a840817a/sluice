// How long playback has stood where it is although it is meant to play, and
// when to try something about it. Only the playhead is believed: the video can
// report 'playing' while Shaka holds its rate at 0, and a seek to where there
// is nothing never ends. Playback calls look at least every few seconds.

// How long playback stands before something is tried: for the first time, and
// after each reload that did not make it play on.
const PATIENCE_MS = [8000, 16000, 30000];
// Playback plays on once it has moved this much. A reload can bring the last
// few seconds before the place it stands at again.
const PLAYS_ON_S = 8;

// held says that the viewer holds the playhead: the time still counts, but
// nothing is to be tried yet. onPlaysOn is called when playback plays on.
export function createStandstill({ video, held, now, onPlaysOn = () => {} }) {
  let at = null; // where the playhead was at the last look; null: not meant to play
  let since = 0; // since when it is there
  let lookedAt = 0;
  let moved = 0;
  let reloads = 0;

  // The milliseconds playback has stood still for.
  function look() {
    const time = now();
    if (video.paused || video.ended) { at = null; return 0; }
    if (at !== video.currentTime) {
      // What a seek skips is not played.
      if (at !== null && !video.seeking) moved += Math.max(0, Math.min(video.currentTime - at, (time - lookedAt) / 1000));
      at = video.currentTime;
      since = time;
      if (moved >= PLAYS_ON_S) { moved = 0; reloads = 0; onPlaysOn(); }
    }
    lookedAt = time;
    return held() ? 0 : time - since;
  }
  return {
    look,
    // Whether it is time to try something.
    isStuck: () => look() >= PATIENCE_MS[Math.min(reloads, PATIENCE_MS.length - 1)],
    // A reload is tried: the next waits longer.
    reloading() { reloads++; },
    // Playback starts again, if where it stood: the time counts from here.
    restart() { at = null; moved = 0; },
    // What was tried says nothing of what comes now.
    reset() { at = null; moved = 0; reloads = 0; },
  };
}
