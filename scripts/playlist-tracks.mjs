#!/usr/bin/env node
/**
 * Utwory zgłoszone przez Polskie Radio (Trójka) dla odcinka „Ciężko na sercu”.
 * Czyta playlistę z API Polskiego Radia; z `--write` zapisuje artefakt
 * `data/artifacts/<id>/playlist.json`.
 *
 *   node scripts/playlist-tracks.mjs <id|slug>... [--json] [--write] [--force]
 *   node scripts/playlist-tracks.mjs --missing --write [--delay 1000]
 *
 * Uwaga: `Start` z API ma dokładność do minuty (zawsze :00), a `Duration`
 * to 0 albo 30 (nie długość utworu w audycji).
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  if (index === -1) return fallback;
  const value = Number(args[index + 1]);
  args.splice(index, 2);
  return Number.isFinite(value) ? value : fallback;
};
const write = flag('--write');
const force = flag('--force');
const missing = flag('--missing');
const jsonOut = flag('--json');
const delayMs = option('--delay', 1000);
const keys = args.filter((arg) => !arg.startsWith('--')).flatMap((arg) => arg.split(',').map((value) => value.trim()).filter(Boolean));

if (!missing && keys.length === 0) {
  console.error('Użycie: node scripts/playlist-tracks.mjs <id|slug>... [--json] [--write] [--force]');
  console.error('       node scripts/playlist-tracks.mjs --missing --write [--delay 1000]');
  process.exit(1);
}

const root = process.cwd();
const catalog = JSON.parse(await readFile(join(root, 'data/catalog.json'), 'utf8'));
const artifactPath = (id) => join(root, 'data/artifacts', id, 'playlist.json');
const exists = async (path) => {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
};

let targets;
if (missing) {
  targets = [];
  for (const entry of catalog.episodes) {
    if (!force && (await exists(artifactPath(entry.id)))) continue;
    targets.push(entry);
  }
} else {
  targets = [];
  for (const key of keys) {
    const entry = catalog.episodes.find((item) => item.id === key || (item.slugs ?? [item.slug]).includes(key));
    if (!entry) {
      console.error(`Nieznany odcinek: ${key}`);
      process.exit(1);
    }
    targets.push(entry);
  }
}

const stamp = (seconds) => {
  if (!Number.isFinite(seconds)) return '?:??';
  const sign = seconds < 0 ? '-' : '';
  const value = Math.abs(Math.round(seconds));
  return `${sign}${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}`;
};
const fetchDay = async (date) => {
  const api = `https://apipr.polskieradio.pl/api/playlist?date=${date}&antenneId=3`;
  const response = await fetch(api);
  if (!response.ok) throw new Error(`API playlisty: HTTP ${response.status} dla ${api}`);
  return { api, shows: await response.json() };
};

const dayCache = new Map();
const buildPlaylist = async (entry) => {
  if (!dayCache.has(entry.date)) dayCache.set(entry.date, await fetchDay(entry.date));
  const { api, shows } = dayCache.get(entry.date);
  const show = shows.find((item) => /ciężko na serc/i.test(item.Title ?? ''));
  if (!show) throw new Error(`Brak audycji „Ciężko na Sercu” w playliście z ${entry.date}`);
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
  return { version: 1, episodeId: entry.id, date: entry.date, showStart: show.Start, source: api, songs };
};

let failures = 0;
for (const [index, entry] of targets.entries()) {
  try {
    const playlist = await buildPlaylist(entry);
    if (write) {
      const path = artifactPath(entry.id);
      if (force || !(await exists(path))) {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, `${JSON.stringify(playlist, null, 2)}\n`);
      }
      console.log(`${entry.date} ${entry.id.slice(0, 8)}: ${playlist.songs.length} utworów → ${path}`);
    } else if (jsonOut) {
      console.log(JSON.stringify(playlist, null, 2));
    } else {
      console.log(`${entry.date} — Ciężko na Sercu (${playlist.showStart})`);
      for (const song of playlist.songs) {
        console.log(
          `${String(song.index).padStart(2)}  ${stamp(song.offsetSec).padStart(6)}  ` +
            `${song.artist ?? '?'} — ${song.title ?? '?'}` +
            `  [API start ${song.start ?? '?'}, duration ${song.duration ?? '?'}]`
        );
      }
    }
  } catch (error) {
    failures += 1;
    console.error(`${entry.date} ${entry.id.slice(0, 8)}: ${error.message}`);
  }
  if (missing && index < targets.length - 1 && delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
}
if (failures > 0) process.exit(1);
