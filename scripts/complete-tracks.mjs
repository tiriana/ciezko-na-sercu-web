#!/usr/bin/env node
/**
 * Pełny obchód odcinka: słabe znaczniki → utwory z #TODO → rozpoznanie w API
 * Radia i Shazamie → usunięcie wciąż nierozpoznanych → deduplikacja kolejnych
 * znaczników o tym samym wykonawcy i tytule.
 *
 *   node scripts/complete-tracks.mjs <id|slug>... [--write]
 *
 * Domyślnie tylko raportuje; `--write` zapisuje zmiany w data/episodes,
 * data/overrides i data/artifacts. Domyślnie odcinki z co najmniej jednym „ok” są pomijane;
 * `--include-partial` dopuszcza częściowo oznaczone, a `--all-not-ok` wybiera wszystkie poza pełnym „ok”.
 */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { applyOverrides, normalize } from '../lib/overrides.mjs';
import { frozenEpisodes } from './frozen.mjs';
import { lookupAlbum } from './lib/album-lookup.mjs';
import { reviewKeyOf } from './lib/markers.mjs';
import { recognizeMarkerWithShazam } from './lib/shazam-marker.mjs';
import { peaksFromAudio, resample } from './lib/peaks.mjs';
import { mediaDurationOf, scaleOf } from './lib/timeline.mjs';
import { findWeakMarkers } from './lib/weak-markers.mjs';

const run = promisify(execFile);
const TODO_ARTIST = '#TODO - wykonawca';
const TODO_TITLE = '#TODO - rozpoznaj piosenkę';
const AUDIO_CACHE = '.cache/audio';

const args = process.argv.slice(2);
const write = args.includes('--write');
const json = args.includes('--json');
const allNotOk = args.includes('--all-not-ok');
const includePartial = args.includes('--include-partial');
const wanted = args.filter((arg) => !arg.startsWith('--')).flatMap((arg) => arg.split(',').map((v) => v.trim()).filter(Boolean));
if (wanted.length === 0 && !allNotOk) {
  console.error('Użycie: node scripts/complete-tracks.mjs <id|slug>... [--write] [--json] [--all-not-ok --include-partial]');
  process.exit(1);
}

const root = process.cwd();
const readJson = (file, fallback = null) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
};
const writeJson = (file, value) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};
const round = (value) => Math.round(value * 100) / 100;
const clean = (value) => normalize(value);
const isTodo = (track) =>
  Boolean(track?.unrecognized) ||
  /#TODO/i.test(`${track?.artist ?? ''} ${track?.title ?? ''}`) ||
  !String(track?.artist ?? '').trim() ||
  !String(track?.title ?? '').trim();
const sameNamedTrack = (left, right) => {
  const artist = clean(left?.artist);
  const title = clean(left?.title);
  return (
    artist !== '' &&
    title !== '' &&
    !artist.startsWith('#todo') &&
    !title.startsWith('#todo') &&
    artist === clean(right?.artist) &&
    title === clean(right?.title)
  );
};

const searchable = (value) =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/ł/g, 'l')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const playlistNameMatches = (song, track) => {
  const songArtist = searchable(song.artist);
  const songTitle = searchable(song.title);
  const trackArtist = searchable(track.artist);
  const trackTitle = searchable(track.title);
  if (!songArtist || !songTitle || !trackArtist || !trackTitle) return false;
  const artistMatch = songArtist === trackArtist || songArtist.includes(trackArtist) || trackArtist.includes(songArtist);
  const titleMatch = songTitle === trackTitle || songTitle.startsWith(trackTitle) || trackTitle.startsWith(songTitle);
  return artistMatch && titleMatch;
};

const catalog = readJson(path.join(root, 'data/catalog.json'), { episodes: [] });
const reviewed = readJson(path.join(root, 'data/reviewed.json'), { episodes: {} });
const byKey = new Map();
for (const entry of catalog.episodes ?? []) {
  byKey.set(entry.id, entry);
  for (const slug of entry.slugs ?? [entry.slug]) byKey.set(slug, entry);
}
const marksFor = (id) => reviewed.episodes?.[id] ?? {};
const isTrackOk = (track, marks) => marks[reviewKeyOf('track', track)] === true;
const isFullyOk = (entry) => {
  const episode = readJson(path.join(root, 'data/episodes', `${entry.id}.json`), null);
  if (!episode) return false;
  const override = readJson(path.join(root, 'data/overrides', `${entry.id}.json`), null) ?? {};
  const effective = applyOverrides(episode, override);
  const markers = [
    ...(effective?.tracks ?? []).map((track) => reviewKeyOf('track', track)),
    ...(override.addTracks ?? []).map((track) => reviewKeyOf('track', track)),
    ...(effective?.topics ?? []).map((topic) => reviewKeyOf('topic', topic)),
    ...(override.addTopics ?? []).map((topic) => reviewKeyOf('topic', topic)),
  ];
  const marks = marksFor(entry.id);
  return markers.length > 0 && markers.every((key) => marks[key] === true);
};
const targets = allNotOk
  ? (catalog.episodes ?? []).filter((entry) => !isFullyOk(entry))
  : wanted.map((key) => byKey.get(key));
if (targets.some((entry) => !entry)) {
  console.error(`Nieznany odcinek: ${wanted.filter((key, index) => !targets[index]).join(', ')}`);
  process.exit(1);
}

const frozen = frozenEpisodes(root);
const peaksIndex = readJson(path.join(root, 'data/peaks/index.json'), { episodes: {} });

const fetchPlaylist = async (date) => {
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

const matchRadio = (songs, start, scale = 1) => {
  let best = null;
  for (const song of songs) {
    if (!Number.isFinite(song.offsetSec) || (!song.artist && !song.title)) continue;
    const diff = Math.abs(song.offsetSec * scale - start);
    if (!best || diff < best.diff) best = { song, diff };
  }
  return best && best.diff <= 90 ? best : null;
};

const audioFile = (id, audioUrl) =>
  path.join(root, AUDIO_CACHE, `${id}-${createHash('sha1').update(audioUrl).digest('hex').slice(0, 8)}.mp3`);

const ensureAudio = async (id, audioUrl) => {
  const file = audioFile(id, audioUrl);
  try {
    if (statSync(file).size > 1_000_000) return file;
  } catch {}
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${randomUUID()}`;
  try {
    await run('curl', ['-sSL', '--fail', '--max-time', '900', '-o', temp, audioUrl], { timeout: 900_000 });
    await rename(temp, file);
    return file;
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw new Error(`nie udało się pobrać nagrania: ${error.message}`);
  }
};

const effectiveStarts = (episode, override) => {
  const effective = applyOverrides(episode, override);
  return [
    ...(effective?.tracks ?? []).map((track) => Number(track.start)),
    ...(effective?.topics ?? []).map((topic) => Number(topic.start)),
    ...(override.addTracks ?? []).map((track) => Number(track.start)),
    ...(override.addTopics ?? []).map((topic) => Number(topic.start)),
  ].filter(Number.isFinite);
};

const trackEnd = (track, starts, duration) => {
  const start = Number(track.start);
  if (Number.isFinite(track.end) && track.end > start) return track.end;
  if (track.durationSec > 0) return start + Number(track.durationSec);
  const next = starts.filter((value) => value > start + 0.001).sort((a, b) => a - b)[0];
  if (next) return next;
  return Number.isFinite(duration) && duration > start ? duration : start + 180;
};

let failures = 0;
for (const entry of targets) {
  const id = entry.id;
  if (isFullyOk(entry)) {
    console.log(`${entry.date} ${entry.id.slice(0, 8)}: pominięte — wszystkie znaczniki mają „ok”`);
    continue;
  }
  if (frozen.has(id) && !includePartial) {
    console.log(`${entry.date} ${entry.id.slice(0, 8)}: pominięte — odcinek ma znaczniki „ok” (użyj --include-partial)`);
    continue;
  }
  const marks = marksFor(id);
  const episodePath = path.join(root, 'data/episodes', `${id}.json`);
  const overridePath = path.join(root, 'data/overrides', `${id}.json`);
  const episode = readJson(episodePath, null);
  if (!episode) {
    console.error(`${entry.date} ${entry.id.slice(0, 8)}: brak opracowania odcinka`);
    failures += 1;
    continue;
  }
  const override = readJson(overridePath, null) ?? {
    version: 1,
    tracks: [],
    topics: [],
    addTracks: [],
    addTopics: [],
    credits: { rename: {} },
  };
  override.version ??= 1;
  override.tracks ??= [];
  override.topics ??= [];
  override.addTracks ??= [];
  override.addTopics ??= [];
  const baseBefore = JSON.stringify(episode);
  const overrideBefore = JSON.stringify(override);
  console.log(`\n${entry.date} ${entry.slug} (${id.slice(0, 8)})`);

  const spans = readJson(path.join(root, 'data/artifacts', id, 'speech-spans.json'), null);
  const peaksInfo = peaksIndex.episodes?.[id];
  const peaksPath = path.join(root, 'data/peaks', `${id}.bin`);
  let peaksBuffer = peaksInfo && existsSync(peaksPath) ? readFileSync(peaksPath) : null;
  let peaksPerSec = peaksInfo?.perSec ?? 20;
  let peaksDuration = peaksInfo?.durationSec ?? null;
  if (!peaksBuffer && entry.audioUrl) {
    try {
      console.log('  waveform: brak — liczę z audio…');
      const raw = await peaksFromAudio(entry.audioUrl, { perSec: 20 });
      const mediaDuration = await mediaDurationOf(entry.audioUrl);
      const generated = resample(raw, mediaDuration > 0 ? mediaDuration / (raw.length / 20) : 1);
      peaksBuffer = generated;
      peaksPerSec = 20;
      peaksDuration = Math.round((mediaDuration > 0 ? mediaDuration : generated.length / 20) * 100) / 100;
      if (write) {
        mkdirSync(path.join(root, 'data/peaks'), { recursive: true });
        writeFileSync(peaksPath, generated);
        const nextIndex = readJson(path.join(root, 'data/peaks/index.json'), { version: 1, perSec: 20, episodes: {} });
        nextIndex.version = 1;
        nextIndex.perSec = 20;
        nextIndex.episodes = { ...(nextIndex.episodes ?? {}), [id]: { audioUrl: entry.audioUrl, perSec: 20, durationSec: peaksDuration, slots: generated.length } };
        writeJson(path.join(root, 'data/peaks/index.json'), nextIndex);
      }
      console.log(`  waveform: policzony (${generated.length} słupków)`);
    } catch (error) {
      console.log(`  waveform: błąd liczenia — ${error.message}`);
    }
  }
  const playerScale = scaleOf({
    episode: { ...episode, durationSec: Number(episode.durationSec) || peaksDuration },
    peaksInfo: peaksBuffer && peaksDuration ? { durationSec: peaksDuration } : peaksInfo,
    spans,
  });
  let weak = [];
  let weakSearched = false;
  if (!spans || !peaksBuffer) {
    console.log('  słabe znaczniki: pominięte — brak bloków mowy albo waveformu');
  } else {
    weak = findWeakMarkers({
      peaks: peaksBuffer,
      speech: (spans.spans ?? []).map((span) => ({ start: span.start * playerScale, end: span.end * playerScale })),
      starts: effectiveStarts(episode, override),
      perSec: peaksPerSec,
    });
    weakSearched = true;
    console.log(`  słabe znaczniki: ${weak.length}`);
  }

  const duration = Number(episode.durationSec) || Number(peaksDuration) || null;
  const knownStarts = effectiveStarts(episode, override).sort((a, b) => a - b);
  const weakStarts = weak.map((marker) => marker.start);
  const allStarts = [...knownStarts, ...weakStarts];
  for (const marker of weak) {
    const next = allStarts.filter((value) => value > marker.start + 0.001).sort((a, b) => a - b)[0];
    const requested = next ? next - marker.start : 180;
    const durationSec = Math.max(0, Math.min(requested, duration ? duration - marker.start : requested));
    override.addTracks.push({
      artist: TODO_ARTIST,
      title: TODO_TITLE,
      album: '',
      start: marker.start,
      durationSec: round(durationSec),
      unrecognized: true,
    });
    console.log(`  + utwór #TODO ${marker.start.toFixed(2)}`);
  }
  override.addTracks.sort((left, right) => Number(left.start) - Number(right.start));

  let playlist = readJson(path.join(root, 'data/artifacts', id, 'playlist.json'), null);
  let playlistFetched = false;
  let playlistError = null;
  if (!playlist?.songs) {
    try {
      playlist = await fetchPlaylist(entry.date);
      playlist.episodeId = id;
      playlistFetched = true;
    } catch (error) {
      playlistError = error.message;
      playlist = null;
      console.log(`  API Radia: błąd — ${error.message}`);
    }
  }
  const songs = playlist?.songs ?? [];
  const effectiveBase = new Map((applyOverrides(episode, override).tracks ?? []).map((track) => [track._index, track]));
  const candidates = [
    ...episode.tracks
      .map((track, index) => ({ track, source: 'episode', effective: effectiveBase.get(index) }))
      .filter((item) => item.effective && isTodo(item.effective) && !isTrackOk(item.effective, marks)),
    ...override.addTracks
      .map((track) => ({ track, source: 'override', effective: track }))
      .filter((item) => isTodo(item.effective) && !isTrackOk(item.effective, marks)),
  ];
  console.log(`  utwory #TODO do sprawdzenia: ${candidates.length}`);

  const lookupErrors = new Set();
  const remaining = [];
  for (const item of candidates) {
    const start = Number(item.track.start);
    const radio = matchRadio(songs, start, playerScale);
    if (radio) {
      const song = radio.song;
      if (song.artist?.trim()) item.track.artist = song.artist.trim();
      if (song.title?.trim()) item.track.title = song.title.trim();
      if (song.album?.trim()) item.track.album = song.album.trim();
      delete item.track.unrecognized;
      delete item.track.contextMiss;
      console.log(`  API Radia: ${start.toFixed(2)} → ${item.track.artist} — ${item.track.title} (start ±${Math.round(radio.diff)} s)`);
      continue;
    }
    remaining.push(item);
  }

  const stillTodo = [];
  for (const item of remaining) {
    if (playlistError) lookupErrors.add(item.track);
    stillTodo.push(item);
  }
  if (stillTodo.length > 0 && !entry.audioUrl) {
    for (const item of stillTodo) lookupErrors.add(item.track);
    console.log(`  Shazam: pominięty — brak audioUrl (${stillTodo.length} utworów)`);
  } else if (stillTodo.length > 0) {
    let audio = null;
    try {
      audio = await ensureAudio(id, entry.audioUrl);
    } catch (error) {
      for (const item of stillTodo) lookupErrors.add(item.track);
      console.log(`  Shazam: błąd przygotowania — ${error.message}`);
    }
    if (audio) {
      const startsNow = effectiveStarts(episode, override).sort((a, b) => a - b);
      for (const item of stillTodo) {
        const track = item.track;
        const start = Number(track.start);
        const end = trackEnd(track, startsNow, duration);
        try {
          const result = await recognizeMarkerWithShazam({ audioFile: audio, start, end, scale: playerScale });
          if (result.found && result.title?.trim()) {
            if (result.artist?.trim()) track.artist = result.artist.trim();
            track.title = result.title.trim();
            if (result.album?.trim()) track.album = result.album.trim();
            delete track.unrecognized;
            delete track.contextMiss;
            console.log(`  Shazam: ${start.toFixed(2)} → ${track.artist ?? '?'} — ${track.title}`);
          } else {
            console.log(`  Shazam: ${start.toFixed(2)} bez trafienia`);
          }
        } catch (error) {
          lookupErrors.add(track);
          console.log(`  Shazam: ${start.toFixed(2)} błąd — ${error.message}`);
        }
      }
    }
  }

  const removeEpisode = new Set();
  const removeOverride = new Set();
  for (const item of candidates) {
    if (!isTodo(item.track) || lookupErrors.has(item.track) || isTrackOk(item.track, marks)) continue;
    const label = `${item.track.artist ?? ''} — ${item.track.title ?? ''}`.trim();
    console.log(`  usuń nierozpoznany ${Number(item.track.start).toFixed(2)}  ${label}`);
    if (item.source === 'episode') removeEpisode.add(item.track);
    else removeOverride.add(item.track);
  }
  episode.tracks = episode.tracks.filter((track) => !removeEpisode.has(track));
  override.addTracks = override.addTracks.filter((track) => !removeOverride.has(track));

  if (songs.length > 0 && !playlistError) {
    const effectiveTracks = [
      ...(applyOverrides(episode, override).tracks ?? []).map((track) => ({ track, source: 'episode' })),
      ...override.addTracks.map((track) => ({ track, source: 'override' })),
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
        const diff = Math.abs(Number(item.track.start) - song.offsetSec * playerScale);
        if (!best || diff < best.diff) best = { item, diff };
      }
      if (best) unmatchedTracks.delete(best.item);
      else unmatchedSongs.push(song);
    }
    const timePairs = [];
    for (const song of unmatchedSongs) {
      for (const item of unmatchedTracks) {
        const diff = Math.abs(Number(item.track.start) - song.offsetSec * playerScale);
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
      const startsNow = effectiveStarts(episode, override).sort((a, b) => a - b);
      const newStarts = [...startsNow, ...missingSongs.map((song) => round(song.offsetSec * playerScale))];
      for (const song of missingSongs) {
        const start = round(Number(song.offsetSec) * playerScale);
        const next = newStarts.filter((value) => value > start + 0.001).sort((a, b) => a - b)[0];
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
  } else if (playlistError) {
    console.log('  playlista: pominięta — API niedostępne');
  }

  const albumCache = new Map();
  let albumsAdded = 0;
  for (const track of [...episode.tracks, ...override.addTracks]) {
    if (String(track.album ?? '').trim() || isTodo(track) || isTrackOk(track, marks)) continue;
    const key = `${clean(track.artist)}|${clean(track.title)}`;
    let found = albumCache.get(key);
    if (found === undefined) {
      found = await lookupAlbum({
        artist: track.artist,
        title: track.title,
        onError: (provider, error) => console.log(`  album: błąd ${provider} — ${error.message}`),
      });
      albumCache.set(key, found);
    }
    if (!found) continue;
    track.album = found.album;
    albumsAdded += 1;
    console.log(`  album: ${track.artist} — ${track.title} → ${found.album} [${found.source}]`);
  }
  if (albumsAdded > 0) console.log(`  albumy uzupełnione: ${albumsAdded}`);

  const entries = [
    ...episode.tracks.map((track) => ({ track, source: 'episode' })),
    ...override.addTracks.map((track) => ({ track, source: 'override' })),
  ].sort((left, right) => Number(left.track.start) - Number(right.track.start));
  const effectiveTopics = [
    ...(applyOverrides(episode, override).topics ?? []).map((topic) => Number(topic.start)),
    ...(override.addTopics ?? []).map((topic) => Number(topic.start)),
  ].filter(Number.isFinite);
  const kept = [];
  const dedupeEpisode = new Set();
  const dedupeOverride = new Set();
  for (const item of entries) {
    const previous = kept.at(-1)?.track;
    const separatedByTopic =
      previous &&
      effectiveTopics.some((start) => start > Number(previous.start) + 0.001 && start < Number(item.track.start) - 0.001);
    if (previous && !separatedByTopic && sameNamedTrack(previous, item.track)) {
      if (isTrackOk(item.track, marks)) {
        kept.push(item);
        continue;
      }
      if (item.track.end !== undefined) previous.end = item.track.end;
      previous.durationSec = (previous.durationSec ?? 0) + (item.track.durationSec ?? 0);
      console.log(`  dedup: ${Number(item.track.start).toFixed(2)} ${item.track.artist} — ${item.track.title}`);
      if (item.source === 'episode') dedupeEpisode.add(item.track);
      else dedupeOverride.add(item.track);
      continue;
    }
    kept.push(item);
  }
  episode.tracks = episode.tracks.filter((track) => !dedupeEpisode.has(track));
  override.addTracks = override.addTracks.filter((track) => !dedupeOverride.has(track));

  const episodeChanged = JSON.stringify(episode) !== baseBefore;
  const overrideChanged = JSON.stringify(override) !== overrideBefore;
  if (write) {
    if (episodeChanged) writeJson(episodePath, episode);
    if (overrideChanged) writeJson(overridePath, override);
    if (weakSearched) writeJson(path.join(root, 'data/artifacts', id, 'weak-markers.json'), { version: 1, markers: [] });
    if (playlistFetched && playlist) writeJson(path.join(root, 'data/artifacts', id, 'playlist.json'), playlist);
    console.log(`  zapisano: ${[episodeChanged && 'episode', overrideChanged && 'override', weakSearched && 'weak-markers', playlistFetched && 'playlist'].filter(Boolean).join(', ') || 'nic'}`);
  } else if (episodeChanged || overrideChanged || weakSearched || playlistFetched) {
    console.log('  bez --write nic nie zapisano');
  }
  if (json) console.log(JSON.stringify({ episodeId: id, episodeChanged, overrideChanged, weak: weak.length, candidates: candidates.length }));
}
if (failures > 0) process.exit(1);
