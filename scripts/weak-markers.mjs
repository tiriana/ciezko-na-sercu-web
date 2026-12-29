#!/usr/bin/env node
/**
 * Szuka słabych znaczników — ciszy w środku muzyki bez znacznika w pobliżu.
 * Używa `data/peaks/<id>.bin` i `data/artifacts/<id>/speech-spans.json`.
 *
 *   node scripts/weak-markers.mjs <id|slug>... [--write] [--json]
 *
 * Domyślnie tylko wypisuje kandydatów; `--write` zapisuje
 * `data/artifacts/<id>/weak-markers.json`.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { applyOverrides } from '../lib/overrides.mjs';
import { scaleOf } from './lib/timeline.mjs';
import { findWeakMarkers } from './lib/weak-markers.mjs';

const readJson = (file, fallback = null) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
};

const args = process.argv.slice(2);
const write = args.includes('--write');
const json = args.includes('--json');
const wanted = args.filter((arg) => !arg.startsWith('--')).flatMap((arg) => arg.split(',').map((value) => value.trim()).filter(Boolean));

if (wanted.length === 0) {
  console.error('Użycie: node scripts/weak-markers.mjs <id|slug>... [--write] [--json]');
  process.exit(1);
}

const root = process.cwd();
const catalog = readJson(path.join(root, 'data/catalog.json'), { episodes: [] });
const byKey = new Map();
for (const entry of catalog.episodes ?? []) {
  byKey.set(entry.id, entry);
  for (const slug of entry.slugs ?? [entry.slug]) byKey.set(slug, entry);
}
const targets = wanted.map((key) => byKey.get(key));
if (targets.some((entry) => !entry)) {
  console.error(`Nieznany odcinek: ${wanted.filter((key, index) => !targets[index]).join(', ')}`);
  process.exit(1);
}

const loadEpisodeStarts = (id) => {
  const episode = readJson(path.join(root, 'data/episodes', `${id}.json`), null);
  if (!episode) return null;
  const override = readJson(path.join(root, 'data/overrides', `${id}.json`), {});
  const effective = applyOverrides(episode, override);
  const starts = [
    ...(effective?.tracks ?? []).map((track) => Number(track.start)),
    ...(effective?.topics ?? []).map((topic) => Number(topic.start)),
    ...(override.addTracks ?? []).map((track) => Number(track.start)),
    ...(override.addTopics ?? []).map((topic) => Number(topic.start)),
  ];
  return { episode, starts: [...new Set(starts.filter(Number.isFinite))] };
};

const peaksIndex = readJson(path.join(root, 'data/peaks/index.json'), { episodes: {} });
let failures = 0;
for (const entry of targets) {
  const id = entry.id;
  const spans = readJson(path.join(root, 'data/artifacts', id, 'speech-spans.json'), null);
  if (!spans) {
    console.error(`${entry.date} ${entry.id.slice(0, 8)}: brak bloków mowy (speech-spans.json)`);
    failures += 1;
    continue;
  }
  const peaksInfo = peaksIndex.episodes?.[id];
  const peaksPath = path.join(root, 'data/peaks', `${id}.bin`);
  if (!peaksInfo || !existsSync(peaksPath)) {
    console.error(`${entry.date} ${entry.id.slice(0, 8)}: brak waveformu (data/peaks/${id}.bin)`);
    failures += 1;
    continue;
  }
  const loaded = loadEpisodeStarts(id);
  if (!loaded) {
    console.error(`${entry.date} ${entry.id.slice(0, 8)}: brak opracowania odcinka`);
    failures += 1;
    continue;
  }
  const scale = scaleOf({ episode: loaded.episode, peaksInfo, spans });
  const markers = findWeakMarkers({
    peaks: readFileSync(peaksPath),
    speech: (spans.spans ?? []).map((span) => ({ start: span.start * scale, end: span.end * scale })),
    starts: loaded.starts,
    perSec: peaksInfo.perSec,
  });
  if (write) {
    const file = path.join(root, 'data/artifacts', id, 'weak-markers.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ version: 1, markers }, null, 2)}\n`);
  }
  if (json) {
    console.log(JSON.stringify({ episodeId: id, date: entry.date, markers }, null, 2));
  } else {
    console.log(`${entry.date} ${entry.id.slice(0, 8)}: ${markers.length} słabych znaczników${write ? ` → data/artifacts/${id}/weak-markers.json` : ''}`);
    for (const marker of markers) {
      console.log(`  ${marker.start.toFixed(2)}  (cisza ${marker.silence.toFixed(1)} s: ${marker.from.toFixed(2)}–${(marker.from + marker.silence).toFixed(2)})`);
    }
  }
}
if (failures > 0) process.exit(1);
