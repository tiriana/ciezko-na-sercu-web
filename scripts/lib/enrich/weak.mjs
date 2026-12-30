import { existsSync } from 'node:fs';
import path from 'node:path';

import { findWeakTracks } from '../weak-tracks.mjs';
import { weakTopicCandidates } from '../weak-topics.mjs';
import { round } from './io.mjs';
import { ensurePeaks, loadSpans, playerScale } from './media.mjs';
import { effectiveStarts, TODO_ARTIST, TODO_TITLE } from './tracks.mjs';

const addWeakTracks = async (state, weak) => {
  const duration = state.duration;
  const knownStarts = effectiveStarts(state.episode, state.override).sort((a, b) => a - b);
  const weakStarts = weak.map((marker) => marker.start);
  const allStarts = [...knownStarts, ...weakStarts];
  for (const marker of weak) {
    const next = allStarts.filter((value) => value > marker.start + 0.001).sort((a, b) => a - b)[0];
    const requested = next ? next - marker.start : 180;
    const durationSec = Math.max(0, Math.min(requested, duration ? duration - marker.start : requested));
    state.override.addTracks.push({
      artist: TODO_ARTIST,
      title: TODO_TITLE,
      album: '',
      start: marker.start,
      durationSec: round(durationSec),
      unrecognized: true,
    });
    console.log(`  + utwór #TODO ${marker.start.toFixed(2)}`);
  }
  state.override.addTracks.sort((left, right) => Number(left.start) - Number(right.start));
};

const detectWeakTracks = async (state) => {
  const spans = await loadSpans(state);
  const scale = await playerScale(state);
  if (!spans || !state.peaksBuffer) {
    console.log('  słabe utwory: pominięte — brak bloków mowy albo waveformu');
    return;
  }
  const weak = findWeakTracks({
    peaks: state.peaksBuffer,
    speech: (spans.spans ?? []).map((span) => ({ start: span.start * scale, end: span.end * scale })),
    starts: effectiveStarts(state.episode, state.override),
    perSec: state.peaksPerSec,
    dismissed: state.weakTracksDismissed ?? [],
  });
  state.weakSearched = true;
  state.weakTrackCount = weak.length;
  console.log(`  słabe utwory: ${weak.length}`);
  await addWeakTracks(state, weak);
  const previous = state.artifacts.weakTracks ?? [];
  state.artifacts.weakTracks = weak;
  if (JSON.stringify(previous) !== JSON.stringify(weak)) state.artifactDirty.weakTracks = true;
};

const detectWeakTopics = async (state) => {
  if (state.frozen) return;
  if (!existsSync(path.join(state.root, 'data/transcripts', `${state.id}.json`))) {
    console.log('  słabe wejścia: pominięte — brak transkryptu');
    return;
  }
  const spans = await loadSpans(state);
  const scale = await playerScale(state);
  const markers = weakTopicCandidates({
    episode: state.episode,
    override: state.override,
    spans,
    scale,
    minSpeechSec: state.opts.minSpeechSec,
    dismissed: state.weakTopicsDismissed ?? [],
  });
  const previous = state.artifacts.weakTopics ?? [];
  state.artifacts.weakTopics = markers;
  if (JSON.stringify(previous) !== JSON.stringify(markers)) state.artifactDirty.weakTopics = true;
  console.log(`  słabe wejścia: ${markers.length}`);
};

export const runWeak = async (state) => {
  await ensurePeaks(state);
  await detectWeakTracks(state);
  await detectWeakTopics(state);
};
