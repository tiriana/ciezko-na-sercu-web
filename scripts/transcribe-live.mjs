#!/usr/bin/env node
/**
 * Transkrypcja na żywo ze strumienia radia: tekst leci na wyjście co kilkanaście
 * sekund, bez zapisywania danych odcinka. Do podsłuchiwania audycji i sprawdzania
 * jakości modelu, nie do produkcji — pełny pipeline tnie po blokach mowy (VAD)
 * i rozpoznaje utwory osobno.
 *
 * `ffmpeg` nagrywa strumień HLS ciągłymi segmentami, więc między kawałkami nie ma
 * dziur; transkrybujemy wszystko poza ostatnim, jeszcze dopisywanym plikiem.
 *
 * Użycie:
 *   node scripts/transcribe-live.mjs [--url <m3u8>] [--segment 20] [--lang pl]
 *                                    [--out plik.txt] [--threads 8]
 *
 * Zmienne: WHISPER_BIN, WHISPER_MODEL (jak w `transcribe.mjs`).
 */
import { execFile, spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 && argv[at + 1] ? argv[at + 1] : fallback;
};

const url = flag('url', 'https://stream13.polskieradio.pl/pr3/pr3.sdp/playlist.m3u8');
const segmentSec = Number.parseInt(flag('segment', '20'), 10) || 20;
const lang = flag('lang', 'pl');
const outFile = flag('out');
const threads = process.env.THREADS ?? flag('threads', '8');
const whisperBin = process.env.WHISPER_BIN ?? flag('bin', '.cache/whisper/bin/whisper-cli');
const whisperModel = process.env.WHISPER_MODEL ?? flag('model', '.cache/models/ggml-large-v3-turbo-q5_0.bin');

if (!existsSync(whisperBin)) {
  console.error(`Brak whisper-cli: ${whisperBin}\nWskaż ścieżkę przez WHISPER_BIN (budowa: .github/workflows/transcribe.yml).`);
  process.exit(1);
}
if (!existsSync(whisperModel)) {
  console.error(`Brak modelu: ${whisperModel}\nWskaż ścieżkę przez WHISPER_MODEL.`);
  process.exit(1);
}
if (spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status !== 0) {
  console.error('Brak ffmpeg w PATH.');
  process.exit(1);
}

const work = await mkdtemp(path.join(tmpdir(), 'cns-live-'));
const pattern = path.join(work, 'seg_%05d.wav');
const recorder = spawn(
  'ffmpeg',
  ['-hide_banner', '-loglevel', 'error', '-y', '-i', url, '-vn', '-ac', '1', '-ar', '16000',
   '-c:a', 'pcm_s16le', '-f', 'segment', '-segment_time', String(segmentSec), '-reset_timestamps', '1', pattern],
  { stdio: ['ignore', 'ignore', 'pipe'] }
);
recorder.stderr.on('data', (chunk) => process.stderr.write(chunk));
process.on('exit', () => recorder.kill('SIGKILL'));

const stamp = () =>
  new Intl.DateTimeFormat('pl-PL', { timeZone: 'Europe/Warsaw', hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date());

const transcribe = async (file) => {
  const { stdout } = await run(
    whisperBin,
    ['-m', whisperModel, '-f', file, '-l', lang, '-t', threads, '-bs', '1', '-np', '-nt'],
    { timeout: 300_000, maxBuffer: 8 * 1024 * 1024 }
  );
  const text = stdout.replace(/\s+/g, ' ').trim();
  if (!text) return;
  const line = `[${stamp()}] ${text}`;
  console.log(line);
  if (outFile) await appendFile(outFile, `${line}\n`);
};

let stopped = false;
const stop = async (code = 0) => {
  if (stopped) return;
  stopped = true;
  recorder.kill('SIGKILL');
  await rm(work, { recursive: true, force: true });
  process.exit(code);
};
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
recorder.on('exit', (code) => {
  if (!stopped) console.error(`Nagrywanie przerwane (ffmpeg: ${code}).`);
  stop(code ? 1 : 0);
});

console.log(`Nagrywam ${url}\nSegment ${segmentSec} s, model ${whisperModel}, język ${lang}. Ctrl+C kończy.`);

while (!stopped) {
  const files = (await readdir(work).catch(() => [])).filter((name) => name.endsWith('.wav')).sort();
  for (const name of files.slice(0, -1)) {
    const file = path.join(work, name);
    try {
      await transcribe(file);
    } catch (error) {
      console.error(`Nie udało się przetworzyć ${name}: ${error.message}`);
    }
    await rm(file, { force: true });
  }
  await sleep(1000);
}
