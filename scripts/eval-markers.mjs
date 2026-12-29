#!/usr/bin/env node
/**
 * Mierzy dokładność `snapMarkers` względem odcinków oznaczonych w całości jako „ok”.
 *
 *   node scripts/eval-markers.mjs [--json] [id|slug ...]
 *
 * Dla każdego znacznika „ok” porównuje start z pliku odcinka (przed poprawkami) z jego
 * czasem po poprawkach (odniesienie) oraz z propozycją `snapMarkers`.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { applyOverrides } from '../lib/overrides.mjs';
import { reviewKeyOf, snapMarkers } from './lib/markers.mjs';

const readJson = (file, fallback = null) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
};

const stats = (values) => {
  const sorted = [...values].sort((left, right) => left - right);
  const at = (fraction) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] : null);
  const q = (limit) => sorted.filter((value) => value <= limit).length;
  return {
    count: sorted.length,
    within01: q(0.1),
    within02: q(0.2),
    within05: q(0.5),
    median: at(0.5),
    p75: at(0.75),
  };
};

const round = (value) => Math.round(value * 100) / 100;
const args = process.argv.slice(2);
const json = args.includes('--json');
const wanted = args.filter((arg) => !arg.startsWith('--'));

const root = process.cwd();
const catalog = readJson(path.join(root, 'data/catalog.json'), { episodes: [] });
const reviewed = readJson(path.join(root, 'data/reviewed.json'), { episodes: {} });
const peaksIndex = readJson(path.join(root, 'data/peaks/index.json'), { episodes: {} });
const byKey = new Map();
for (const entry of catalog.episodes ?? []) {
  byKey.set(entry.id, entry);
  for (const slug of entry.slugs ?? [entry.slug]) byKey.set(slug, entry);
}
const only = wanted.length > 0 ? new Set(wanted.map((key) => byKey.get(key)?.id ?? key)) : null;

const rows = [];
const episodes = [];
for (const entry of catalog.episodes ?? []) {
  if (only && !only.has(entry.id)) continue;
  const marks = reviewed.episodes?.[entry.id] ?? {};
  if (Object.keys(marks).filter((key) => marks[key] === true).length === 0) continue;
  const episode = readJson(path.join(root, 'data/episodes', `${entry.id}.json`));
  if (!episode) continue;
  const override = readJson(path.join(root, 'data/overrides', `${entry.id}.json`), {});
  const effective = applyOverrides(episode, override);
  const baseMarkers = [
    ...(episode.tracks ?? []).map((marker) => ({ kind: 'track', key: reviewKeyOf('track', marker), start: marker.start })),
    ...(episode.topics ?? []).map((marker) => ({ kind: 'topic', key: reviewKeyOf('topic', marker), start: marker.start })),
  ];
  const allMarkers = [
    ...(effective.tracks ?? []).map((marker) => ({ kind: 'track', marker, key: reviewKeyOf('track', marker) })),
    ...(effective.topics ?? []).map((marker) => ({ kind: 'topic', marker, key: reviewKeyOf('topic', marker) })),
  ];
  const fullOk = allMarkers.length > 0 && allMarkers.every(({ key }) => marks[key] === true);
  if (!fullOk) continue;
  const baseByKey = new Map(baseMarkers.map((marker) => [marker.key, marker]));

  const spans = readJson(path.join(root, 'data/artifacts', entry.id, 'speech-spans.json'));
  const transcript = readJson(path.join(root, 'data/transcripts', `${entry.id}.json`));
  const peaksPath = path.join(root, 'data/peaks', `${entry.id}.bin`);
  const peaksInfo = peaksIndex.episodes?.[entry.id];
  const peaks = existsSync(peaksPath) ? readFileSync(peaksPath) : null;
  const canSnap = Boolean(spans?.spans?.length && peaks && peaksInfo?.perSec > 0);
  const scale =
    peaksInfo?.durationSec > 0 && spans?.durationSec > 0 ? peaksInfo.durationSec / spans.durationSec : 1;
  const moveByKey = new Map();
  if (canSnap) {
    const moves = snapMarkers({
      tracks: (episode.tracks ?? []).map((track, index) => ({ ...track, _index: index })),
      topics: (episode.topics ?? []).map((topic, index) => ({ ...topic, _baseIndex: index })),
      speech: spans.spans,
      transcript: transcript?.segments ?? [],
      peaks,
      perSec: peaksInfo.perSec,
      scale,
      marks: {},
    });
    for (const move of moves) moveByKey.set(move.key, move);
  }

  const errors = { base: [], baseCovered: [], snap: [] };
  let proposals = 0;
  let better = 0;
  let worse = 0;
  let equal = 0;
  for (const { kind, marker, key } of allMarkers) {
    const base = baseByKey.get(key);
    if (!base) continue;
    const reference = marker.start;
    const move = moveByKey.get(key);
    const predicted = move?.to ?? base.start;
    errors.base.push({ kind, error: Math.abs(base.start - reference) });
    if (!canSnap) continue;
    errors.baseCovered.push({ kind, error: Math.abs(base.start - reference) });
    errors.snap.push({ kind, error: Math.abs(predicted - reference) });
    if (move) proposals += 1;
    const before = Math.abs(base.start - reference);
    const after = Math.abs(predicted - reference);
    if (after < before - 0.01) better += 1;
    else if (after > before + 0.01) worse += 1;
    else equal += 1;
  }
  const summarize = (list) => {
    const tracks = list.filter((item) => item.kind === 'track').map((item) => item.error);
    const topics = list.filter((item) => item.kind === 'topic').map((item) => item.error);
    return {
      all: stats(list.map((item) => item.error)),
      track: stats(tracks),
      topic: stats(topics),
    };
  };
  const row = {
    date: entry.date,
    id: entry.id,
    markers: allMarkers.length,
    canSnap,
    proposals,
    better,
    worse,
    equal,
    base: summarize(errors.base),
    baseCovered: summarize(errors.baseCovered),
    snap: summarize(errors.snap),
  };
  episodes.push(row);
  for (const kind of ['track', 'topic']) {
    const baseValues = errors.baseCovered.filter((item) => item.kind === kind).map((item) => item.error);
    const snapValues = errors.snap.filter((item) => item.kind === kind).map((item) => item.error);
    rows.push({ kind, base: baseValues, snap: snapValues });
  }
}

const aggregate = (kind) => {
  const base = rows.filter((row) => row.kind === kind).flatMap((row) => row.base);
  const snap = rows.filter((row) => row.kind === kind).flatMap((row) => row.snap);
  return { base: stats(base), snap: stats(snap) };
};

const summary = {
  episodes: episodes.length,
  snapCovered: episodes.filter((entry) => entry.canSnap).length,
  markers: episodes.reduce((sum, entry) => sum + entry.markers, 0),
  coveredMarkers: episodes.filter((entry) => entry.canSnap).reduce((sum, entry) => sum + entry.markers, 0),
  track: aggregate('track'),
  topic: aggregate('topic'),
};
if (json) {
  console.log(JSON.stringify({ summary, episodes }, null, 2));
  process.exit(0);
}

console.log(`Odcinki w pełni ok: ${summary.episodes} (z VAD/peaks: ${summary.snapCovered}), znaczniki: ${summary.markers} (z VAD/peaks: ${summary.coveredMarkers})`);
for (const kind of ['track', 'topic']) {
  const name = kind === 'track' ? 'utwory' : 'wejścia';
  const { base, snap } = summary[kind];
  const describe = (s) =>
    s.count === 0
      ? 'brak'
      : `n=${s.count} ≤0,1 s: ${s.within01}, ≤0,2 s: ${s.within02}, ≤0,5 s: ${s.within05}, mediana ${s.median.toFixed(2)} s, p75 ${s.p75.toFixed(2)} s`;
  console.log(`\n${name}:`);
  console.log(`  start z pliku (z VAD/peaks): ${describe(base)}`);
  console.log(`  snapMarkers:   ${describe(snap)}`);
}
if (summary.snapCovered > 0) {
  const covered = episodes.filter((entry) => entry.canSnap);
  const total = (field) => covered.reduce((sum, entry) => sum + entry[field], 0);
  console.log(
    `\nNa odcinkach z VAD/peaks: propozycji ${total('proposals')}, lepiej ${total('better')}, gorzej ${total('worse')}, bez zmiany ${total('equal')}`
  );
}
