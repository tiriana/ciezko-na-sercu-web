/**
 * Ciągłe segmenty ze strumienia HLS: `ffmpeg` nagrywa, a konsument dostaje gotowe
 * pliki w kolejności. Wowza potrafi ubić sesję (token `chunklist` się zmienia),
 * więc nagrywanie jest wznawiane z rosnącym odstępem i kolejnymi numerami plików.
 */
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const FIRST_RESTART_MS = 3000;
const MAX_RESTART_MS = 60_000;
// Sesja jest ograniczona w czasie: gdyby proces-rodzic zginął bez sprzątania
// (np. restart serwera), osierocony ffmpeg nie ciągnie strumienia w nieskończoność.
const SESSION_SEC = 600;

const FORMATS = {
  wav: { ext: 'wav', args: ['-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le'], bytesPerSecond: 32_000 },
  mp3: { ext: 'mp3', args: ['-ac', '1', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', '128k'], bytesPerSecond: 16_000 },
};

export async function* liveSegments({ url, seconds, format = 'wav', onStatus = () => {} }) {
  const { ext, args, bytesPerSecond } = FORMATS[format];
  const minBytes = Math.round(seconds * bytesPerSecond * 0.5);
  const work = await mkdtemp(path.join(tmpdir(), 'cns-live-'));
  let session = 0;
  let child = null;
  let startedAt = 0;
  let delay = FIRST_RESTART_MS;
  let closed = false;
  let restartTimer = null;

  const start = async () => {
    // Katalog mógł zniknąć, jeśli ktoś go wyczyścił w trakcie — bez tego ffmpeg
    // odmawia zapisu („Failed to open segment”) i restartuje się w kółko.
    await mkdir(work, { recursive: true });
    session += 1;
    startedAt = Date.now();
    const proc = spawn(
      'ffmpeg',
      ['-hide_banner', '-loglevel', 'error', '-y', '-i', url, '-vn', ...args, '-t', String(SESSION_SEC),
       '-f', 'segment', '-segment_time', String(seconds), '-reset_timestamps', '1',
       '-segment_start_number', String(session * 100000), path.join(work, `seg_%05d.${ext}`)],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    );
    child = proc;
    proc.stderr.on('data', (chunk) => onStatus(String(chunk).trim()));
    proc.on('exit', (code, signal) => {
      // Po zamknięciu generatora żaden zaplanowany restart nie może już wystartować:
      // inaczej po Ctrl+C powstaje nowy ffmpeg, który pisze do skasowanego katalogu.
      if (proc.stopped || closed) return;
      if (Date.now() - startedAt > 60_000) delay = FIRST_RESTART_MS;
      onStatus(`nagrywanie padło (${signal ?? code}), wznawiam za ${Math.round(delay / 1000)} s`);
      restartTimer = setTimeout(() => { void start(); }, delay);
      delay = Math.min(delay * 2, MAX_RESTART_MS);
    });
  };

  // Niezależnie od tego, jak proces kończy pracę (także `process.exit` z handlera
  // sygnału), ffmpeg nie może zostać osierocony, a katalog tymczasowy nie może
  // przeżyć wyjścia.
  process.once('exit', () => {
    child?.kill('SIGKILL');
    rmSync(work, { recursive: true, force: true });
  });

  await start();
  try {
    for (;;) {
      const files = (await readdir(work).catch(() => [])).filter((name) => name.endsWith(`.${ext}`)).sort();
      for (const name of files.slice(0, -1)) {
        const file = path.join(work, name);
        const size = await stat(file).then((info) => info.size).catch(() => 0);
        if (size >= minBytes) yield file;
        await rm(file, { force: true });
      }
      await sleep(1000);
    }
  } finally {
    closed = true;
    if (restartTimer) clearTimeout(restartTimer);
    if (child) {
      child.stopped = true;
      child.kill('SIGKILL');
    }
    await rm(work, { recursive: true, force: true });
  }
}
