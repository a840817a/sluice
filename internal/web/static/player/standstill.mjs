// What a playhead that stands still means: how long playback has stood where it
// is although it is meant to play, why, and whether it is time to try
// something about it. That it stands is read from the playhead: the video can
// report 'playing' while Shaka holds its rate at 0, and a seek to where there
// is nothing never ends. Playback asks shows() every 500 ms and judge() every
// 2 s, and does what the answer calls for.

// How long playback stands before something is tried: for the first time, and
// after each reload that did not make it play on.
const PATIENCE_MS = [8000, 16000, 30000];
// Playback plays on once it has moved this much. A reload can bring the last
// few seconds before the place it stands at again.
const PLAYS_ON_S = 8;
// The spinner shows once the playhead has stood this long though it is meant
// to play, whatever the video and Shaka report.
const STILL_SHOWS_MS = 1000;
// How long the playhead stands at the end of an audio that ran out before the
// viewer is told.
const AUDIO_OVER_AFTER_MS = 2000;

// held says that the viewer holds the playhead: look then gives 0 and shows
// false, and neither stopwatch is stopped. link says whether the network has
// still to answer (linkwatch.mjs), supply what there is to play around the
// playhead (supply.mjs). onPlaysOn is called when playback plays on.
export function createStandstill({ video, held, now, link, supply, onPlaysOn = () => {} }) {
  let at = null; // where the playhead was at the last look; null: not meant to play
  let since = 0; // since when it is there
  let lookedAt = 0;
  let moved = 0;
  let reloads = 0;
  // Where the playhead was when shows() last saw it move, and when.
  let stoodAt = null;
  let stoodSince = 0;
  // Where the playhead stood when the live stream listed nothing more, and
  // where that list ended.
  let ranOut = null;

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
  // Forgets the place (at) and how far playback has moved.
  function restart() { at = null; moved = 0; }

  return {
    // Whether playback that is meant to play has stood long enough to say so.
    shows() {
      const place = video.currentTime, time = now();
      if (video.paused || video.ended || place !== stoodAt) { stoodAt = place; stoodSince = time; return false; }
      return !held() && time - stoodSince >= STILL_SHOWS_MS;
    },
    // What is to be done about the playhead, or null for nothing:
    //   'audioOver' it stands where the audio of a VOD ran out;
    //   'link'      it waits for the network;
    //   'source'    it waits for a live source that lists nothing more;
    //   'stuck'     it has stood too long with none of those to explain it.
    // live says that the stream is live. open says that a stream is loaded and
    // no reload is due: without it only the end of the audio is judged.
    // audioEnd is where the playing audio runs out, or null. needs is how many
    // seconds playback has to have ahead to play on.
    judge({ live, open, audioEnd, needs }) {
      if (audioEnd !== null && video.currentTime >= audioEnd - 1 && look() >= AUDIO_OVER_AFTER_MS) return 'audioOver';
      if (!open) return null;
      // With a look that gives a time above 0: whether less is ahead than
      // needs while the network has still to answer.
      if (look() > 0 && supply.ahead() < needs && link.owes()) { restart(); return 'link'; }
      const stuck = look() >= PATIENCE_MS[Math.min(reloads, PATIENCE_MS.length - 1)];
      const waits = ranOut?.at === video.currentTime;
      if (!stuck && !waits) return null;
      // A live stream whose source has stopped has only to be waited for: a
      // reload would play the last seconds again and stop at the same place,
      // and Shaka plays on by itself once there is more. Not so when more came
      // and playback still stands where it was: it is beyond what the source
      // makes. While it waits, each look counts from here: what is listed next
      // is given its time to arrive.
      const end = live ? supply.listedEnd() : null, place = video.currentTime;
      if (end !== null && !(ranOut?.at === place && ranOut.end < end)) {
        ranOut = { at: place, end };
        restart();
        return 'source';
      }
      if (!stuck) return null;
      // At its very end a VOD has nothing more to bring.
      return !live && video.duration - video.currentTime < 0.5 ? null : 'stuck';
    },
    // Takes a look now: a place first seen by it counts from this moment.
    // Playback calls it from markWaiting.
    noticed() { look(); },
    // A reload is tried: the next waits longer.
    reloading() { reloads++; },
    restart,
    // What was tried says nothing of what comes now.
    reset() { at = null; moved = 0; reloads = 0; },
  };
}
