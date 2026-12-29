import { lookupAlbum } from '../album-lookup.mjs';
import { isTrackGap } from './gap.mjs';
import { clean, isTrackOk } from './tracks.mjs';

export const runAlbums = async (state) => {
  const cache = new Map();
  let added = 0;
  for (const track of [...(state.episode.tracks ?? []), ...(state.override.addTracks ?? [])]) {
    if (String(track.album ?? '').trim() || isTrackGap(track) || isTrackOk(track, state.marks)) continue;
    const key = `${clean(track.artist)}|${clean(track.title)}`;
    let found = cache.get(key);
    if (found === undefined) {
      found = await lookupAlbum({
        artist: track.artist,
        title: track.title,
        onError: (provider, error) => console.log(`  album: błąd ${provider} — ${error.message}`),
      });
      cache.set(key, found);
    }
    if (!found) continue;
    track.album = found.album;
    added += 1;
    console.log(`  album: ${track.artist} — ${track.title} → ${found.album} [${found.source}]`);
  }
  if (added > 0) console.log(`  albumy uzupełnione: ${added}`);
};
