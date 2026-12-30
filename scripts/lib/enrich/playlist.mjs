import { readJson } from './io.mjs';

export const fetchPlaylist = async (date) => {
  const api = `https://apipr.polskieradio.pl/api/playlist?date=${date}&antenneId=3`;
  const response = await fetch(api);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const shows = await response.json();
  const show = shows.find((item) => /ciężko na serc/i.test(item.Title ?? ''));
  if (!show) throw new Error(`brak audycji w playliście z ${date}`);
  const showStart = Date.parse(show.Start);
  const songs = (show.Songs ?? []).map((song, index) => {
    const startMs = song.Start ? Date.parse(song.Start) : NaN;
    return {
      index: index + 1,
      offsetSec: Number.isFinite(startMs) && Number.isFinite(showStart) ? Math.round((startMs - showStart) / 1000) : null,
      start: song.Start ?? null,
      duration: song.Duration ?? null,
      artist: (song.Artist ?? '').trim() || null,
      title: (song.Title ?? '').trim() || null,
      album: song.AlbumTitle ?? null,
      fileUid: song.FileUID || null,
    };
  });
  return { version: 1, date, showStart: show.Start, source: api, songs };
};

const searchable = (value) =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/ł/g, 'l')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

export const playlistNameMatches = (song, track) => {
  const songArtist = searchable(song.artist);
  const songTitle = searchable(song.title);
  const trackArtist = searchable(track.artist);
  const trackTitle = searchable(track.title);
  if (!songArtist || !songTitle || !trackArtist || !trackTitle) return false;
  const artistMatch = songArtist === trackArtist || songArtist.includes(trackArtist) || trackArtist.includes(songArtist);
  const titleMatch = songTitle === trackTitle || songTitle.startsWith(trackTitle) || trackTitle.startsWith(songTitle);
  return artistMatch && titleMatch;
};

export const matchRadio = (songs, start, scale = 1) => {
  let best = null;
  for (const song of songs) {
    if (!Number.isFinite(song.offsetSec) || (!song.artist && !song.title)) continue;
    const diff = Math.abs(song.offsetSec * scale - start);
    if (!best || diff < best.diff) best = { song, diff };
  }
  return best && best.diff <= 90 ? best : null;
};

export const loadPlaylist = async (state) => {
  if (state.artifacts.playlist) return { playlist: state.artifacts.playlist, fetched: false, error: null };
  const saved = await readJson(state.playlistPath, null);
  if (saved?.songs) {
    state.artifacts.playlist = saved;
    return { playlist: saved, fetched: false, error: null };
  }
  try {
    const playlist = await fetchPlaylist(state.date);
    playlist.episodeId = state.id;
    state.artifacts.playlist = playlist;
    state.artifactDirty.playlist = true;
    state.playlistFetched = true;
    return { playlist, fetched: true, error: null };
  } catch (error) {
    console.log(`  API Radia: błąd — ${error.message}`);
    return { playlist: null, fetched: false, error: error.message };
  }
};
