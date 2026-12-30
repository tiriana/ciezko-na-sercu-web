import path from 'node:path';

import { scaleOf } from '../timeline.mjs';
import { readJson } from './io.mjs';
import { loadSpans } from './media.mjs';

export const getRawTranscript = async (state) => {
  if (state.rawTranscript !== undefined) return state.rawTranscript;
  state.rawTranscript = await readJson(path.join(state.root, 'data/transcripts', `${state.id}.json`), null);
  return state.rawTranscript;
};

export const getTranscript = async (state) => {
  if (state.transcript !== undefined) return state.transcript;
  const raw = await getRawTranscript(state);
  if (!raw) {
    state.transcript = null;
    return null;
  }
  const spans = await loadSpans(state);
  const peaksInfo = (await readJson(path.join(state.root, 'data/peaks/index.json'), null))?.episodes?.[state.id];
  const scale = scaleOf({ episode: state.episode, peaksInfo, spans });
  state.transcript = scale === 1
    ? raw
    : {
        ...raw,
        segments: (raw.segments ?? []).map((segment) => ({
          ...segment,
          start: segment.start * scale,
          end: segment.end * scale,
        })),
      };
  return state.transcript;
};

export const transcriptFor = async (state) => {
  const transcript = await getTranscript(state);
  if (!transcript && !state.transcriptMissingLogged) {
    console.log(`— ${state.slug}: brak transkryptu`);
    state.transcriptMissingLogged = true;
  }
  return transcript;
};
