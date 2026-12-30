#!/usr/bin/env node
/**
 * Rozpoznaje utwory Shazamem w blokach muzyki. Blok to dopełnienie okien mowy
 * z transkryptu, więc drugi model VAD nie jest potrzebny — mowa jest już
 * oznaczona przez whispera. Z każdego bloku bierzemy do trzech 12-sekundowych
 * próbek wyciętych z mp3 po HTTP (range requests), a pierwszy trafiony utwór
 * zostaje wpisany do `data/episodes/<id>.json`.
 *
 *   node scripts/identify-tracks.mjs [--episodes <id|slug,...>] [--limit N] [--force] [--write] [--spans speech-spans.json]
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { Shazam } from 'node-shazam';

import { frozenEpisodes } from './frozen.mjs';
import { timelineFor, toPlayer } from './lib/timeline.mjs';
import { findTrackGaps } from './lib/track-gaps.mjs';

const run = promisify(execFile);

const MIN_MUSIC_SEC = 45;
// Siatka zamiast trzech punktów: blok 7-minutowy mieści dwie–trzy piosenki,
// a trzy sondy trafiały w jedną i gubiły resztę.
const gridProbes = (block, step) => {
  const length = block.end - block.start;
  if (length <= PROBE.probeSec) return [{ start: block.start, end: block.end }];
  const leadIn = Math.min(PROBE.leadInSec, length * 0.1);
  const tail = Math.min(PROBE.tailSec, length * 0.1);
  const first = block.start + leadIn;
  const last = block.end - tail - PROBE.probeSec;
  const probes = [];
  for (let start = first; start <= last; start += step) {
    probes.push({ start: round(start), end: round(start + PROBE.probeSec) });
  }
  if (probes.length === 0) probes.push({ start: round(first), end: round(first + PROBE.probeSec) });
  return probes;
};

const PROBE = { probeSec: 12, leadInSec: 12, tailSec: 10, maxProbes: 3 };
const POSITIONS = [0.15, 0.5, 0.85];
const SHAZAM_DELAY_MS = 1200;
const RETRY = { attempts: 4, baseDelayMs: 5000 };
// `node-shazam` woła `fetch` bez timeoutu, więc zawieszona odpowiedź trzyma job do limitu.
const RECOGNIZE_TIMEOUT_MS = 30_000;
// ffmpeg tnie próbkę z lokalnego pliku; 30 s to i tak zapas na 12-sekundowy wycinek.
const CLIP_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 900_000;
// Shazam przy blokadzie odrzuca każde zapytanie; po pięciu pod rząd nie ma czego szukać.
const MAX_CONSECUTIVE_ERRORS = 5;
const CONFIDENCE = 'średnia';

const args = new Map();
for (let index = 2; index < process.argv.length; index += 1) {
  const token = process.argv[index];
  if (!token.startsWith('--')) continue;
  const next = process.argv[index + 1];
  if (next && !next.startsWith('--')) {
    args.set(token.slice(2), next);
    index += 1;
  } else args.set(token.slice(2), 'true');
}

const write = args.has('write');
const force = args.has('force');
// `--grid 60` sonduje muzykę co minutę i składa utwory z trafień (offset Shazama daje
// początek piosenki). Bez tej flagi zostaje stare zachowanie: jedna piosenka na blok.
const grid = Number.parseFloat(args.get('grid') ?? '0') || 0;
// Bloki mowy leżą w artefaktach per odcinek, więc `--spans-dir data/artifacts`
// wystarcza, żeby każdy odcinek wziął swój plik.
const spansDir = args.get('spans-dir') ?? null;
const limit = Number.parseInt(args.get('limit') ?? '0', 10) || 0;
const wanted = String(args.get('episodes') ?? '')
  .split(/[\s,]+/)
  .map((value) => value.trim())
  .filter(Boolean);

const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));
const round = (value) => Math.round(value * 100) / 100;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const catalog = await readJson('data/catalog.json');
const peaksIndex = await readJson('data/peaks/index.json').catch(() => null);
const byKey = new Map();
for (const episode of catalog.episodes) {
  byKey.set(episode.id, episode);
  for (const slug of episode.slugs ?? [episode.slug]) byKey.set(slug, episode);
}

const episodeFiles = (await readdir('data/episodes')).filter((name) => name.endsWith('.json'));

const selected = [];
if (wanted.length > 0) {
  for (const key of wanted) {
    const episode = byKey.get(key);
    if (!episode) {
      console.error(`Nieznany odcinek: ${key}`);
      process.exit(1);
    }
    selected.push(episode);
  }
} else {
  for (const name of episodeFiles) {
    const episode = byKey.get(name.replace(/\.json$/, ''));
    if (episode) selected.push(episode);
  }
}

const musicBlocks = (windows, duration) => {
  const blocks = [];
  let cursor = 0;
  for (const window of [...windows].sort((left, right) => left.start - right.start)) {
    if (window.start - cursor >= MIN_MUSIC_SEC) blocks.push({ start: round(cursor), end: round(window.start) });
    cursor = Math.max(cursor, window.end);
  }
  if (duration - cursor >= MIN_MUSIC_SEC) blocks.push({ start: round(cursor), end: round(duration) });
  return blocks;
};

const planProbes = (block) => {
  const length = block.end - block.start;
  if (length <= PROBE.probeSec) return [{ start: block.start, end: block.end }];

  const leadIn = Math.min(PROBE.leadInSec, length * 0.2);
  const tail = Math.min(PROBE.tailSec, length * 0.2);
  const usableStart = block.start + leadIn;
  const room = block.end - tail - usableStart - PROBE.probeSec;

  if (room <= 0) {
    const start = block.start + (length - PROBE.probeSec) / 2;
    return [{ start: round(start), end: round(start + PROBE.probeSec) }];
  }

  return POSITIONS.slice(0, PROBE.maxProbes).map((position) => {
    const start = usableStart + room * position;
    return { start: round(start), end: round(start + PROBE.probeSec) };
  });
};

const extractClip = async (url, start, seconds, file) => {
  await run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-ss', String(start), '-t', String(seconds),
    '-i', url,
    '-ar', '44100', '-ac', '1', '-c:a', 'pcm_s16le', file,
  ], { timeout: CLIP_TIMEOUT_MS });
};

// Cięcie prosto z URL-a pobiera plik od początku za każdym razem, więc odcinek
// z sondą w 90. minucie ciągnie ~90 MB na jedną próbkę. Pobieramy raz, tniemy lokalnie.
const downloadAudio = async (url, file) => {
  await run('curl', ['-sSL', '--fail', '--max-time', '900', '-o', file, url], { timeout: DOWNLOAD_TIMEOUT_MS });
};

const shazam = new Shazam();

// Shazam odpowiada stroną HTML zamiast JSON-em, gdy uzna, że zapytań jest za dużo;
// blokada mija po kilkunastu sekundach, więc ponawiamy z dłuższym oddechem.
// Brak dopasowania nie jest awarią i nie jest ponawiany.
const recognize = async (file) => {
  let lastError = null;
  for (let attempt = 1; attempt <= RETRY.attempts; attempt += 1) {
    try {
      return await Promise.race([
        shazam.recognise(file, 'en-US'),
        sleep(RECOGNIZE_TIMEOUT_MS).then(() => {
          throw new Error(`Shazam nie odpowiedział w ${RECOGNIZE_TIMEOUT_MS / 1000} s`);
        }),
      ]);
    } catch (error) {
      lastError = error;
      if (attempt < RETRY.attempts) await sleep(RETRY.baseDelayMs * 2 ** (attempt - 1));
    }
  }
  throw lastError;
};

const metadata = (sections, field) => {
  for (const section of sections ?? []) {
    for (const entry of section.metadata ?? []) {
      if (entry.title === field && entry.text) return entry.text;
    }
  }
  return null;
};

const frozen = frozenEpisodes();
const work = await mkdtemp(join(tmpdir(), 'cns-shazam-'));
let processed = 0;

try {
  for (const entry of selected) {
    if (limit > 0 && processed >= limit) break;

    const episodePath = `data/episodes/${entry.id}.json`;
    let episode;
    try {
      episode = await readJson(episodePath);
    } catch {
      console.log(`— ${entry.slug}: brak opracowania`);
      continue;
    }
    if ((episode.tracks ?? []).length > 0 && !force) {
      console.log(`— ${entry.slug}: ${episode.tracks.length} utworów już jest`);
      continue;
    }
    if (frozen.has(entry.id) && !force) {
      console.log(`— ${entry.slug}: odcinek przejrzany ręcznie — pominięty`);
      continue;
    }

    // Bloki mowy można wziąć z transkryptu albo z VAD-u (`speech-spans.json`), który
    // liczy się w 20 s i nie wymaga whispera. Dopełnienie jednego i drugiego to muzyka.
    const spansPath = args.get('spans') ?? (spansDir ? join(spansDir, entry.id, 'speech-spans.json') : null);
    const spans = spansPath ? await readJson(spansPath).catch(() => null) : null;
    const transcript = spans ? null : await readJson(`data/transcripts/${entry.id}.json`).catch(() => null);
    if (!spans && !transcript) {
      console.log(`— ${entry.slug}: brak transkryptu i bloków mowy`);
      continue;
    }

    const windows = spans ? spans.spans ?? [] : transcript.windows ?? [];
    // Bloki i sondy liczymy w czasie dekodowanego audio (tak tnie ffmpeg), a dopiero
    // wynik przeliczamy na skalę odtwarzacza.
    const timeline = await timelineFor(entry.audioUrl, entry.id);
    const duration = timeline.realDuration || entry.durationSec || windows.at(-1)?.end || 0;
    if (duration <= 0) {
      console.log(`— ${entry.slug}: nieznana długość nagrania`);
      continue;
    }

    const blocks = musicBlocks(windows, duration);
    const tracks = [];
    let probes = 0;

    // Playlista Polskiego Radia jest źródłem etykiet: Shazam podaje trafienia,
    // a dopasowanie po przybliżonym czasie (API ma dokładność do minuty) poprawia
    // wykonawcę i tytuł, także gdy Shazam pomylił utwór.
    const playlist = await readJson(`data/artifacts/${entry.id}/playlist.json`).catch(() => null);
    const playlistSongs = (playlist?.songs ?? [])
      .filter((song) => Number.isFinite(song.offsetSec))
      .map((song) => ({ ...song, playerStart: song.offsetSec * timeline.scale }));
    const usedPlaylist = new Set();
    const playlistMatch = (startPlayer) => {
      let best = null;
      for (const [index, song] of playlistSongs.entries()) {
        if (usedPlaylist.has(index)) continue;
        const diff = Math.abs(song.playerStart - startPlayer);
        if (diff > 90) continue;
        if (!best || diff < best.diff) best = { index, song, diff };
      }
      if (!best) return null;
      usedPlaylist.add(best.index);
      return best.song;
    };

    // Poza siatką sondujemy też końce przerw w dźwięku: to typowe granice piosenek
    // puszczonych jedna po drugiej, których siatka co 60 s może w ogóle nie trafić.
    const gapProbes = [];
    const peaksMeta = peaksIndex?.episodes?.[entry.id];
    if (peaksMeta?.audioUrl === entry.audioUrl && peaksMeta.perSec > 0) {
      try {
        const peaks = await readFile(`data/peaks/${entry.id}.bin`);
        const speechInPeaksScale = windows.map((window) => ({
          start: window.start * timeline.scale,
          end: window.end * timeline.scale,
        }));
        const gaps = findTrackGaps(peaks, { speech: speechInPeaksScale, starts: [], perSec: peaksMeta.perSec });
        const used = new Set();
        for (const [, to] of gaps) {
          const realTime = to / timeline.scale;
          const block = blocks.find((item) => realTime >= item.start && realTime <= item.end);
          if (!block) continue;
          const start = round(Math.min(Math.max(realTime + 2, block.start), block.end - 3));
          const end = round(Math.min(start + PROBE.probeSec, block.end));
          if (end - start < 3 || used.has(Math.round(start))) continue;
          used.add(Math.round(start));
          gapProbes.push({ start, end, blockEnd: block.end });
        }
      } catch {
        // brak pliku peaks — zostaje sama siatka
      }
    }

    const audioFile = join(work, `${entry.id}.mp3`);
    try {
      await downloadAudio(entry.audioUrl, audioFile);
    } catch (error) {
      console.log(`— ${entry.slug}: nie pobrałem nagrania (${error.message})`);
      continue;
    }

    if (grid > 0) {
      // Zbieramy trafienia z każdej sondy i dopiero z nich składamy utwory: offset
      // mówi, gdzie w piosence jesteśmy, więc start = czas sondy − offset.
      const hits = [];
      const allProbes = blocks.flatMap((block) =>
        gridProbes(block, grid).map((probe) => ({ ...probe, blockEnd: block.end }))
      );
      allProbes.push(...gapProbes);
      let failures = 0;
      grid: for (const probe of allProbes) {
        const clip = join(work, `${entry.id}-${Math.round(probe.start)}.wav`);
        try {
          await extractClip(audioFile, probe.start, probe.end - probe.start, clip);
          const response = await recognize(clip);
          probes += 1;
          failures = 0;
          const found = response?.track;
          if (found?.title) {
            hits.push({
              artist: found.subtitle?.trim() || null,
              title: found.title.trim(),
              album: metadata(found.sections, 'Album'),
              probeStart: probe.start,
              blockEnd: probe.blockEnd,
              offset: response?.matches?.[0]?.offset ?? null,
            });
          }
        } catch (error) {
          probes += 1;
          failures += 1;
          console.error(`   ${entry.slug}@${Math.round(probe.start)}: ${error.message}`);
          if (failures >= MAX_CONSECUTIVE_ERRORS) {
            console.log(`— ${entry.slug}: ${failures} próbek pod rząd bez odpowiedzi, zostawiam resztę`);
            break grid;
          }
        } finally {
          await rm(clip, { force: true });
        }
        await sleep(SHAZAM_DELAY_MS);
      }

      const grouped = new Map();
      for (const hit of hits) {
        const key = `${hit.artist ?? ''}\u0000${hit.title}`;
        const starts = grouped.get(key)?.starts ?? [];
        const start = Math.max(0, hit.probeStart - (hit.offset ?? 0));
        starts.push(start);
        grouped.set(key, { ...hit, starts, blockEnd: Math.max(hit.blockEnd, grouped.get(key)?.blockEnd ?? 0) });
      }

      const songs = [...grouped.values()]
        .map((item) => ({ ...item, start: round(Math.min(...item.starts)) }))
        .sort((left, right) => left.start - right.start);

      for (const [index, song] of songs.entries()) {
        const next = songs[index + 1];
        const end = next ? round(Math.min(next.start, song.blockEnd)) : round(song.blockEnd);
        if (end - song.start < MIN_MUSIC_SEC / 3) continue;
        const startPlayer = toPlayer(song.start, timeline.scale);
        const endPlayer = toPlayer(end, timeline.scale);
        const fromPlaylist = playlistMatch(startPlayer);
        tracks.push({
          start: startPlayer,
          end: endPlayer,
          durationSec: round(endPlayer - startPlayer),
          artist: song.artist?.trim() || fromPlaylist?.artist || null,
          title: song.title?.trim() || fromPlaylist?.title || null,
          album: song.album?.trim() || fromPlaylist?.album || null,
          confidence: CONFIDENCE,
          sources: fromPlaylist ? ['shazam', 'playlista'] : ['shazam'],
          nameSource: 'shazam',
          links: [],
        });
      }
    } else {
      let failures = 0;
      blocks: for (const block of blocks) {
        let found = null;
        for (const probe of planProbes(block)) {
          const clip = join(work, `${entry.id}-${Math.round(probe.start)}.wav`);
          try {
            await extractClip(audioFile, probe.start, probe.end - probe.start, clip);
            const response = await recognize(clip);
            probes += 1;
            failures = 0;
            const track = response?.track;
            if (track?.title) {
              found = track;
              break;
            }
          } catch (error) {
            probes += 1;
            failures += 1;
            console.error(`   ${entry.slug}@${Math.round(probe.start)}: ${error.message}`);
            if (failures >= MAX_CONSECUTIVE_ERRORS) {
              console.log(`— ${entry.slug}: ${failures} próbek pod rząd bez odpowiedzi, zostawiam resztę`);
              break blocks;
            }
          } finally {
            await rm(clip, { force: true });
          }
          await sleep(SHAZAM_DELAY_MS);
        }

        if (!found) {
          if (block.end - block.start > 0) console.log(`   bez trafienia: ${block.start}–${block.end}`);
          continue;
        }

        const startPlayer = toPlayer(block.start, timeline.scale);
        const endPlayer = toPlayer(block.end, timeline.scale);
        const fromPlaylist = playlistMatch(startPlayer);
        tracks.push({
          start: startPlayer,
          end: endPlayer,
          durationSec: round(endPlayer - startPlayer),
          artist: found.subtitle?.trim() || fromPlaylist?.artist || null,
          title: found.title.trim() || fromPlaylist?.title || null,
          album: metadata(found.sections, 'Album').trim() || fromPlaylist?.album || null,
          confidence: CONFIDENCE,
          sources: fromPlaylist ? ['shazam', 'playlista'] : ['shazam'],
          nameSource: 'shazam',
          links: [],
        });
      }
    }

    console.log(`${write ? '+' : '·'} ${entry.slug}: ${tracks.length}/${blocks.length} bloków, ${probes} próbek`);
    for (const track of tracks) console.log(`   ${track.start}–${track.end}  ${track.artist ?? '?'} — ${track.title}`);

    if (write && tracks.length > 0) {
      episode.tracks = tracks.sort((left, right) => left.start - right.start);
      await writeFile(episodePath, `${JSON.stringify(episode, null, 2)}\n`);
    }
    processed += 1;
  }
} finally {
  await rm(work, { recursive: true, force: true });
}

if (!write) console.log('\nBez --write nic nie zapisano.');
