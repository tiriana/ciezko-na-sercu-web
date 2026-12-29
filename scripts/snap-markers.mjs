#!/usr/bin/env node
/**
 * Dopasowuje znaczniki do granic dźwięku: początek utworu do końca mowy (albo
 * początku muzyki), a wejście do początku wypowiedzi, gdy prowadzący zaczął mówić
 * w outrze. Korzysta z gotowych `speech-spans.json` i `data/peaks`.
 *
 *   node scripts/snap-markers.mjs [--report | --write] [--topics-only] [id|slug ...]
 *
 * Bez `--write` tylko raportuje propozycje. `--topics-only` zapisuje wyłącznie
 * przesunięcia wejść, zostawiając starty utworów w raporcie. Odcinki i znaczniki
 * z „ok” oraz znaczniki zmienione w `data/overrides` są nietykalne.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { normalize } from '../lib/overrides.mjs';
import { frozenEpisodes } from './frozen.mjs';
import { snapMarkers } from './lib/markers.mjs';

const readJson = (file, fallback = null) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
};

const sameTrack = (track, fix) =>
  normalize(track.artist) === normalize(fix.artist ?? track.artist) &&
  normalize(track.title) === normalize(fix.title ?? track.title) &&
  normalize(track.album ?? '') === normalize(fix.album ?? track.album ?? '');

const protectedIndices = (base, override) => {
  const tracks = new Set();
  const topics = new Set();
  for (const fix of override.tracks ?? []) {
    (base.tracks ?? []).forEach((track, index) => {
      if (sameTrack(track, fix)) tracks.add(index);
    });
  }
  for (const fix of override.topics ?? []) {
    (base.topics ?? []).forEach((topic, index) => {
      if (fix.time === topic.start && normalize(fix.label) === normalize(topic.label)) topics.add(index);
    });
  }
  return { tracks, topics };
};

const fixOverlaps = (episode) => {
  const items = [
    ...(episode.tracks ?? []).map((item, index) => ({ item, index, kind: 'track' })),
    ...(episode.topics ?? []).map((item, index) => ({ item, index, kind: 'topic' })),
  ].sort((left, right) => left.item.start - right.item.start);
  for (let index = 1; index < items.length; index += 1) {
    const previous = items[index - 1];
    const current = items[index];
    const end =
      previous.kind === 'track'
        ? previous.item.end ?? previous.item.start + (previous.item.durationSec ?? 0)
        : previous.item.end ?? previous.item.start;
    if (current.item.start < end - 1) previous.item.end = current.item.start;
  }
  episode.tracks?.sort((left, right) => left.start - right.start);
  episode.topics?.sort((left, right) => left.start - right.start);
};

const args = process.argv.slice(2);
const write = args.includes('--write');
const topicsOnly = args.includes('--topics-only');
const wanted = args.filter((arg) => !arg.startsWith('--'));

if (write && wanted.length === 0) {
  console.error('--write wymaga wskazania odcinków (id lub slug).');
  process.exit(1);
}

const root = process.cwd();
const catalog = readJson(path.join(root, 'data/catalog.json'), { episodes: [] });
const byKey = new Map();
for (const entry of catalog.episodes) {
  byKey.set(entry.id, entry);
  for (const slug of entry.slugs ?? [entry.slug]) byKey.set(slug, entry);
}
const targets = wanted.length > 0 ? wanted.map((key) => byKey.get(key)).filter(Boolean) : catalog.episodes;
if (wanted.length > 0 && targets.length !== wanted.length) {
  console.error('Nieznany odcinek w argumentach.');
  process.exit(1);
}

const frozen = frozenEpisodes(root);
const peaksIndex = readJson(path.join(root, 'data/peaks/index.json'), { episodes: {} });
const reviewed = readJson(path.join(root, 'data/reviewed.json'), { episodes: {} });
let skippedFrozen = 0;
let skippedData = 0;
let changedEpisodes = 0;
let totalMoves = 0;

for (const entry of targets) {
  if (frozen.has(entry.id)) {
    skippedFrozen += 1;
    continue;
  }
  const episodePath = path.join(root, 'data/episodes', `${entry.id}.json`);
  const spansPath = path.join(root, 'data/artifacts', entry.id, 'speech-spans.json');
  const peaksPath = path.join(root, 'data/peaks', `${entry.id}.bin`);
  const episode = readJson(episodePath);
  const spans = readJson(spansPath);
  const transcript = readJson(path.join(root, 'data/transcripts', `${entry.id}.json`));
  const peaksInfo = peaksIndex.episodes?.[entry.id];
  if (!episode || !spans?.spans?.length || !peaksInfo || !existsSync(peaksPath)) {
    skippedData += 1;
    continue;
  }
  const peaks = readFileSync(peaksPath);
  const override = readJson(path.join(root, 'data/overrides', `${entry.id}.json`), {});
  const protectedSets = protectedIndices(episode, override);
  const scale =
    peaksInfo.durationSec > 0 && spans.durationSec > 0
      ? peaksInfo.durationSec / spans.durationSec
      : episode.durationSec > 0 && episode.audioDurationSec > 0
        ? episode.durationSec / episode.audioDurationSec
        : 1;
  const tracks = (episode.tracks ?? []).map((track, index) => ({ ...track, _index: index }));
  const topics = (episode.topics ?? []).map((topic, index) => ({ ...topic, _baseIndex: index }));
  const moves = snapMarkers({
    tracks,
    topics,
    speech: spans.spans,
    transcript: transcript?.segments ?? [],
    peaks,
    perSec: peaksInfo.perSec,
    scale,
    marks: reviewed.episodes?.[entry.id] ?? {},
    protectedTracks: protectedSets.tracks,
    protectedTopics: protectedSets.topics,
  });
  if (moves.length === 0) continue;
  totalMoves += moves.length;
  changedEpisodes += 1;
  console.log(`\n${entry.date} ${entry.slug}`);
  for (const move of moves) {
    const sign = move.delta > 0 ? '+' : '';
    const label = move.kind === 'track' ? 'utwór  ' : 'wejście';
    console.log(
      `  ${label} ${move.from.toFixed(2)} -> ${move.to.toFixed(2)} (${sign}${move.delta.toFixed(2)})  ${move.label ?? ''}`
    );
  }
  if (!write) continue;
  const writable = topicsOnly ? moves.filter((move) => move.kind === 'topic') : moves;
  if (writable.length === 0) continue;
  for (const move of writable) {
    if (move.kind === 'track') episode.tracks[move.baseIndex].start = move.to;
    else episode.topics[move.baseIndex].start = move.to;
  }
  fixOverlaps(episode);
  writeFileSync(episodePath, `${JSON.stringify(episode, null, 2)}\n`);
}

console.log(
  `\nOdcinki do zmiany: ${changedEpisodes}, propozycji: ${totalMoves}, ` +
    `pominięte z ok: ${skippedFrozen}, bez VAD/peaks: ${skippedData}` +
    `${write ? '' : ' (bez --write nic nie zapisano)'}`
);
