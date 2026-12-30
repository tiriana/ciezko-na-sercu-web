import { existsSync } from 'node:fs';
import path from 'node:path';

import { applyOverrides } from '../../../lib/overrides.mjs';
import { isTechnicalTitle } from '../../../site/src/lib/titles.ts';
import { reviewKeyOf } from '../markers.mjs';
import { scaleOf } from '../timeline.mjs';
import { weakTopicCandidates } from '../weak-topics.mjs';
import { isTopicGap, isTrackGap } from './gap.mjs';
import { readJson } from './io.mjs';
import { normalizeOverride } from './state.mjs';
import { collectRelabel } from './topic-work.mjs';

export const isFullyOk = ({ episode, override, marks }) => {
  const effective = applyOverrides(episode, override);
  const markers = [
    ...(effective?.tracks ?? []).map((track) => reviewKeyOf('track', track)),
    ...(override.addTracks ?? []).map((track) => reviewKeyOf('track', track)),
    ...(effective?.topics ?? []).map((topic) => reviewKeyOf('topic', topic)),
    ...(override.addTopics ?? []).map((topic) => reviewKeyOf('topic', topic)),
  ];
  return markers.length > 0 && markers.every((key) => marks[key] === true);
};

const hasBrokenTrack = (episode, override) => {
  const fixes = new Map();
  for (const fix of override.tracks ?? []) {
    if (fix.start === undefined || !fix.newTitle) continue;
    fixes.set(Math.round(Number(fix.start) * 100), fix.newTitle);
  }
  const tracks = [...(episode.tracks ?? []), ...(override.addTracks ?? [])];
  return tracks.some((track) => {
    if (track.contextMiss) return false;
    if (track.unrecognized) return true;
    const fixed = fixes.get(Math.round(Number(track.start) * 100));
    return isTrackGap({ ...track, title: fixed ?? track.title });
  });
};

const hasBrokenTopic = (episode, override) => {
  const topics = [
    ...(episode.topics ?? []),
    ...(override.addTopics ?? []),
    ...(override.topics ?? []).filter((fix) => fix.newLabel !== undefined).map((fix) => ({ label: fix.newLabel })),
  ];
  return topics.some((topic) => isTopicGap(topic));
};

const readArtifact = async (root, id, file) => {
  const doc = await readJson(path.join(root, 'data/artifacts', id, file), { markers: [], dismissed: [] });
  return { markers: doc.markers ?? [], dismissed: doc.dismissed ?? [] };
};

const detectWeakTopics = async ({ root, entry, episode, override, peaksIndex, opts }) => {
  if (!existsSync(path.join(root, 'data/transcripts', `${entry.id}.json`))) return false;
  const spans = await readJson(path.join(root, 'data/artifacts', entry.id, 'speech-spans.json'), null);
  const weakDoc = await readArtifact(root, entry.id, 'weak-topics.json');
  const scale = scaleOf({ episode, peaksInfo: peaksIndex.episodes?.[entry.id], spans });
  return (
    weakTopicCandidates({
      episode,
      override,
      spans,
      scale,
      minSpeechSec: opts.minSpeechSec ?? 25,
      dismissed: weakDoc.dismissed,
    }).length > 0
  );
};

const loadEpisode = async (root, id) => {
  const episode = await readJson(path.join(root, 'data/episodes', `${id}.json`), null);
  if (!episode) return null;
  const rawOverride = await readJson(path.join(root, 'data/overrides', `${id}.json`), null);
  return { episode, override: normalizeOverride(rawOverride) };
};

const loadReviewed = async (root) => {
  const doc = await readJson(path.join(root, 'data/reviewed.json'), { episodes: {} });
  return doc.episodes ?? {};
};

const loadTitles = async (root) => {
  const doc = await readJson(path.join(root, 'data/titles.json'), { titles: {} });
  return doc.titles ?? {};
};

export const pendingTargets = async ({ root, catalog, frozen, opts }) => {
  const titles = await loadTitles(root);
  const peaksIndex = await readJson(path.join(root, 'data/peaks/index.json'), { episodes: {} });
  const selected = [];
  for (const entry of catalog.episodes ?? []) {
    const isFrozen = frozen.has(entry.id);
    const loaded = await loadEpisode(root, entry.id);
    if (!loaded) continue;
    const { episode, override } = loaded;
    const relabel = collectRelabel({ episode, override, relabelRaw: Boolean(opts.relabelRaw), frozen: isFrozen });
    if (isFrozen && !opts.includePartial) {
      if (relabel.length > 0) selected.push(entry);
      continue;
    }
    if (opts.force) {
      selected.push(entry);
      continue;
    }
    const weakTopics = await readArtifact(root, entry.id, 'weak-topics.json');
    const artifact = weakTopics.markers.length > 0;
    const work =
      hasBrokenTrack(episode, override) ||
      hasBrokenTopic(episode, override) ||
      !episode.summary ||
      !(episode.credits ?? []).length ||
      (!titles[entry.id] && isTechnicalTitle(entry.title)) ||
      relabel.length > 0;
    const weakWork =
      !frozen.has(entry.id) && (await detectWeakTopics({ root, entry, episode, override, peaksIndex, opts }));
    if (artifact || work || weakWork) selected.push(entry);
  }
  return selected;
};

export const allNotOkTargets = async ({ root, catalog }) => {
  const reviewed = await loadReviewed(root);
  const selected = [];
  for (const entry of catalog.episodes ?? []) {
    const loaded = await loadEpisode(root, entry.id);
    if (!loaded) continue;
    if (!isFullyOk({ ...loaded, marks: reviewed[entry.id] ?? {} })) selected.push(entry);
  }
  return selected;
};

export const nonFrozenTargets = ({ catalog, frozen }) =>
  (catalog.episodes ?? [])
    .filter((entry) => !frozen.has(entry.id))
    .sort(
      (left, right) =>
        String(left.date ?? '').localeCompare(String(right.date ?? '')) || left.id.localeCompare(right.id)
    );

export const rotationSlice = (entries, size, dayIndex = Math.floor(Date.now() / 86_400_000)) => {
  const count = Math.max(0, Number(size) || 0);
  if (count === 0 || entries.length === 0) return [];
  const start = ((dayIndex * count) % entries.length + entries.length) % entries.length;
  return Array.from({ length: Math.min(count, entries.length) }, (_, offset) => entries[(start + offset) % entries.length]);
};

export const rotationTargets = ({ catalog, frozen, size, dayIndex }) =>
  rotationSlice(nonFrozenTargets({ catalog, frozen }), size, dayIndex);

export const stateIsFullyOk = (state) => isFullyOk({ episode: state.episode, override: state.override, marks: state.marks });
