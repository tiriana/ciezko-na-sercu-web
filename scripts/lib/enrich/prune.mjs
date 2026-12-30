import { applyOverrides, mergeDuplicateTrack, nameSourceOf } from '../../../lib/overrides.mjs';
import { isTrackGap } from './gap.mjs';
import { isTrackOk, sameNamedTrack, trackCandidates, trackKey } from './tracks.mjs';

const removeUnrecognized = (state) => {
  const candidates = trackCandidates({ episode: state.episode, override: state.override, marks: state.marks });
  const removeEpisode = new Set();
  const removeOverride = new Set();
  for (const item of candidates) {
    if (
      !isTrackGap(item.track) ||
      item.track.contextMiss ||
      state.lookupErrors.has(trackKey(item.track)) ||
      isTrackOk(item.track, state.marks)
    )
      continue;
    const label = `${item.track.artist ?? ''} — ${item.track.title ?? ''}`.trim();
    console.log(`  usuń nierozpoznany ${Number(item.track.start).toFixed(2)}  ${label}`);
    if (item.source === 'episode') removeEpisode.add(item.track);
    else removeOverride.add(item.track);
  }
  state.episode.tracks = (state.episode.tracks ?? []).filter((track) => !removeEpisode.has(track));
  state.override.addTracks = (state.override.addTracks ?? []).filter((track) => !removeOverride.has(track));
};

const dedupeTracks = (state) => {
  const entries = [
    ...(state.episode.tracks ?? []).map((track) => ({ track, source: 'episode' })),
    ...(state.override.addTracks ?? []).map((track) => ({ track, source: 'override' })),
  ].sort((left, right) => Number(left.track.start) - Number(right.track.start));
  const effectiveTopics = [
    ...(applyOverrides(state.episode, state.override).topics ?? []).map((topic) => Number(topic.start)),
    ...(state.override.addTopics ?? []).map((topic) => Number(topic.start)),
  ].filter(Number.isFinite);
  const kept = [];
  const dedupeEpisode = new Set();
  const dedupeOverride = new Set();
  for (const item of entries) {
    const previous = kept.at(-1)?.track;
    if (!item.track.nameSource) {
      const source = nameSourceOf(item.track);
      if (source) item.track.nameSource = source;
    }
    const separatedByTopic =
      previous &&
      effectiveTopics.some((start) => start > Number(previous.start) + 0.001 && start < Number(item.track.start) - 0.001);
    if (previous && !separatedByTopic && sameNamedTrack(previous, item.track)) {
      if (isTrackOk(item.track, state.marks)) {
        kept.push(item);
        continue;
      }
      const label = `${item.track.artist ?? ''} — ${item.track.title ?? ''}`;
      mergeDuplicateTrack(previous, item.track);
      console.log(`  dedup: ${Number(item.track.start).toFixed(2)} ${label} → ${previous.artist ?? ''} — ${previous.title ?? ''}`);
      if (item.source === 'episode') dedupeEpisode.add(item.track);
      else dedupeOverride.add(item.track);
      continue;
    }
    kept.push(item);
  }
  state.episode.tracks = (state.episode.tracks ?? []).filter((track) => !dedupeEpisode.has(track));
  state.override.addTracks = (state.override.addTracks ?? []).filter((track) => !dedupeOverride.has(track));
};

export const runPrune = async (state) => {
  if (state.weakSearched) {
    state.artifacts.weakTracks = [];
    state.artifactDirty.weakTracks = true;
  }
  removeUnrecognized(state);
  dedupeTracks(state);
};
