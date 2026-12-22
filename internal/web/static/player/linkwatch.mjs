// Whether the network is what playback waits for: a media segment is on its
// way, or the last one failed because the server could not be reached. A
// reload brings nothing sooner then, and throws away what has arrived.
// Playback tells it of every segment request Shaka starts and ends.

// A request that never reported its end is forgotten after this long. A
// segment has no limit of its own, and takes minutes on a link much slower
// than the stream; one that takes longer than this is not worth waiting for.
const FORGET_MS = 600000;
// Shaka's HTTP_ERROR and TIMEOUT: no answer came. A bad status (1001) is an
// answer, and waiting does not change it.
const NO_ANSWER = new Set([1002, 1003]);

export function createLinkWatch({ now }) {
  const flying = new Map(); // request → when it started
  let unanswered = false;   // the last request to end got no answer

  function forget() {
    const time = now();
    for (const [request, since] of flying) if (time - since > FORGET_MS) flying.delete(request);
  }
  return {
    started(request) { flying.set(request, now()); },
    completed(request) { flying.delete(request); unanswered = false; },
    // aborted: Shaka dropped the request itself, for a seek or another quality.
    failed(request, code, aborted) {
      flying.delete(request);
      if (!aborted && NO_ANSWER.has(code)) unanswered = true;
    },
    // Whether the network has still to answer.
    owes() { forget(); return flying.size > 0 || unanswered; },
    // A load starts over: nothing of the last one counts.
    reset() { flying.clear(); unanswered = false; },
  };
}
