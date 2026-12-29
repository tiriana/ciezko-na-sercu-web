#!/usr/bin/env node
/**
 * Szuka słabych znaczników wejścia: dwa kolejne utwory bez wejścia pomiędzy,
 * a luka między końcem pierwszego i startem drugiego jest dłuższa niż próg.
 *
 *   node scripts/weak-topics.mjs <id|slug>... [--write] [--min 120] [--json]
 *
 * Domyślnie tylko wypisuje kandydatów; `--write` zapisuje
 * `data/artifacts/<id>/weak-topics.json`.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { applyOverrides } from '../lib/overrides.mjs';
import { frozenEpisodes } from './frozen.mjs';
import { scaleOf } from './lib/timeline.mjs';
import { findWeakTopics } from './lib/weak-topics.mjs';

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
const minIndex = args.indexOf('--min');
const minGapSec = minIndex === -1 ? 120 : Number(args.splice(minIndex, 2)[1]);
if (!Number.isFinite(minGapSec) || minGapSec <= 0) {
  console.error('--min musi być dodatnią liczbą sekund');
  process.exit(1);
}
const wanted = args
  .filter((arg) => !arg.startsWith('--'))
  .flatMap((arg) => arg.split(',').map((value) => value.trim()).filter(Boolean));

if (wanted.length === 0) {
  console.error('Użycie: node scripts/weak-topics.mjs <id|slug>... [--write] [--min 120] [--json]');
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

const frozen = frozenEpisodes(root);
const peaksIndex = readJson(path.join(root, 'data/peaks/index.json'), { episodes: {} });
let failures = 0;
for (const entry of targets) {
  const id = entry.id;
  if (frozen.has(id)) {
    console.log(`${entry.date} ${id.slice(0, 8)}: pominięte — odcinek ma znaczniki „ok”`);
    continue;
  }
  const episode = readJson(path.join(root, 'data/episodes', `${id}.json`), null);
  if (!episode) {
    console.error(`${entry.date} ${id.slice(0, 8)}: brak opracowania odcinka`);
    failures += 1;
    continue;
  }
  const override = readJson(path.join(root, 'data/overrides', `${id}.json`), {});
  const effective = applyOverrides(episode, override);
  const spans = readJson(path.join(root, 'data/artifacts', id, 'speech-spans.json'), null);
  const scale = scaleOf({ episode, peaksInfo: peaksIndex.episodes?.[id], spans });
  const speech = (spans?.spans ?? []).map((span) => ({ start: span.start * scale, end: span.end * scale }));
  const markers = findWeakTopics({
    tracks: [...(effective?.tracks ?? []), ...(override.addTracks ?? [])],
    topics: [...(effective?.topics ?? []), ...(override.addTopics ?? [])],
    speech,
    minGapSec,
  });
  if (write) {
    const file = path.join(root, 'data/artifacts', id, 'weak-topics.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ version: 1, markers }, null, 2)}\n`);
  }
  if (json) {
    console.log(JSON.stringify({ episodeId: id, date: entry.date, markers }, null, 2));
  } else {
    console.log(`${entry.date} ${id.slice(0, 8)}: ${markers.length} słabych wejść${write ? ` → data/artifacts/${id}/weak-topics.json` : ''}`);
    for (const marker of markers) {
      console.log(`  ${marker.start.toFixed(2)}  (luka ${marker.gap.toFixed(0)} s: ${marker.from.toFixed(2)}–${marker.to.toFixed(2)})`);
    }
  }
}
if (failures > 0) process.exit(1);
