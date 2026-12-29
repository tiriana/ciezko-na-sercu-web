import { applyOverrides } from '../../lib/overrides.mjs';

export const WEAK_TOPIC_LABEL = '#TODO - sprawdź, czy tu jest mowa';

const round = (value) => Math.round(value * 100) / 100;

export const hasSpeechNear = (transcript, start, windowSec = 20) =>
  (transcript?.segments ?? []).some(
    (segment) =>
      String(segment.text ?? '').trim() !== '' && segment.end >= start - windowSec && segment.start <= start + windowSec
  );

const trackEnd = (track) => {
  const start = Number(track?.start);
  if (!Number.isFinite(start)) return null;
  const end = Number(track?.end);
  if (Number.isFinite(end) && end > start) return end;
  const duration = Number(track?.durationSec);
  return Number.isFinite(duration) && duration > 0 ? start + duration : null;
};

const rangeOf = (value) => {
  const from = Number(value?.from ?? value?.start);
  const rawTo = Number(value?.to ?? value?.end);
  if (!Number.isFinite(from)) return null;
  const to = Number.isFinite(rawTo) && rawTo > from ? rawTo : from + 0.01;
  return { from, to };
};

export const isDismissedGap = (dismissed, from, to) =>
  (dismissed ?? []).some((item) => {
    const range = rangeOf(item);
    return range !== null && range.from < to && range.to > from;
  });

export const addDismissedRange = (dismissed, marker) => {
  const next = rangeOf(marker);
  if (!next) return dismissed;
  if (isDismissedGap(dismissed, next.from, next.to)) return dismissed;
  return [...(dismissed ?? []), { from: round(next.from), to: round(next.to) }];
};

export const findWeakTopics = ({ tracks = [], topics = [], speech = [], minGapSec = 120, dismissed = [] } = {}) => {
  const sorted = tracks
    .map((track) => ({ start: Number(track.start), end: trackEnd(track) }))
    .filter((track) => Number.isFinite(track.start) && track.end !== null)
    .sort((left, right) => left.start - right.start);
  const topicStarts = topics.map((topic) => Number(topic.start)).filter(Number.isFinite);
  const found = [];
  for (let index = 0; index < sorted.length - 1; index += 1) {
    const previous = sorted[index];
    const next = sorted[index + 1];
    if (topicStarts.some((start) => start > previous.start + 0.01 && start < next.start - 0.01)) continue;
    const from = previous.end;
    const to = next.start;
    const gap = to - from;
    if (gap < minGapSec) continue;
    if (isDismissedGap(dismissed, from, to)) continue;
    const speechStart = speech
      .filter((span) => span.end > from && span.start < to)
      .map((span) => Math.max(from, Number(span.start)))
      .filter(Number.isFinite)
      .sort((left, right) => left - right)[0];
    found.push({
      start: round(speechStart ?? from),
      from: round(from),
      to: round(to),
      gap: round(gap),
      label: WEAK_TOPIC_LABEL,
    });
  }
  return found;
};

export const weakTopicCandidates = ({
  episode,
  override = {},
  spans = null,
  scale = 1,
  minGapSec = 120,
  dismissed = [],
} = {}) => {
  if (!episode) return [];
  const effective = applyOverrides(
    { ...episode, tracks: episode.tracks ?? [], topics: episode.topics ?? [] },
    override
  );
  const hiddenTopics = (override.topics ?? [])
    .filter((fix) => fix.hide)
    .map((fix) => ({ start: fix.start ?? fix.time }));
  return findWeakTopics({
    tracks: [...(effective?.tracks ?? []), ...(override.addTracks ?? [])],
    topics: [...(effective?.topics ?? []), ...(override.addTopics ?? []), ...hiddenTopics],
    speech: (spans?.spans ?? []).map((span) => ({ start: span.start * scale, end: span.end * scale })),
    minGapSec,
    dismissed,
  });
};
