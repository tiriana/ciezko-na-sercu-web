#!/usr/bin/env node
/**
 * Transkrypcja na żywo ze strumienia radia: tekst leci na wyjście co kilkanaście
 * sekund, bez zapisywania danych odcinka. Do podsłuchiwania audycji i sprawdzania
 * jakości modelu, nie do produkcji — pełny pipeline tnie po blokach mowy (VAD)
 * i rozpoznaje utwory osobno.
 *
 * Użycie:
 *   node scripts/transcribe-live.mjs [--url <m3u8>] [--segment 20] [--lang pl]
 *                                    [--out plik.txt] [--threads 8]
 *
 * Zmienne: WHISPER_BIN, WHISPER_MODEL (jak w `transcribe.mjs`).
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';

import { liveSegments } from './lib/live-segments.mjs';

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

const stamp = () =>
  new Intl.DateTimeFormat('pl-PL', { timeZone: 'Europe/Warsaw', hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date());

let whisper = null;

const transcribe = async (file) =>
  new Promise((resolve, reject) => {
    const proc = spawn(
      whisperBin,
      ['-m', whisperModel, '-f', file, '-l', lang, '-t', threads, '-bs', '1', '-np', '-nt'],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    );
    whisper = proc;
    let output = '';
    proc.stdout.on('data', (chunk) => { output += chunk; });
    proc.on('error', reject);
    proc.on('exit', (code, signal) => {
      whisper = null;
      if (code === 0) resolve(output);
      else reject(new Error(`whisper zakończył się (${signal ?? code})`));
    });
  });

const emit = async (stdout) => {
  const text = stdout.replace(/\s+/g, ' ').trim();
  if (!text) return;
  const line = `[${stamp()}] ${text}`;
  console.log(line);
  if (outFile) await appendFile(outFile, `${line}\n`);
};

let stopped = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    stopped = true;
    // Ubijamy model w połowie zdania i wychodzimy od razu: bez tego Ctrl+C czekał
    // kilkadziesiąt sekund, aż whisper dokończy bieżący segment. Osierocony ffmpeg
    // sprząta hook `exit` z `liveSegments`.
    whisper?.kill('SIGKILL');
    process.exit(130);
  });
}

console.log(`Słucham ${url}\nSegment ${segmentSec} s, model ${whisperModel}, język ${lang}. Ctrl+C kończy.`);

for await (const file of liveSegments({ url, seconds: segmentSec, format: 'wav', onStatus: (text) => text && console.error(text) })) {
  if (stopped) break;
  try {
    await emit(await transcribe(file));
  } catch (error) {
    if (!stopped) console.error(`Nie udało się przetworzyć ${file}: ${error.message}`);
  }
}
