import { recognizeMarkerWithShazam } from '../shazam-marker.mjs';
import { ensureAudio, playerScale } from './media.mjs';
import { effectiveStarts, trackCandidates, trackEnd, trackKey } from './tracks.mjs';

const failCandidates = (state, items) => {
  for (const item of items) state.lookupErrors.add(trackKey(item.track));
};

export const runShazam = async (state) => {
  const stillTodo = trackCandidates({ episode: state.episode, override: state.override, marks: state.marks });
  if (stillTodo.length === 0) return;
  state.shazamChecked = stillTodo.length;
  if (!state.entry.audioUrl) {
    failCandidates(state, stillTodo);
    console.log(`  Shazam: pominięty — brak audioUrl (${stillTodo.length} utworów)`);
    return;
  }
  let audio = null;
  try {
    audio = await ensureAudio(state);
  } catch (error) {
    failCandidates(state, stillTodo);
    console.log(`  Shazam: błąd przygotowania — ${error.message}`);
    return;
  }
  const scale = await playerScale(state);
  const duration = state.duration;
  const startsNow = effectiveStarts(state.episode, state.override).sort((a, b) => a - b);
  for (const item of stillTodo) {
    const track = item.track;
    const start = Number(track.start);
    const end = trackEnd(track, startsNow, duration);
    try {
      const result = await recognizeMarkerWithShazam({ audioFile: audio, start, end, scale });
      if (result.found && result.title?.trim()) {
        if (result.artist?.trim()) track.artist = result.artist.trim();
        track.title = result.title.trim();
        if (result.album?.trim()) track.album = result.album.trim();
        track.sources = [...new Set([...(track.sources ?? []), 'shazam'])];
        track.nameSource = 'shazam';
        delete track.unrecognized;
        delete track.contextMiss;
        console.log(`  Shazam: ${start.toFixed(2)} → ${track.artist ?? '?'} — ${track.title}`);
      } else {
        console.log(`  Shazam: ${start.toFixed(2)} bez trafienia`);
      }
    } catch (error) {
      state.lookupErrors.add(trackKey(track));
      console.log(`  Shazam: ${start.toFixed(2)} błąd — ${error.message}`);
    }
  }
};
