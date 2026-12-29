import path from 'node:path';

import { readJson, writeJson } from './io.mjs';

export const emptyOverride = () => ({
  version: 1,
  tracks: [],
  topics: [],
  addTracks: [],
  addTopics: [],
  credits: { rename: {} },
});

export const normalizeOverride = (value) => {
  const base = value ?? emptyOverride();
  return {
    ...base,
    version: base.version ?? 1,
    tracks: base.tracks ?? [],
    topics: base.topics ?? [],
    addTracks: base.addTracks ?? [],
    addTopics: base.addTopics ?? [],
    credits: base.credits ?? { rename: {} },
  };
};

export const createState = async ({ root, entry, opts, frozen }) => {
  const id = entry.id;
  const episodePath = path.join(root, 'data/episodes', `${id}.json`);
  const episode = await readJson(episodePath, null);
  if (!episode) return null;
  const overridePath = path.join(root, 'data/overrides', `${id}.json`);
  const rawOverride = await readJson(overridePath, null);
  const override = normalizeOverride(rawOverride);
  const reviewed = await readJson(path.join(root, 'data/reviewed.json'), { episodes: {} });
  const weakTopicsPath = path.join(root, 'data/artifacts', id, 'weak-topics.json');
  const weakTracksPath = path.join(root, 'data/artifacts', id, 'weak-tracks.json');
  const weakTopicsDoc = await readJson(weakTopicsPath, { version: 1, markers: [], dismissed: [] });
  const weakTopics = weakTopicsDoc.markers ?? [];
  const weakTopicsDismissed = Array.isArray(weakTopicsDoc.dismissed) ? weakTopicsDoc.dismissed : [];
  const weakTracksDoc = await readJson(weakTracksPath, { version: 1, markers: [], dismissed: [] });
  const weakTracks = weakTracksDoc.markers ?? [];
  const weakTracksDismissed = Array.isArray(weakTracksDoc.dismissed) ? weakTracksDoc.dismissed : [];
  return {
    root,
    entry,
    id,
    slug: entry.slug,
    date: entry.date,
    episodePath,
    overridePath,
    episode,
    override,
    overrideExists: rawOverride !== null,
    marks: reviewed.episodes?.[id] ?? {},
    frozen: frozen.has(id),
    opts,
    write: Boolean(opts.write),
    savedEpisode: JSON.stringify(episode),
    savedOverride: JSON.stringify(override),
    weakTopicsPath,
    weakTracksPath,
    playlistPath: path.join(root, 'data/artifacts', id, 'playlist.json'),
    artifacts: { weakTopics, weakTracks, playlist: null },
    weakTopicsDismissed,
    weakTracksDismissed,
    artifactDirty: { weakTopics: false, weakTracks: false, playlist: false },
    weakSearched: false,
    weakTrackCount: 0,
    playlistFetched: false,
    lookupErrors: new Set(),
    reviewedMoves: [],
    peaksLoaded: false,
    peaksInfo: null,
    peaksBuffer: null,
    peaksPerSec: 0,
    peaksDuration: null,
    spans: undefined,
    transcript: undefined,
    transcriptMissingLogged: false,
    playerScale: null,
    duration: null,
    candidatesCount: 0,
    shazamChecked: 0,
    written: [],
  };
};

const saveReviewedMoves = async (state) => {
  if (state.reviewedMoves.length === 0) return false;
  const reviewedPath = path.join(state.root, 'data/reviewed.json');
  const reviewed = await readJson(reviewedPath, { version: 1, episodes: {} });
  reviewed.episodes = reviewed.episodes ?? {};
  const marks = reviewed.episodes[state.id];
  let touched = false;
  for (const move of state.reviewedMoves) {
    if (!marks || move.from === move.to || !(move.from in marks)) continue;
    marks[move.to] = true;
    delete marks[move.from];
    touched = true;
  }
  state.reviewedMoves = [];
  if (!touched) return false;
  await writeJson(reviewedPath, reviewed);
  return true;
};

const saveEpisodeAndOverride = async (state, saved) => {
  const episodeNow = JSON.stringify(state.episode);
  if (episodeNow !== state.savedEpisode) {
    await writeJson(state.episodePath, state.episode);
    state.savedEpisode = episodeNow;
    saved.push('episode');
  }
  const overrideNow = JSON.stringify(state.override);
  const baseline = state.overrideExists ? state.savedOverride : JSON.stringify(emptyOverride());
  if (overrideNow !== baseline) {
    await writeJson(state.overridePath, state.override);
    state.savedOverride = overrideNow;
    state.overrideExists = true;
    saved.push('override');
  }
};

const artifactValue = (state, key) => {
  if (key === 'playlist') return state.artifacts.playlist;
  if (key === 'weakTopics') {
    return { version: 1, markers: state.artifacts.weakTopics, dismissed: state.weakTopicsDismissed ?? [] };
  }
  if (key === 'weakTracks') {
    return { version: 1, markers: state.artifacts.weakTracks, dismissed: state.weakTracksDismissed ?? [] };
  }
  return { version: 1, markers: state.artifacts[key] };
};

const saveArtifact = async (state, key, file) => {
  if (!state.artifactDirty[key]) return false;
  if (key === 'playlist' && !state.artifacts.playlist) return false;
  const value = artifactValue(state, key);
  if (!value) return false;
  await writeJson(file, value);
  state.artifactDirty[key] = false;
  return true;
};

export const flushState = async (state) => {
  if (!state.write) return [];
  const saved = [];
  if (await saveArtifact(state, 'weakTopics', state.weakTopicsPath)) saved.push('weak-topics');
  if (await saveArtifact(state, 'weakTracks', state.weakTracksPath)) saved.push('weak-tracks');
  if (await saveArtifact(state, 'playlist', state.playlistPath)) saved.push('playlist');
  if (await saveReviewedMoves(state)) saved.push('reviewed');
  await saveEpisodeAndOverride(state, saved);
  for (const name of saved) if (!state.written.includes(name)) state.written.push(name);
  return saved;
};

export const reloadState = async (state) => {
  const rawEpisode = await readJson(state.episodePath, null);
  if (rawEpisode) {
    state.episode = rawEpisode;
    state.savedEpisode = JSON.stringify(rawEpisode);
  }
  const rawOverride = await readJson(state.overridePath, null);
  if (rawOverride !== null) {
    state.override = normalizeOverride(rawOverride);
    state.overrideExists = true;
    state.savedOverride = JSON.stringify(state.override);
  }
};

export const hasChanges = (state) => {
  const overrideNow = JSON.stringify(state.override);
  const baseline = state.overrideExists ? state.savedOverride : JSON.stringify(emptyOverride());
  return (
    JSON.stringify(state.episode) !== state.savedEpisode ||
    overrideNow !== baseline ||
    state.artifactDirty.weakTopics ||
    state.artifactDirty.weakTracks ||
    state.artifactDirty.playlist ||
    state.reviewedMoves.length > 0 ||
    state.weakSearched ||
    state.playlistFetched
  );
};
