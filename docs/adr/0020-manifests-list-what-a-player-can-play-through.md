# Manifests list what a player can play through, not everything stored

The tracks of a source are not stored in step: audio can start before video, a segment can be lost in one track only, a quality can stop early, and a declared track may never arrive. A manifest that named everything stored, as it was stored, gave players presentations they could not play. Shaka Player 5.3.7 does not take up an AdaptationSet that first appears in a Period it has loaded, so one that loaded while only the audio was listed stayed without a picture until it was reloaded, and showed no error. It never started a channel whose audio began 14 s before its video, because the two buffers had no time in common, and it stalled for good at the end of a track that stopped before the others.

As of 2026-12-15 the gateway leaves out what would stop a player, although it is stored:

- **A live start.** A live DASH manifest lists the audio and the video of a Period from where the later of the two starts, and nothing of the Period while only one of them holds a segment.
- **A live cut.** A live DASH manifest that would start after a hole waits until every audio and video AdaptationSet has a segment after the hole.
- **The wait is bounded.** Either wait ends once more than 10 s is listed or held without the other track (`liveCutWait`). That track is then taken to have stopped, and the rest goes on without it.
- **A VOD's range.** A VOD plays each Period from where its audio and its video have both started to where the first of the two ends, each taken as its longest track.
- **Short alternatives.** A player picks a video quality, and an audio Representation within one AdaptationSet, by itself. A VOD leaves out one that misses more than 10 s of a Period while another covers it.
- **Tracks with nothing stored.** A VOD does not name them. A live DASH manifest leaves one out beside a stored sibling of its AdaptationSet.

We chose this over listing everything and leaving the choice to the player, because the player does not recover from these cases by itself. We chose a bounded wait over waiting for as long as it takes, because one track that has stopped must not hold up the others. The cost is that a viewer is not offered some of what is on disk.

## Consequences

- Stored media that no manifest lists is not a defect by itself. A VOD says what it leaves out in `vod_warnings` (ADR-0004), and the files stay for the local playlists and an Export.
- The rules live in three places: `internal/manifest` for the live manifest, `index.PublishFinished` for a VOD's range, and `internal/presentation` for the Representations a VOD leaves out. A change to one needs a run in a real player with tracks of unequal length (`docs/agents/testing.md`).
- Text holds nothing up. A live manifest clips it to where the audio and the video start together; a VOD plays it from its own start and cuts it where the Period ends.
- An MPEG-TS source is served whole, because its tracks do not say where they are beside one another.
- A short audio track in an AdaptationSet of its own stays listed, with a warning: a viewer has to choose it.
- The live HLS playlists do not wait.
- Reopen this if players in use take up tracks that appear late and play past the end of a short one.
