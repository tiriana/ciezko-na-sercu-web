#!/usr/bin/env node
/**
 * Raport: cisze w środku bloków muzyki bez znacznika w pobliżu — typowe przejście
 * między dwoma utworami puszczonymi jeden po drugim. Niczego nie zapisuje.
 *
 *   node scripts/detect-track-gaps.mjs <id|slug> [...] [--level 35] [--min 0.8] [--margin 2]
 *     [--probe] [--probe-min 3] [--write]
 *
 * `--write` zapisuje kandydatów jako słabe znaczniki do `data/artifacts/<id>/weak-markers.json`
 * (edytor pokazuje je obok zwykłych, strona ich nie widzi).
 * `--probe` dopytuje Shazama o dwie próbki przed i dwie po każdej ciszy dłuższej niż
 * `--probe-min` s (pobiera mp3 raz) i wypisuje, co rozpoznał — nadal bez zapisu.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { Shazam } from 'node-shazam';

import { findTrackGaps, toWeakMarkers } from './lib/track-gaps.mjs';
import { timelineFor } from './lib/timeline.mjs';

const run = promisify(execFile);

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? fallback : Number(args.splice(index, 2)[1]);
};
const level = option('level', 35);
const minSec = option('min', 0.8);
const margin = option('margin', 2);
const probeMin = option('probe-min', 3);
const flag = (name) => {
  const index = args.indexOf(`--${name}`);
  if (index !== -1) args.splice(index, 1);
  return index !== -1;
};
const probe = flag('probe');
const write = flag('write');

const readJson = (path, fallback = null) => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback);
const catalog = readJson('data/catalog.json', { episodes: [] });
const stamp = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

const PROBE_SEC = 12;
const shazam = new Shazam();
const timeout = (ms) => new Promise((_, reject) => setTimeout(() => reject(new Error('Shazam nie odpowiedział')), ms));

const probeAt = async (audio, work, realStart) => {
  const clip = join(work, `probe-${Math.round(realStart)}.wav`);
  try {
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(realStart), '-t', String(PROBE_SEC),
      '-i', audio, '-ar', '44100', '-ac', '1', '-c:a', 'pcm_s16le', clip], { timeout: 30_000 });
    const response = await Promise.race([shazam.recognise(clip, 'en-US'), timeout(30_000)]);
    const found = response?.track;
    if (!found?.title) return null;
    const offset = response?.matches?.[0]?.offset ?? 0;
    return { label: `${found.subtitle ?? '?'} — ${found.title}`, songStart: realStart - offset };
  } catch (error) {
    return { label: `błąd: ${error.message}`, songStart: null };
  } finally {
    await rm(clip, { force: true });
  }
};

const probeGap = async (audio, work, scale, [from, to]) => {
  const plan = [
    ['przed', from - 1 - PROBE_SEC],
    ['przed', from - 18 - PROBE_SEC],
    ['po', to + 1],
    ['po', to + 18],
  ];
  for (const [side, playerStart] of plan) {
    if (playerStart < 0) continue;
    const hit = await probeAt(audio, work, playerStart / scale);
    const start = hit?.songStart == null ? '' : ` (start utworu ≈ ${stamp(hit.songStart * scale)})`;
    console.log(`      ${side} ${stamp(playerStart)}: ${hit ? hit.label : 'brak trafienia'}${start}`);
    await new Promise((resolve) => setTimeout(resolve, 1200));
  }
};

for (const key of args) {
  const entry = catalog.episodes.find((item) => item.id === key || (item.slugs ?? [item.slug]).includes(key));
  if (!entry) {
    console.error(`Nieznany odcinek: ${key}`);
    continue;
  }
  const hash = createHash('sha1').update(entry.audioUrl).digest('hex').slice(0, 8);
  const peaksPath = `.cache/peaks/${entry.id}-${hash}-v2.bin`;
  const spansFile = readJson(`data/artifacts/${entry.id}/speech-spans.json`);
  if (!existsSync(peaksPath) || !spansFile) {
    console.log(`— ${entry.slug}: brak waveformu (otwórz odcinek w edytorze) albo bloków mowy`);
    continue;
  }

  const peaks = readFileSync(peaksPath);
  const episode = readJson(`data/episodes/${entry.id}.json`, {});
  const override = readJson(`data/overrides/${entry.id}.json`, {});
  const starts = [episode.tracks, episode.topics, override.addTracks, override.addTopics]
    .flatMap((list) => list ?? [])
    .map((item) => Number(item.start));
  const speech = spansFile.spans ?? [];

  const found = findTrackGaps(peaks, { speech, starts, level, minSec, margin });

  console.log(`${entry.slug}: ${found.length} podejrzanych przejść`);
  if (write) {
    const markers = toWeakMarkers(found);
    await mkdir(`data/artifacts/${entry.id}`, { recursive: true });
    await writeFile(`data/artifacts/${entry.id}/weak-markers.json`, `${JSON.stringify({ version: 1, markers }, null, 2)}\n`);
    console.log(`   zapisane: data/artifacts/${entry.id}/weak-markers.json`);
  }
  let work = null;
  let audio = null;
  let scale = 1;
  try {
    if (probe && found.some(([from, to]) => to - from >= probeMin)) {
      scale = (await timelineFor(entry.audioUrl, entry.id)).scale || 1;
      work = await mkdtemp(join(tmpdir(), 'cns-gaps-'));
      audio = join(work, 'audio.mp3');
      await run('curl', ['-sSL', '--fail', '--max-time', '900', '-o', audio, entry.audioUrl], { timeout: 900_000 });
    }
    for (const gap of found) {
      const [from, to] = gap;
      console.log(`   ${stamp(from)} (${from.toFixed(1)}–${to.toFixed(1)} s, cisza ${(to - from).toFixed(1)} s)`);
      if (audio && to - from >= probeMin) await probeGap(audio, work, scale, gap);
    }
  } finally {
    if (work) await rm(work, { recursive: true, force: true });
  }
}
