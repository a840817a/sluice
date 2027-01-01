// What there is to play around the playhead: what is buffered ahead of it,
// and what Shaka and the stream say of the rest. Each question is answered
// from the player and the video as they are now. A read that throws is
// answered as when there is nothing to say (0 for ahead, false for
// playsNothing, null for the others) and reported on the console, once per
// question until unloaded() is called.

// A list goes on only after a hole when its next segment, the first that ends
// more than this after what the playhead has of it, also starts more than this
// after it.
const HOLE_S = 0.5;
// A hole in a list is looked for when what the playhead has of that type ends
// no more than this ahead of the playhead.
const NEAR_S = 1;

export function createSupply({ player, video }) {
  const reported = new Set(); // the questions whose read has thrown

  function answer(question, otherwise, read) {
    try { return read(); } catch (err) {
      if (!reported.has(question)) {
        reported.add(question);
        console.warn(`[${question} failed]`, err);
      }
      return otherwise;
    }
  }
  // The manifest's variant that is playing; none when no track is active, or
  // there is no manifest or no variant with that id.
  function playing() {
    const active = player.getVariantTracks().find(t => t.active);
    return active && player.getManifest()?.variants.find(v => v.id === active.id);
  }
  return {
    // How much is buffered ahead of the playhead, in seconds.
    ahead: () => answer('buffered ahead', 0, () => {
      const at = video.currentTime, ranges = video.buffered;
      for (let i = 0; i < ranges.length; i++) {
        if (ranges.start(i) <= at + 0.1 && ranges.end(i) >= at) return ranges.end(i) - at;
      }
      return 0;
    }),
    // Looks at the segment lists of the playing variant's video and audio.
    // true when it has at least one and every one it has holds no segment;
    // false with no list and when no variant is playing.
    playsNothing: () => answer('plays nothing', false, () => {
      const variant = playing();
      const lists = ['video', 'audio'].map(type => variant?.[type]?.segmentIndex).filter(Boolean);
      return lists.length > 0 && lists.every(list => [...list].length === 0);
    }),
    // Where the playing audio runs out: where what is buffered of it ends, when
    // its next segment starts more than shortBy seconds later, or there is
    // none and the video lasts that much longer. null otherwise, and with
    // fewer than two audio tracks or no playing variant with an audio index.
    // With audio buffered, the next segment is the first of the list that
    // starts no earlier than a millisecond before that end.
    // The end Shaka gives a segment is taken when no buffered audio range
    // starts at or before the playhead (beyond the end of an HLS audio): Shaka
    // stretches the last segment of a DASH Period to the Period's end.
    audioEnd: shortBy => answer('audio end', null, () => {
      if (player.getAudioTracks().length < 2) return null;
      const segments = playing()?.audio?.segmentIndex;
      if (!segments) return null;
      const at = video.currentTime;
      let end = player.getBufferedInfo().audio.findLast(r => r.start <= at)?.end ?? null;
      const buffered = end !== null;
      let next = video.duration;
      for (const segment of segments) {
        const start = segment.getStartTime();
        if (buffered ? start >= end - 0.001 : start > at) { next = start; break; }
        if (!buffered) end = segment.getEndTime();
      }
      return end !== null && next - end > shortBy ? end : null;
    }),
    // Looks at the video and the audio of the playing variant. A list counts
    // when it ends no more than 0.5 s after the later of the playhead and the
    // end of the buffered range of its type that starts at or before the
    // playhead. Gives the smaller of the ends of the lists that count, the
    // end of the one that does when one does, and null when neither does
    // and when no variant is playing. A video without an index gives null;
    // an audio without one gives the end of the video's list when that list
    // counts, and null when it does not.
    listedEnd: () => answer('listed end', null, () => {
      const variant = playing();
      if (!variant) return null;
      const buffered = player.getBufferedInfo();
      let first = null;
      for (const type of ['video', 'audio']) {
        if (!variant[type]) continue;
        const segments = variant[type].segmentIndex;
        if (!segments) return first;
        let end = null;
        for (const segment of segments) end = segment.getEndTime();
        const has = buffered[type].findLast(r => r.start <= video.currentTime)?.end ?? 0;
        if (end !== null && end <= Math.max(has, video.currentTime) + 0.5 && (first === null || end < first)) first = end;
      }
      return first;
    }),
    // Where the lists of the playing variant go on after a hole ahead. For its
    // video and its audio: has is the later of the playhead and the end of the
    // buffered range of that type that starts at or before the playhead, and
    // the next segment is the first of the list that ends more than HOLE_S
    // after has. Gives the latest start of a next segment that starts more
    // than HOLE_S after has; null when there is none and when no variant is
    // playing. A type without an index is skipped, and so is one whose has is
    // more than NEAR_S ahead of the playhead.
    resumesAt: () => answer('resumes at', null, () => {
      const variant = playing();
      if (!variant) return null;
      const buffered = player.getBufferedInfo(), at = video.currentTime;
      let latest = null;
      for (const type of ['video', 'audio']) {
        const segments = variant[type]?.segmentIndex;
        if (!segments) continue;
        const has = Math.max(at, buffered[type].findLast(r => r.start <= at)?.end ?? at);
        if (has - at > NEAR_S) continue;
        for (const segment of segments) {
          if (segment.getEndTime() <= has + HOLE_S) continue;
          const start = segment.getStartTime();
          if (start > has + HOLE_S && (latest === null || start > latest)) latest = start;
          break;
        }
      }
      return latest;
    }),
    // A load starts over: a read that throws is reported again.
    unloaded() { reported.clear(); },
  };
}
