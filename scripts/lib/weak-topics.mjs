import { applyOverrides } from '../../lib/overrides.mjs';
import { isDismissedGap } from './weak-dismissed.mjs';

export { addDismissedRange, isDismissedGap } from './weak-dismissed.mjs';

export const WEAK_TOPIC_LABEL = '#TODO - sprawdź, czy tu jest mowa';

export const MIN_TOPIC_SPEECH_SEC = 25;

const round = (value) => Math.round(value * 100) / 100;

export const hasSpeechNear = (transcript, start, windowSec = 20) =>
  (transcript?.segments ?? []).some(
    (segment) =>
      String(segment.text ?? '').trim() !== '' && segment.end >= start - windowSec && segment.start <= start + windowSec
  );

const trackStart = (track) => Number(track?.start);

const speechGroups = (speech, gapSec) => {
  const spans = speech
    .map((span) => ({ start: Number(span?.start), end: Number(span?.end) }))
    .filter((span) => Number.isFinite(span.start) && Number.isFinite(span.end) && span.end > span.start)
    .sort((left, right) => left.start - right.start);
  const groups = [];
  for (const span of spans) {
    const last = groups.at(-1);
    if (last && span.start - last.end <= gapSec) last.end = Math.max(last.end, span.end);
    else groups.push({ ...span });
  }
  return groups;
};

// Fragment wejścia bez zapisanego końca biegnie do następnego znacznika (utworu albo wejścia).
const topicIntervals = ({ tracks = [], topics = [] }) => {
  const markers = [
    ...topics.map((topic) => Number(topic?.start ?? topic?.time)),
    ...tracks.map(trackStart),
  ]
    .filter(Number.isFinite)
    .sort((left, right) => left - right);
  return topics
    .map((topic) => {
      const start = Number(topic?.start ?? topic?.time);
      if (!Number.isFinite(start)) return null;
      const explicitEnd = Number(topic?.end);
      const end =
        Number.isFinite(explicitEnd) && explicitEnd > start
          ? explicitEnd
          : markers.find((marker) => marker > start + 0.001) ?? start;
      return { start, end };
    })
    .filter(Boolean);
};

const subtractCovered = (group, covered) => {
  let pieces = [group];
  for (const interval of covered) {
    const next = [];
    for (const piece of pieces) {
      if (interval.end <= piece.start || interval.start >= piece.end) {
        next.push(piece);
        continue;
      }
      if (interval.start > piece.start) next.push({ start: piece.start, end: interval.start });
      if (interval.end < piece.end) next.push({ start: interval.end, end: piece.end });
    }
    pieces = next;
  }
  return pieces;
};

/** Bloki mowy w skali odtwarzacza, których nie przykrywa żadne istniejące wejście. */
export const speechTopicRanges = ({
  tracks = [],
  topics = [],
  speech = [],
  minSpeechSec = MIN_TOPIC_SPEECH_SEC,
  speechGapSec = 25,
} = {}) => {
  const covered = topicIntervals({ tracks, topics });
  const ranges = [];
  for (const group of speechGroups(speech, speechGapSec)) {
    for (const piece of subtractCovered(group, covered)) {
      if (piece.end - piece.start >= minSpeechSec) {
        ranges.push({ start: round(piece.start), end: round(piece.end) });
      }
    }
  }
  return ranges.sort((left, right) => left.start - right.start);
};

export const findWeakTopics = ({
  tracks = [],
  topics = [],
  speech = [],
  minSpeechSec = MIN_TOPIC_SPEECH_SEC,
  speechGapSec = 25,
  dismissed = [],
} = {}) =>
  speechTopicRanges({ tracks, topics, speech, minSpeechSec, speechGapSec })
    .filter((range) => !isDismissedGap(dismissed, range.start, range.end))
    .map((range) => ({
      start: range.start,
      from: range.start,
      to: range.end,
      gap: round(range.end - range.start),
      label: WEAK_TOPIC_LABEL,
    }));

export const weakTopicCandidates = ({
  episode,
  override = {},
  spans = null,
  scale = 1,
  minSpeechSec = MIN_TOPIC_SPEECH_SEC,
  speechGapSec = 25,
  dismissed = [],
} = {}) => {
  if (!episode) return [];
  const effective = applyOverrides(
    { ...episode, tracks: episode.tracks ?? [], topics: episode.topics ?? [] },
    override
  );
  const hiddenTopics = (override.topics ?? [])
    .filter((fix) => fix.hide)
    .map((fix) => ({ start: fix.start ?? fix.time, end: fix.end }));
  return findWeakTopics({
    tracks: [...(effective?.tracks ?? []), ...(override.addTracks ?? [])],
    topics: [...(effective?.topics ?? []), ...(override.addTopics ?? []), ...hiddenTopics],
    speech: (spans?.spans ?? []).map((span) => ({ start: span.start * scale, end: span.end * scale })),
    minSpeechSec,
    speechGapSec,
    dismissed,
  });
};
