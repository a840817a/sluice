// The Track preference at work in one playback: the viewer's subtitle and audio
// choice, kept in storage and here, so a storage that fails still lets it live
// through a recovery. This module tells Shaka what to start a load on, brings
// its selection to the choice once the load has ended and whenever the tracks
// change, and hands out the menu. What a choice means on a channel, and what
// the tracks are called, is tracks.mjs' to say.
//
// Shaka starts every load over, so between unloaded() and the end of the next
// load (audioLoaded, textLoaded) nothing is applied and no choice is taken.
// The quality module works between those two: an audio switch can move a
// pinned height, and the text comes last.
//
// player needs getAudioTracks(), getTextTracks(), selectAudioTrack(track),
// selectTextTrack(track), configure(config), isLive() and seekRange().
// storage is as in quality.mjs. shortBy is how many seconds an HLS VOD may end
// before its longest playlist and still count as whole.
import { t } from './i18n.mjs';
import { menuModel, trackNames, matchText, matchTier, wantOf, audioKeys, parsePreference, serialisePreference } from './tracks.mjs';

const SHAKA_MANIFEST = 0; // the request type of a manifest or a playlist

export function createTrackPreference({ player, storage, key, shortBy }) {
  const saved = read();
  let text = saved.text;          // 'off', a language and role, or undefined for no choice
  let textOn = saved.textOn;      // the last subtitles that were on
  let audio = saved.audio || null;
  // A track the C key turned on because the remembered language is not on this
  // channel: it plays for this visit only and is never written to storage.
  let borrowed = null;
  let loaded = false;
  let priming = false;
  let selectingAudio = false;
  // Shaka 5.3.7 gives an HLS VOD the length of the shorter of the video and the
  // audio it loads first, for as long as it is loaded. ownAudioFirst: the
  // remembered audio would cut this one, so a load starts on the stream's own
  // and the choice follows after it. ownAudioTried says that was tried for this
  // choice. longestPlaylist is how many seconds the longest media playlist of
  // the load under way lists, and null when none is under way.
  let ownAudioFirst = false;
  let ownAudioTried = false;
  let longestPlaylist = null;
  // Set at the end of load: the stream is not live and the longest playlist of
  // the last loadOnce of that call listed more than shortBy seconds beyond
  // vodEnd().
  let cut = false;

  function read() {
    try { return parsePreference(storage.getItem(key)); } catch (_) { return {}; }
  }
  // Writes one half of the preference. What another tab saved besides it stays.
  function save(half) {
    if (!storage) return;
    try {
      storage.setItem(key, serialisePreference({ ...read(), ...half }));
    } catch (_) {}
  }
  function readAudio() {
    try {
      return player.getAudioTracks();
    } catch (err) {
      console.warn('[audio tracks failed]', err);
      return null;
    }
  }
  function readText() {
    try {
      return player.getTextTracks();
    } catch (err) {
      console.warn('[text tracks failed]', err);
      return null;
    }
  }

  // Tells Shaka the language and role to start on at the next load. Nothing is
  // told when nothing is chosen: it then starts on the stream's own audio. It
  // also falls back to that when a role is not on the channel (an HLS stream
  // has none), so the language alone follows as a second choice.
  function preferAudio() {
    if (!audio || audio.language.trim().toLowerCase() === 'und') return;
    const { language, role } = audio;
    try {
      player.configure({ preferredAudio: role ? [{ language, role }, { language }] : [{ language }] });
    } catch (err) {
      console.warn('[audio preference failed]', err);
    }
  }
  const vodEnd = () => player.seekRange().end;
  // Loads once and answers how long its longest playlist was.
  async function loadOnce(attempt) {
    longestPlaylist = 0;
    if (ownAudioFirst) player.configure({ preferredAudio: [] });
    else preferAudio();
    try {
      await attempt();
      return longestPlaylist;
    } finally {
      longestPlaylist = null;
    }
  }

  function selectAudio(track) {
    if (track.active) return;
    selectingAudio = true;
    try {
      player.selectAudioTrack(track);
    } catch (err) {
      console.warn('[audio select failed]', err);
    } finally {
      selectingAudio = false;
    }
  }
  // Brings the playing audio to what the viewer chose: the track their choice
  // means on these tracks. A channel without it keeps Shaka's own pick, and
  // so does one that already plays a track the choice means equally.
  function applyAudio() {
    if (!loaded || selectingAudio || !audio) return;
    const tracks = readAudio();
    if (!tracks || tracks.length < 2) return;
    const tier = matchTier(tracks, audio);
    if (tier.length && !tier.some(t => t.active)) selectAudio(tier[0]);
  }

  function wantedText(tracks) {
    const remembered = text && text !== 'off' ? matchText(tracks, text) : null;
    return remembered || (borrowed ? matchText(tracks, borrowed) : null);
  }
  // Brings Shaka's selection to what the viewer chose: the track their choice
  // means on these tracks, or off when it means none (also for no choice at
  // all). It selects only when the two differ.
  function applyText() {
    if (!loaded || priming) return;
    const tracks = readText();
    if (!tracks) return;
    const wanted = wantedText(tracks);
    const current = tracks.find(t => t.active) || null;
    if ((wanted?.id ?? null) === (current?.id ?? null)) return;
    try {
      player.selectTextTrack(wanted);
    } catch (err) {
      console.warn('[text select failed]', err);
    }
  }
  // Shaka 5.3.7 streams HLS text only if a text track was on when the load
  // began; one chosen later gets no cues at all. So a load that ends with the
  // text off turns the first track on and off again in the same tick, which
  // draws nothing and lets any track be chosen later.
  function primeText(tracks) {
    priming = true;
    try {
      player.selectTextTrack(tracks[0]);
      player.selectTextTrack(null);
    } catch (err) {
      console.warn('[text prime failed]', err);
    } finally {
      priming = false;
    }
  }

  // id is a text track's id, or null for off. The answer is whether the choice
  // was taken. chooseAudio's is false when it was not; 'reload' when it was,
  // cut is set and the chosen track was not the active one; true otherwise.
  function chooseText(id) {
    if (!loaded) return false;
    const tracks = readText();
    const track = id === null || !tracks ? null : tracks.find(t => t.id === id);
    if (id !== null && !track) return false;
    borrowed = null;
    if (track) text = textOn = wantOf(track);
    else text = 'off';
    save({ text, textOn });
    applyText();
    return true;
  }

  return {
    // load runs attempt, which loads the source, with the remembered audio. An
    // HLS VOD which that one cuts short is loaded again with the stream's own
    // audio first, unless that cuts it shorter still. Then sets cut.
    async load(attempt) {
      let longest = await loadOnce(attempt);
      if (audio && !ownAudioTried && !player.isLive()) {
        const end = vodEnd();
        if (longest - end > shortBy) {
          ownAudioFirst = ownAudioTried = true;
          longest = await loadOnce(attempt);
          if (vodEnd() < end) {
            ownAudioFirst = false;
            longest = await loadOnce(attempt);
          }
        }
      }
      cut = !player.isLive() && longest - vodEnd() > shortBy;
    },
    // Shaka's response filter.
    readPlaylist(type, response) {
      if (type !== SHAKA_MANIFEST || longestPlaylist === null) return;
      let seconds = 0;
      for (const [, length] of new TextDecoder().decode(response.data).matchAll(/^#EXTINF:([\d.]+)/gm)) seconds += Number(length);
      longestPlaylist = Math.max(longestPlaylist, seconds);
    },
    unloaded() { loaded = false; },
    audioLoaded() {
      loaded = true;
      applyAudio();
    },
    textLoaded() {
      const tracks = readText();
      if (tracks && tracks.length && !wantedText(tracks) && !tracks.some(t => t.active)) primeText(tracks);
      applyText();
    },
    applyAudio,
    applyText,
    // rowKey is an audio track's row key (see audioKeys).
    chooseAudio(rowKey) {
      if (!loaded) return false;
      const tracks = readAudio();
      const track = tracks && tracks[audioKeys(tracks).indexOf(rowKey)];
      if (!track) return false;
      const answer = cut && !track.active ? 'reload' : true;
      audio = wantOf(track);
      ownAudioFirst = ownAudioTried = false;
      save({ audio });
      preferAudio();
      selectAudio(track);
      return answer;
    },
    chooseText,
    // toggleText is the C key: off when a track is on; else the remembered
    // language when the channel has it, else the first track. The answer is what
    // to tell the viewer, or null when nothing can be said.
    toggleText() {
      const tracks = loaded ? readText() : null;
      if (!tracks) return null;
      if (!tracks.length) return t('noSubtitles');
      const on = tracks.find(t => t.active);
      const remembered = text && text !== 'off' ? text : textOn;
      const known = remembered ? matchText(tracks, remembered) : null;
      const track = on ? null : known || tracks[0];
      // Only a choice in the menu changes the remembered language: a track
      // turned on or off here without it being on this channel is not saved.
      if (remembered && !known && (on ? borrowed : true)) {
        borrowed = on ? null : wantOf(track);
        applyText();
      } else chooseText(track ? track.id : null);
      return t('subtitlesState', track ? trackNames(tracks)[tracks.indexOf(track)] : t('off'));
    },
    // The finished tracks menu, or null when the tracks cannot be read.
    view() {
      const tracks = readText();
      return tracks && menuModel({ text: tracks, audio: readAudio() || [] });
    },
  };
}
