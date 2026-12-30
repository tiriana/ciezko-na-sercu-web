#!/usr/bin/env node
// Wejścia ("tematy") z bloków mowy: bez transkryptu i bez analizy mówców.
// Bierzemy bloki mowy w całym nagraniu, także nachodzące na utwory; etykiety dorabia
// później `enrich` z transkryptu.
//
// Użycie:
//   node scripts/topics-from-speech.mjs --episode <uuid> --spans speech-spans.json [--write] [--min 20]

import { readFile, writeFile } from 'node:fs/promises';

import { scaleOf } from './lib/timeline.mjs';
import { speechTopicRanges } from './lib/weak-topics.mjs';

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

const id = args.get('episode');
const spansPath = args.get('spans');
const write = args.has('write');
const minSpeech = Number.parseFloat(args.get('min') ?? '25') || 25;
// Cisza dłuższa niż tyle sekund to najpewniej nieznana muzyka (Shazam jej nie rozpoznał),
// a nie pauza w wypowiedzi — wtedy wejście trzeba rozciąć.
const splitPause = Number.parseFloat(args.get('pause') ?? '25') || 25;

if (!id || !spansPath) {
  console.error('Podaj --episode <uuid> i --spans <speech-spans.json>');
  process.exit(1);
}

const episodePath = `data/episodes/${id}.json`;
const episode = JSON.parse(await readFile(episodePath, 'utf8'));
const spans = JSON.parse(await readFile(spansPath, 'utf8'));

// Wejścia i utwory muszą być w jednej skali: dane trzymamy w czasie odtwarzacza,
// a VAD liczy czas dekodowanego audio.
const peaksIndex = await readFile('data/peaks/index.json', 'utf8').then(JSON.parse).catch(() => ({ episodes: {} }));
const scale =
  Number(args.get('scale')) || scaleOf({ episode, peaksInfo: peaksIndex.episodes?.[id], spans });
const duration = episode.durationSec ?? (spans.durationSec ? spans.durationSec * scale : 0);
if (!duration) {
  console.error('Nieznana długość nagrania.');
  process.exit(1);
}

const spoken = (spans.spans ?? [])
  .filter((span) => span.end > span.start)
  .map((span) => ({ start: span.start * scale, end: span.end * scale }));

const cleaned = speechTopicRanges({
  tracks: episode.tracks ?? [],
  topics: [],
  speech: spoken,
  minSpeechSec: minSpeech,
  speechGapSec: splitPause,
}).map((range) => ({ start: range.start, end: range.end, label: '' }));

console.log(`${id}: ${cleaned.length} wejść`);
for (const topic of cleaned) {
  const minutes = (seconds) => `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(Math.round(seconds % 60)).padStart(2, '0')}`;
  console.log(`   ${minutes(topic.start)}–${minutes(topic.end)} (${Math.round(topic.end - topic.start)} s)`);
}

if (!write) {
  console.log('Bez --write nic nie zapisano.');
  process.exit(0);
}

episode.topics = cleaned;
await writeFile(episodePath, `${JSON.stringify(episode, null, 2)}\n`);
console.log(`zapisane: ${episodePath}`);
