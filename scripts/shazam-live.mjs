#!/usr/bin/env node
/**
 * Rozpoznawanie utworów na żywo ze strumienia radia. Każdy gotowy segment nagrania
 * idzie do Shazama — bez czekania na mp3 i bez zapisywania czegokolwiek w `data/`.
 *
 * Shazam to nieoficjalny endpoint i po serii zapytań odpowiada 429, dlatego tempo
 * jest jednym parametrem (domyślnie 20 s między zapytaniami), a po 429 odstęp rośnie.
 * Bez VAD mowa marnuje zapytania: przy audycji z przewagą rozmowy lepiej zwiększyć
 * `--interval` niż palić limit.
 *
 * Użycie:
 *   node scripts/shazam-live.mjs [--url <m3u8>] [--segment 20] [--interval 20]
 *                                [--limit 0] [--out plik.txt] [--verbose]
 */
import { spawnSync } from 'node:child_process';
import { appendFile } from 'node:fs/promises';
import { Shazam } from 'node-shazam';

import { liveSegments } from './lib/live-segments.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 && argv[at + 1] ? argv[at + 1] : fallback;
};

const url = flag('url', 'https://stream13.polskieradio.pl/pr3/pr3.sdp/playlist.m3u8');
const segmentSec = Number.parseInt(flag('segment', '20'), 10) || 20;
const minInterval = Number.parseInt(flag('interval', '20'), 10) || 20;
const limit = Number.parseInt(flag('limit', '0'), 10) || 0;
const outFile = flag('out');
const verbose = argv.includes('--verbose');

const RECOGNIZE_TIMEOUT_MS = 25_000;
const LIMIT_BACKOFF = 1.6;
const MAX_INTERVAL = 180_000;
const RESET_AFTER = 5;
const SKIP_AFTER_HIT_MS = 60_000;

if (spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status !== 0) {
  console.error('Brak ffmpeg w PATH.');
  process.exit(1);
}

const stamp = () =>
  new Intl.DateTimeFormat('pl-PL', { timeZone: 'Europe/Warsaw', hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date());

const shazam = new Shazam();
let interval = minInterval * 1000;
let nextAt = 0;
let asked = 0;
let hits = 0;
let calm = 0;
let skipUntil = 0;
const seen = new Set();

const ask = async (file) =>
  Promise.race([
    shazam.recognise(file, 'en-US'),
    sleep(RECOGNIZE_TIMEOUT_MS).then(() => {
      throw new Error('Shazam nie odpowiedział w 25 s');
    }),
  ]);

const report = async (line) => {
  console.log(line);
  if (outFile) await appendFile(outFile, `${line}\n`);
};

const handleResult = async (result) => {
  if (!result?.track?.title) {
    if (verbose) console.log(`[${stamp()}] brak trafienia`);
    return;
  }
  const key = `${result.track.subtitle ?? '?'}|${result.track.title}`;
  if (!seen.has(key)) {
    seen.add(key);
    hits += 1;
    await report(`[${stamp()}] ${result.track.subtitle ?? '?'} — ${result.track.title}`);
  }
  skipUntil = Date.now() + SKIP_AFTER_HIT_MS;
};

const handleError = (error) => {
  if (/429|Too Many|<!doctype/i.test(error.message)) {
    interval = Math.min(MAX_INTERVAL, Math.round(interval * LIMIT_BACKOFF));
    calm = 0;
    console.error(`[${stamp()}] limit Shazama — następne zapytanie za ${Math.round(interval / 1000)} s`);
    nextAt = Date.now() + interval;
    return;
  }
  console.error(`[${stamp()}] błąd: ${error.message.slice(0, 120)}`);
  nextAt = Date.now() + minInterval * 1000;
};

const slowDown = () => {
  calm += 1;
  if (calm < RESET_AFTER || interval <= minInterval * 1000) return;
  interval = Math.max(minInterval * 1000, Math.round(interval / LIMIT_BACKOFF));
  calm = 0;
};

let stopped = false;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { stopped = true; });

console.log(`Słucham ${url}\nSegment ${segmentSec} s, zapytanie co ${minInterval} s. Ctrl+C kończy.`);

for await (const file of liveSegments({ url, seconds: segmentSec, format: 'mp3', onStatus: (text) => text && console.error(text) })) {
  if (stopped) break;
  const wait = nextAt - Date.now();
  if (wait > 0) await sleep(wait);
  if (skipUntil > Date.now()) continue;

  asked += 1;
  try {
    await handleResult(await ask(file));
    nextAt = Date.now() + interval;
    slowDown();
  } catch (error) {
    handleError(error);
  }
  if (limit > 0 && asked >= limit) break;
}

console.log(`Zapytań: ${asked}, utworów: ${hits}.`);
