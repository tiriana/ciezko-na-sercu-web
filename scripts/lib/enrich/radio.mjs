import { applyOverrides } from '../../../lib/overrides.mjs';
import { round } from './io.mjs';
import { playerScale } from './media.mjs';
import { loadPlaylist, matchRadio, playlistNameMatches } from './playlist.mjs';
import { effectiveStarts, trackCandidates, trackKey } from './tracks.mjs';

const matchTodoToRadio = (state, songs, scale, candidates) => {
  const remaining = [];
  for (const item of candidates) {
    const start = Number(item.track.start);
    const radio = matchRadio(songs, start, scale);
    if (!radio) {
      remaining.push(item);
      continue;
    }
    const song = radio.song;
    if (song.artist?.trim()) item.track.artist = song.artist.trim();
    if (song.title?.trim()) item.track.title = song.title.trim();
    if (song.album?.trim()) item.track.album = song.album.trim();
    delete item.track.unrecognized;
    delete item.track.contextMiss;
    console.log(`  API Radia: ${start.toFixed(2)} → ${item.track.artist} — ${item.track.title} (start ±${Math.round(radio.diff)} s)`);
  }
  return remaining;
};

const TOPIC_LEAD_SEC = 15;

export const snapPlaylistStart = (start, topics = []) => {
  const candidates = topics.filter((topic) => {
    const topicStart = Number(topic.start);
    const topicEnd = Number(topic.end);
    return Number.isFinite(topicStart) && Number.isFinite(topicEnd) && topicEnd > start && start >= topicStart - TOPIC_LEAD_SEC;
  });
  if (candidates.length === 0) return start;
  const nearest = candidates.sort(
    (left, right) => Math.abs(Number(left.start) - start) - Math.abs(Number(right.start) - start)
  )[0];
  return round(Number(nearest.end));
};

const addMissingPlaylistSongs = (state, songs, scale) => {
  const { episode, override } = state;
  const effectiveTracks = [
    ...(applyOverrides(episode, override).tracks ?? []).map((track) => ({ track, source: 'episode' })),
    ...(override.addTracks ?? []).map((track) => ({ track, source: 'override' })),
  ];
  const playlistSongs = songs
    .filter((song) => Number.isFinite(song.offsetSec) && (song.artist || song.title))
    .sort((left, right) => left.offsetSec - right.offsetSec);
  const unmatchedTracks = new Set(effectiveTracks);
  const unmatchedSongs = [];
  for (const song of playlistSongs) {
    let best = null;
    for (const item of unmatchedTracks) {
      if (!playlistNameMatches(song, item.track)) continue;
      const diff = Math.abs(Number(item.track.start) - song.offsetSec * scale);
      if (!best || diff < best.diff) best = { item, diff };
    }
    if (best) unmatchedTracks.delete(best.item);
    else unmatchedSongs.push(song);
  }
  const timePairs = [];
  for (const song of unmatchedSongs) {
    for (const item of unmatchedTracks) {
      const diff = Math.abs(Number(item.track.start) - song.offsetSec * scale);
      if (diff <= 90) timePairs.push({ song, item, diff });
    }
  }
  timePairs.sort((left, right) => left.diff - right.diff);
  const matchedByTime = new Set();
  for (const pair of timePairs) {
    if (matchedByTime.has(pair.song) || !unmatchedTracks.has(pair.item)) continue;
    matchedByTime.add(pair.song);
    unmatchedTracks.delete(pair.item);
  }
  const missingSongs = unmatchedSongs.filter((song) => !matchedByTime.has(song));
  if (missingSongs.length > 0) {
    const effective = applyOverrides(episode, override);
    const topics = [...(effective?.topics ?? []), ...(override.addTopics ?? [])];
    const startsNow = effectiveStarts(episode, override).sort((a, b) => a - b);
    const duration = state.duration;
    const seenStarts = [...startsNow];
    const placed = [];
    for (const song of missingSongs) {
      const rawStart = round(Number(song.offsetSec) * scale);
      const start = snapPlaylistStart(rawStart, topics);
      if (seenStarts.some((value) => Math.abs(value - start) <= 0.01)) {
        console.log(`  pominięto z playlisty ${start.toFixed(2)}  ${song.artist ?? '?'} — ${song.title ?? '?'}: znacznik już tu jest`);
        continue;
      }
      seenStarts.push(start);
      placed.push({ song, start });
    }
    const newStarts = [...seenStarts].sort((a, b) => a - b);
    for (const { song, start } of placed) {
      const next = newStarts.find((value) => value > start + 0.001);
      const requested = next ? next - start : 180;
      const durationSec = Math.max(0, Math.min(requested, duration ? duration - start : requested));
      override.addTracks.push({
        artist: song.artist?.trim() ?? '',
        title: song.title?.trim() ?? '',
        album: song.album?.trim() ?? '',
        start,
        durationSec: round(durationSec),
      });
      console.log(`  + z playlisty ${start.toFixed(2)}  ${song.artist ?? '?'} — ${song.title ?? '?'}`);
    }
    override.addTracks.sort((left, right) => Number(left.start) - Number(right.start));
  }
  console.log(`  playlista: ${playlistSongs.length} utworów, brakuje ${missingSongs.length}`);
};

export const runRadio = async (state) => {
  const { playlist, error } = await loadPlaylist(state);
  const songs = playlist?.songs ?? [];
  const scale = await playerScale(state);
  const candidates = trackCandidates({ episode: state.episode, override: state.override, marks: state.marks });
  state.candidatesCount = candidates.length;
  console.log(`  utwory #TODO do sprawdzenia: ${candidates.length}`);
  const remaining = matchTodoToRadio(state, songs, scale, candidates);
  if (error) {
    for (const item of remaining) state.lookupErrors.add(trackKey(item.track));
  }
  if (songs.length > 0 && !error) addMissingPlaylistSongs(state, songs, scale);
  else if (error) console.log('  playlista: pominięta — API niedostępne');
};
