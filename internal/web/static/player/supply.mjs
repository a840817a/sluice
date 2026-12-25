// What there is to play around the playhead: what is buffered ahead of it,
// and what Shaka and the stream say of the rest. Each question is answered
// from the player and the video as they are now. A read that throws is
// answered as when there is nothing to say (0 for ahead, null for the others)
// and reported on the console, once per question until unloaded() is called.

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
    // Looks at the video, then the audio, of the playing variant, and gives
    // the end of the first one's list that ends no more than 0.5 s after the
    // later of the playhead and the end of the buffered range that starts at
    // or before it. null when neither list does, when no variant is playing,
    // and when a stream this comes to has no index.
    listedEnd: () => answer('listed end', null, () => {
      const variant = playing();
      if (!variant) return null;
      const buffered = player.getBufferedInfo();
      for (const type of ['video', 'audio']) {
        if (!variant[type]) continue;
        const segments = variant[type].segmentIndex;
        if (!segments) return null;
        let end = null;
        for (const segment of segments) end = segment.getEndTime();
        const has = buffered[type].findLast(r => r.start <= video.currentTime)?.end ?? 0;
        if (end !== null && end <= Math.max(has, video.currentTime) + 0.5) return end;
      }
      return null;
    }),
    // A load starts over: a read that throws is reported again.
    unloaded() { reported.clear(); },
  };
}
