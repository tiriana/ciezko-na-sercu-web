import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { Shazam } from 'node-shazam';

const run = promisify(execFile);
const SHAZAM_PROBE_SEC = 12;
const SHAZAM_TIMEOUT_MS = 30_000;
const SHAZAM_DELAY_MS = 1200;
const shazam = new Shazam();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Próbki bierzemy w skali odtwarzacza (czas znacznika), a ffmpeg tnie z pliku
// w skali dekodera, więc pozycję dzielimy przez skalę.
const shazamProbePlan = (start, end) => {
  const duration = Math.max(0, end - start);
  if (duration < 1) return [];
  const clip = Math.min(SHAZAM_PROBE_SEC, Math.max(4, duration - 0.5));
  const latest = Math.max(0, duration - clip);
  const offsets = [2, 15, 45].map((offset) => Math.min(offset, latest));
  return [...new Set(offsets.map((offset) => Math.round(offset * 100) / 100))].map((offset) => ({
    playerStart: start + offset,
    clip,
  }));
};

const shazamField = (sections, field) => {
  for (const section of sections ?? []) {
    for (const entry of section.metadata ?? []) {
      if (entry.title === field && entry.text) return entry.text;
    }
  }
  return '';
};

export const recognizeMarkerWithShazam = async ({ audioFile, start, end, scale = 1 }) => {
  const probes = shazamProbePlan(start, end);
  if (probes.length === 0) return { found: false };
  const work = await mkdtemp(join(tmpdir(), 'cns-shazam-'));
  let lastError = null;
  try {
    for (const [index, probe] of probes.entries()) {
      const clip = join(work, `probe-${index}.wav`);
      const realStart = probe.playerStart / scale;
      const realLength = probe.clip / scale;
      try {
        await run('ffmpeg', [
          '-hide_banner', '-loglevel', 'error', '-y',
          '-ss', String(realStart), '-t', String(realLength), '-i', audioFile,
          '-ar', '44100', '-ac', '1', '-c:a', 'pcm_s16le', clip,
        ], { timeout: 30_000 });
        let response = null;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            response = await Promise.race([
              shazam.recognise(clip, 'en-US'),
              new Promise((_, reject) => setTimeout(() => reject(new Error('Shazam nie odpowiedział')), SHAZAM_TIMEOUT_MS)),
            ]);
            break;
          } catch (error) {
            lastError = error;
            if (attempt === 0) await sleep(2500);
          }
        }
        const found = response?.track;
        if (!found?.title) {
          await sleep(SHAZAM_DELAY_MS);
          continue;
        }
        const offset = response?.matches?.[0]?.offset;
        const songStart = Number.isFinite(offset) ? Math.round((probe.playerStart - offset * scale) * 100) / 100 : null;
        return {
          found: true,
          artist: found.subtitle ?? '',
          title: found.title,
          album: shazamField(found.sections, 'Album'),
          start: songStart,
          attempts: index + 1,
        };
      } catch (error) {
        lastError = error;
        await sleep(SHAZAM_DELAY_MS);
      } finally {
        await rm(clip, { force: true });
      }
    }
    if (lastError) {
      throw new Error(/Unexpected token|fetch failed|network/i.test(lastError.message)
        ? 'Shazam chwilowo nie odpowiada — spróbuj za chwilę'
        : lastError.message);
    }
    return { found: false, attempts: probes.length };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
};
