import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { peaksFromAudio, resample } from '../peaks.mjs';
import { mediaDurationOf, scaleOf } from '../timeline.mjs';
import { readJson, writeJson } from './io.mjs';

const run = promisify(execFile);

export const loadSpans = async (state) => {
  if (state.spans !== undefined) return state.spans;
  state.spans = await readJson(path.join(state.root, 'data/artifacts', state.id, 'speech-spans.json'), null);
  return state.spans;
};

export const ensurePeaks = async (state) => {
  if (state.peaksLoaded) return;
  state.peaksLoaded = true;
  const peaksIndexPath = path.join(state.root, 'data/peaks/index.json');
  const peaksPath = path.join(state.root, 'data/peaks', `${state.id}.bin`);
  const peaksIndex = await readJson(peaksIndexPath, { version: 1, perSec: 20, episodes: {} });
  const peaksInfo = peaksIndex.episodes?.[state.id];
  let peaksBuffer = peaksInfo && existsSync(peaksPath) ? await readFile(peaksPath) : null;
  let peaksPerSec = peaksInfo?.perSec ?? 20;
  let peaksDuration = peaksInfo?.durationSec ?? null;
  state.peaksInfo = peaksInfo ?? null;
  if (!peaksBuffer && state.entry.audioUrl) {
    try {
      console.log('  waveform: brak — liczę z audio…');
      const raw = await peaksFromAudio(state.entry.audioUrl, { perSec: 20 });
      const mediaDuration = await mediaDurationOf(state.entry.audioUrl);
      const generated = resample(raw, mediaDuration > 0 ? mediaDuration / (raw.length / 20) : 1);
      peaksBuffer = generated;
      peaksPerSec = 20;
      peaksDuration = Math.round((mediaDuration > 0 ? mediaDuration : generated.length / 20) * 100) / 100;
      const info = { audioUrl: state.entry.audioUrl, perSec: 20, durationSec: peaksDuration, slots: generated.length };
      if (state.write) {
        const nextIndex = await readJson(peaksIndexPath, { version: 1, perSec: 20, episodes: {} });
        nextIndex.version = 1;
        nextIndex.perSec = 20;
        nextIndex.episodes = { ...(nextIndex.episodes ?? {}), [state.id]: info };
        await mkdir(path.dirname(peaksPath), { recursive: true });
        await writeFile(peaksPath, generated);
        await writeJson(peaksIndexPath, nextIndex);
      }
      state.peaksInfo = info;
      console.log(`  waveform: policzony (${generated.length} słupków)`);
    } catch (error) {
      console.log(`  waveform: błąd liczenia — ${error.message}`);
    }
  }
  state.peaksBuffer = peaksBuffer;
  state.peaksPerSec = peaksPerSec;
  state.peaksDuration = peaksDuration;
};

export const playerScale = async (state) => {
  if (state.playerScale !== null) return state.playerScale;
  await ensurePeaks(state);
  const spans = await loadSpans(state);
  state.duration = Number(state.episode.durationSec) || Number(state.peaksDuration) || null;
  state.playerScale = scaleOf({
    episode: { ...state.episode, durationSec: Number(state.episode.durationSec) || state.peaksDuration },
    peaksInfo: state.peaksBuffer && state.peaksDuration ? { durationSec: state.peaksDuration } : state.peaksInfo,
    spans,
  });
  return state.playerScale;
};

const audioFile = (state) =>
  path.join(state.root, '.cache/audio', `${state.id}-${createHash('sha1').update(state.entry.audioUrl).digest('hex').slice(0, 8)}.mp3`);

export const ensureAudio = async (state) => {
  const file = audioFile(state);
  try {
    if (statSync(file).size > 1_000_000) return file;
  } catch {
    // brak pliku w cache — pobieramy
  }
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${randomUUID()}`;
  try {
    await run('curl', ['-sSL', '--fail', '--max-time', '900', '-o', temp, state.entry.audioUrl], { timeout: 900_000 });
    await rename(temp, file);
    return file;
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw new Error(`nie udało się pobrać nagrania: ${error.message}`);
  }
};
