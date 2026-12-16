# Upgrade notes

- A `channels.json` that still has `keep_all_segments: false` for a channel no longer
  gets the sliding window: the key is ignored, without a warning, and the channel keeps
  everything until it is edited to `history: window` (or the gateway's `store.history` is
  set to `window`). A `true` needs no change.
- New channels signal no DRM system unless asked for: a create request that leaves
  out `enable_playready` / `enable_widevine` now gets them off (it got them on), and the
  admin form's boxes start unticked. So does an edit that leaves them out, which turned
  them on before. Existing channels are unchanged: one stored with the switches on keeps
  them, and a `channels.json` entry written before the switches existed, which names
  neither, keeps both on.
- The first restart of a `window` channel under `store.cleanup: on_expire` deletes the
  segment files it finds beyond the newest 120 per Representation, such as those an earlier
  run under `all` left, when the channel stores its next segment. A Representation the
  restart could not read (its init or segment timing missing) is left alone.
