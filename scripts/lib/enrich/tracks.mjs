import { applyOverrides, normalize } from '../../../lib/overrides.mjs';
import { reviewKeyOf } from '../markers.mjs';
import { isTrackGap } from './gap.mjs';

export const TODO_ARTIST = '#TODO - wykonawca';
export const TODO_TITLE = '#TODO - rozpoznaj piosenkę';

export const clean = (value) => normalize(value);

export const isTrackOk = (track, marks) => marks[reviewKeyOf('track', track)] === true;

export const sameNamedTrack = (left, right) => {
  const artist = clean(left?.artist);
  const title = clean(left?.title);
  return (
    artist !== '' &&
    title !== '' &&
    !artist.startsWith('#todo') &&
    !title.startsWith('#todo') &&
    artist === clean(right?.artist) &&
    title === clean(right?.title)
  );
};

export const trackCandidates = ({ episode, override, marks }) => {
  const effectiveBase = new Map((applyOverrides(episode, override).tracks ?? []).map((track) => [track._index, track]));
  return [
    ...(episode.tracks ?? [])
      .map((track, index) => ({ track, source: 'episode', effective: effectiveBase.get(index) }))
      .filter((item) => item.effective && isTrackGap(item.effective) && !isTrackOk(item.effective, marks)),
    ...(override.addTracks ?? [])
      .map((track) => ({ track, source: 'override', effective: track }))
      .filter((item) => isTrackGap(item.effective) && !isTrackOk(item.effective, marks)),
  ];
};

export const effectiveTracks = (episode, override) => [
  ...(applyOverrides(episode, override).tracks ?? []),
  ...(override.addTracks ?? []),
];

export const effectiveStarts = (episode, override) => {
  const effective = applyOverrides(episode, override);
  return [
    ...(effective?.tracks ?? []).map((track) => Number(track.start)),
    ...(effective?.topics ?? []).map((topic) => Number(topic.start)),
    ...(override.addTracks ?? []).map((track) => Number(track.start)),
    ...(override.addTopics ?? []).map((topic) => Number(topic.start)),
  ].filter(Number.isFinite);
};

export const trackEnd = (track, starts, duration) => {
  const start = Number(track.start);
  if (Number.isFinite(track.end) && track.end > start) return track.end;
  if (track.durationSec > 0) return start + Number(track.durationSec);
  const next = starts.filter((value) => value > start + 0.001).sort((a, b) => a - b)[0];
  if (next) return next;
  return Number.isFinite(duration) && duration > start ? duration : start + 180;
};

export const trackKey = (track) =>
  `${Number(track.start).toFixed(2)}|${track.artist ?? ''}|${track.title ?? ''}`;
