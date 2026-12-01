#!/usr/bin/env node
/**
 * Rozpoznawanie utworów na żywo ze strumienia radia. `ffmpeg` nagrywa strumień
 * HLS ciągłymi segmentami, a każdy gotowy segment idzie do Shazama — bez czekania
 * na mp3 i bez zapisywania czegokolwiek w `data/`.
 *
 * Shazam to nieoficjalny endpoint i po serii zapytań odpowiada 429, dlatego tempo
 * jest jednym parametrem (domyślnie 20 s między zapytaniami), a po 429 odstęp rośnie.
 * Blok muzyki marnuje zapytania: bez VAD nie odróżnimy mowy od ciszy, więc przy
 * audycji z przewagą rozmowy lepiej zwiększyć `--interval` niż palić limit.
 *
 * Użycie:
 *   node scripts/shazam-live.mjs [--url <m3u8>] [--segment 20] [--interval 20]
 *                                [--limit 0] [--out plik.txt] [--verbose]
 */
import { spawn, spawnSync } from 'node:child_process';
import { appendFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Shazam } from 'node-shazam';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 && argv[at + 1] ? argv[at + 1] : fallback;
};
const has = (name) => argv.includes(`--${name}`);

const url = flag('url', 'https://stream13.polskieradio.pl/pr3/pr3.sdp/playlist.m3u8');
const segmentSec = Number.parseInt(flag('segment', '20'), 10) || 20;
const minInterval = Number.parseInt(flag('interval', '20'), 10) || 20;
const limit = Number.parseInt(flag('limit', '0'), 10) || 0;
const outFile = flag('out');
const verbose = has('verbose');

const RECOGNIZE_TIMEOUT_MS = 25_000;
const LIMIT_BACKOFF = 1.6;
const MAX_INTERVAL = 180_000;
const RESET_AFTER = 5;
const SKIP_AFTER_HIT_MS = 60_000;

if (spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status !== 0) {
  console.error('Brak ffmpeg w PATH.');
  process.exit(1);
}

const stamp = (ms = Date.now()) =>
  new Intl.DateTimeFormat('pl-PL', { timeZone: 'Europe/Warsaw', hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(ms));

const work = await mkdtemp(path.join(tmpdir(), 'cns-live-shazam-'));
const recorder = spawn(
  'ffmpeg',
  ['-hide_banner', '-loglevel', 'error', '-y', '-i', url, '-vn', '-ac', '1', '-ar', '44100',
   '-c:a', 'libmp3lame', '-b:a', '128k', '-f', 'segment', '-segment_time', String(segmentSec),
   '-reset_timestamps', '1', path.join(work, 'seg_%05d.mp3')],
  { stdio: ['ignore', 'ignore', 'pipe'] }
);
recorder.stderr.on('data', (chunk) => process.stderr.write(chunk));
process.on('exit', () => recorder.kill('SIGKILL'));

let stopped = false;
const stop = async (code = 0) => {
  if (stopped) return;
  stopped = true;
  recorder.kill('SIGKILL');
  await rm(work, { recursive: true, force: true });
  console.log(`Zapytań: ${asked}, utworów: ${hits}.`);
  process.exit(code);
};
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
recorder.on('exit', (code) => {
  if (!stopped) console.error(`Nagrywanie przerwane (ffmpeg: ${code}).`);
  stop(code ? 1 : 0);
});

const shazam = new Shazam();
let interval = minInterval * 1000;
let nextAt = 0;
let asked = 0;
let hits = 0;
let calm = 0;
let skipUntil = 0;
const seen = new Set();

const ask = async (file) => {
  const result = await Promise.race([
    shazam.recognise(file, 'en-US'),
    sleep(RECOGNIZE_TIMEOUT_MS).then(() => {
      throw new Error('Shazam nie odpowiedział w 25 s');
    }),
  ]);
  return result;
};

const report = async (line) => {
  console.log(line);
  if (outFile) await appendFile(outFile, `${line}\n`);
};

console.log(`Słucham ${url}\nSegment ${segmentSec} s, zapytanie co ${minInterval} s. Ctrl+C kończy.`);

while (!stopped) {
  const files = (await readdir(work).catch(() => [])).filter((name) => name.endsWith('.mp3')).sort();
  for (const name of files.slice(0, -1)) {
    const file = path.join(work, name);
    try {
      const wait = nextAt - Date.now();
      if (wait > 0) await sleep(wait);
      if (skipUntil > Date.now()) {
        await rm(file, { force: true });
        continue;
      }

      asked += 1;
      const result = await ask(file);
      nextAt = Date.now() + interval;

      if (result?.track?.title) {
        const artist = result.track.subtitle ?? '?';
        const title = result.track.title;
        const key = `${artist}|${title}`;
        if (!seen.has(key)) {
          seen.add(key);
          hits += 1;
          await report(`[${stamp()}] ${artist} — ${title}`);
        }
        skipUntil = Date.now() + SKIP_AFTER_HIT_MS;
      } else if (verbose) {
        console.log(`[${stamp()}] brak trafienia`);
      }

      calm += 1;
      if (calm >= RESET_AFTER && interval > minInterval * 1000) {
        interval = Math.max(minInterval * 1000, Math.round(interval / LIMIT_BACKOFF));
        calm = 0;
      }
    } catch (error) {
      if (/429|Too Many|<!doctype/i.test(error.message)) {
        interval = Math.min(MAX_INTERVAL, Math.round(interval * LIMIT_BACKOFF));
        calm = 0;
        console.error(`[${stamp()}] limit Shazama — następne zapytanie nie wcześniej niż za ${Math.round(interval / 1000)} s`);
        nextAt = Date.now() + interval;
      } else {
        console.error(`[${stamp()}] błąd: ${error.message.slice(0, 120)}`);
        nextAt = Date.now() + minInterval * 1000;
      }
    }
    await rm(file, { force: true });
    if (limit > 0 && asked >= limit) await stop(0);
  }
  await sleep(1000);
}
