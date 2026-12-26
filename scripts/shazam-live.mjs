#!/usr/bin/env node
/**
 * Rozpoznawanie utworów na żywo ze strumienia radia. Nagrywa krótką próbkę tylko
 * na czas zapytania, więc między sondami nie dzieje się nic — bez czekania na mp3
 * i bez zapisywania czegokolwiek w `data/`.
 *
 * Shazam to nieoficjalny endpoint i po serii zapytań odpowiada 429, dlatego tempo
 * jest jednym parametrem (domyślnie 20 s między zapytaniami), a po 429 odstęp rośnie.
 * Po trafieniu pauza 60 s, bo w tym czasie leci ten sam utwór.
 *
 * `--once` próbkuje bez przerw, aż do rozpoznania albo `--timeout` (domyślnie 90 s),
 * potem wypisuje wynik i kończy (0 = rozpoznano, 1 = nie). Bez przerw między
 * próbami, bo przy zapowiedziach lektora trafienie zależy od tego, czy w oknie
 * próbki leci muzyka — im więcej okien, tym większa szansa.
 *
 * Użycie:
 *   node scripts/shazam-live.mjs [--url <m3u8>] [--probe 30] [--interval 20]
 *                                [--limit 0] [--out plik.txt] [--verbose] [--once]
 *                                [--timeout 90] [--attempts 3]
 */
import { spawn, spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Shazam } from 'node-shazam';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 && argv[at + 1] ? argv[at + 1] : fallback;
};

const url = flag('url', 'https://stream13.polskieradio.pl/pr3/pr3.sdp/playlist.m3u8');
// 30 s, bo krótsze okna gubią część materiału: na tym samym nagraniu 14- i 20-sekundowe
// fragmenty nie trafiały, a 30-sekundowe rozpoznawały się za każdym razem.
const probeSec = Number.parseInt(flag('probe', '30'), 10) || 30;
const minInterval = Number.parseInt(flag('interval', '20'), 10) || 20;
const limit = Number.parseInt(flag('limit', '0'), 10) || 0;
const outFile = flag('out');
const verbose = argv.includes('--verbose');
const once = argv.includes('--once');
const attempts = Number.parseInt(flag('attempts', '3'), 10) || 3;
const timeoutSec = Number.parseInt(flag('timeout', '90'), 10) || 0;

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

const work = await mkdtemp(path.join(tmpdir(), 'cns-live-shazam-'));
const shazam = new Shazam();
let interval = minInterval * 1000;
let nextAt = 0;
let asked = 0;
let hits = 0;
let calm = 0;
let skipUntil = 0;
const seen = new Set();
let current = null;
let stopped = false;

// Ctrl+C ma kończyć natychmiast, także w trakcie nagrywania próbki: bez tego
// proces czekał do końca sondy i wyglądał, jakby ignorował sygnał.
const shutdown = () => {
  stopped = true;
  current?.kill('SIGKILL');
  rmSync(work, { recursive: true, force: true });
  process.exit(130);
};
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, shutdown);

const record = async (file, seconds = probeSec) => {
  // Katalog tymczasowy mógł zniknąć (sprzątanie w trakcie przebiegu) — bez tego
  // ffmpeg zgłasza „No such file or directory” przy każdym zapytaniu.
  await mkdir(work, { recursive: true });
  return new Promise((resolve, reject) => {
    current = spawn(
      'ffmpeg',
      // `-live_start_index -1` bierze ostatni segment okna zamiast najstarszego:
      // bez tego sonda gra dźwięk sprzed ~40 s, a przeglądarka — teraźniejszość.
      ['-hide_banner', '-loglevel', 'error', '-y', '-live_start_index', '-1', '-i', url,
       '-t', String(seconds), '-vn', '-ac', '1', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', '128k', file],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    );
    let stderr = '';
    current.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-400); });
    current.on('exit', (code) => {
      current = null;
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `ffmpeg zakończył się kodem ${code}`));
    });
  });
};

const ask = (file) =>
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

const handleError = async (error) => {
  // Zniknięty katalog (np. sprzątanie w trakcie przebiegu) nie jest awarią:
  // odtwarzamy go i próbujemy od razu, bez zaśmiecania wyjścia.
  if (/ENOENT|No such file/i.test(error.message)) {
    await mkdir(work, { recursive: true });
    nextAt = Date.now();
    return;
  }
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

const runOnce = async () => {
  const deadline = timeoutSec > 0 ? Date.now() + timeoutSec * 1000 : Infinity;
  for (let attempt = 1; attempt <= attempts && !stopped; attempt += 1) {
    const left = deadline - Date.now();
    if (left < 6000) break;
    const file = path.join(work, `probe_${attempt}.mp3`);
    try {
      await record(file, Math.min(probeSec, Math.floor(left / 1000)));
      asked += 1;
      const result = await ask(file);
      if (result?.track?.title) {
        await handleResult(result);
        return;
      }
      if (verbose) console.log(`[${stamp()}] brak trafienia (próba ${attempt}/${attempts})`);
    } catch (error) {
      await handleError(error);
    } finally {
      await rm(file, { force: true });
    }
    if (verbose) console.log(`[${stamp()}] następna próba`);
  }
  console.error('Nie rozpoznano utworu.');
};

if (once) {
  await runOnce();
  await rm(work, { recursive: true, force: true });
  process.exit(hits > 0 ? 0 : 1);
}

console.log(`Słucham ${url}\nPróbka ${probeSec} s, zapytanie co ${minInterval} s. Ctrl+C kończy.`);

while (!stopped) {
  if (skipUntil > Date.now()) {
    await sleep(Math.min(skipUntil - Date.now(), 5000));
    continue;
  }
  if (limit > 0 && asked >= limit) break;

  const file = path.join(work, `probe_${asked + 1}.mp3`);
  const startedAt = Date.now();
  try {
    await record(file);
    asked += 1;
    await handleResult(await ask(file));
    slowDown();
    nextAt = startedAt + Math.max(interval, probeSec * 1000);
  } catch (error) {
    await handleError(error);
  } finally {
    await rm(file, { force: true });
  }

  const wait = nextAt - Date.now();
  if (wait > 0) await sleep(wait);
}

await rm(work, { recursive: true, force: true });
console.log(`Zapytań: ${asked}, utworów: ${hits}.`);
