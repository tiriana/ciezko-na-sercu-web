import { normalize } from '../../lib/overrides.mjs';

const round = (value) => Math.round(value * 100) / 100;

export const reviewKeyOf = (kind, object) => {
  if (kind === 'topic') {
    const label = normalize(object.label);
    return label ? `p:${label}` : `p:${Number(object.start).toFixed(2)}`;
  }
  const name = [normalize(object.artist), normalize(object.title)].filter(Boolean).join('|');
  return name ? `t:${name}` : `t:${Number(object.start).toFixed(2)}`;
};

// Cisza w peaks to szum anteny, nie muzyka; próg bierzemy z dolnych 5% odcinka.
const activityThreshold = (peaks) => {
  const counts = new Array(256).fill(0);
  for (const value of peaks) counts[value] += 1;
  const target = peaks.length * 0.05;
  let sum = 0;
  let quiet = 0;
  for (let value = 0; value < 256; value += 1) {
    sum += counts[value];
    if (sum >= target) {
      quiet = value;
      break;
    }
  }
  return Math.max(40, quiet + 5);
};

const onsetBefore = (time, peaks, perSec, threshold, maxBackSec, minQuietFrames) => {
  const frame = Math.min(peaks.length - 1, Math.max(0, Math.floor(time * perSec)));
  if (peaks[frame] < threshold) return null;
  let quiet = 0;
  const floor = Math.max(0, frame - Math.ceil(maxBackSec * perSec));
  for (let index = frame; index >= floor; index -= 1) {
    if (peaks[index] < threshold) {
      quiet += 1;
      if (quiet >= minQuietFrames) return round((index + quiet) / perSec - 0.05);
    } else quiet = 0;
  }
  return null;
};

const onsetAfter = (time, peaks, perSec, threshold, maxForwardSec) => {
  const frame = Math.min(peaks.length - 1, Math.max(0, Math.floor(time * perSec)));
  const end = Math.min(peaks.length - 1, frame + Math.ceil(maxForwardSec * perSec));
  for (let index = frame + 1; index <= end; index += 1) {
    if (peaks[index] >= threshold) return round(index / perSec - 0.05);
  }
  return null;
};

const nearestSpeechStart = (time, speech, maxDistanceSec) => {
  let best = null;
  for (const span of speech) {
    if (Math.abs(span.start - time) > maxDistanceSec) continue;
    if (best === null || Math.abs(span.start - time) < Math.abs(best - time)) best = span.start;
  }
  return best;
};

const findTopicSnap = (time, options) => {
  const { speech, speechBlocks, peaks, perSec, threshold, skipBeforeSec, minTopicDeltaSec, topicBackSec, topicForwardSec, topicSpeechSearchSec, topicSpeechLeadSec } = options;
  if (time < skipBeforeSec) return null;
  const inside = speech.find((span) => span.start <= time && span.end >= time);
  const block = speechBlocks.find((span) => span.start <= time && span.end >= time);
  const useBlock = block && time - block.start <= Math.min(topicSpeechSearchSec, 14);
  const speechStart = useBlock ? block.start : inside ? inside.start : nearestSpeechStart(time, speech, topicSpeechSearchSec);
  if (speechStart !== null) {
    const candidate = round(speechStart + topicSpeechLeadSec);
    return Math.abs(candidate - time) >= minTopicDeltaSec ? candidate : null;
  }
  const frame = Math.min(peaks.length - 1, Math.max(0, Math.floor(time * perSec)));
  if (peaks[frame] >= threshold) {
    const candidate = onsetBefore(time, peaks, perSec, threshold, topicBackSec, 3);
    return candidate !== null && time - candidate >= minTopicDeltaSec ? candidate : null;
  }
  const candidate = onsetAfter(time, peaks, perSec, threshold, topicForwardSec);
  return candidate !== null && candidate - time >= minTopicDeltaSec ? candidate : null;
};

// Cicha końcówka zapowiedzi i wstęp utworu nie są ciszą w peaks, więc nie ma progu do
// wykrycia startu — ale gdy między poprzednim znacznikiem a tym jest tylko zapowiedź,
// muzyka zaczyna się zaraz po jej ostatnim słowie.
const musicAfterAnnouncement = (time, previous, { markerStarts, speechLeadSec, announcementGapSec }) => {
  if (!previous || time - previous.end > announcementGapSec) return null;
  const before = markerStarts.filter((start) => start < time - 0.01).at(-1);
  if (before === undefined || before > previous.start) return null;
  return round(previous.end + speechLeadSec);
};

const findTrackSnap = (time, options) => {
  const { speech, speechBlocks, peaks, perSec, threshold, skipBeforeSec, minTrackDeltaSec, speechLeadSec, trackBackSec, transcriptEnds, transcriptGuardSec, transcriptBlocks, markerStarts, maxForwardSec = 30, beforeSpeechSec = 0, trackForwardSec = 0 } = options;
  if (time < skipBeforeSec) return null;
  const inside =
    speechBlocks?.find((span) => span.start <= time && span.end >= time) ??
    speech.find((span) => span.start <= time && span.end >= time) ??
    (transcriptBlocks?.length ? transcriptBlocks.find((span) => span.start <= time && span.end >= time) : null);
  const upcoming =
    !inside && beforeSpeechSec > 0
      ? [...(speechBlocks ?? []), ...(transcriptBlocks ?? [])]
          .filter((span) => span.start > time && span.start - time <= beforeSpeechSec && span.end > time)
          .sort((left, right) => left.start - right.start)[0] ?? null
      : null;
  const speechTarget = inside ?? upcoming;
  if (speechTarget) {
    const candidate = round(speechTarget.end + speechLeadSec);
    if (candidate - time < minTrackDeltaSec) return null;
    const next = markerStarts.filter((start) => start > time + 0.01).sort((left, right) => left - right)[0];
    if (next !== undefined && candidate >= next) return null;
    return candidate;
  }
  if (transcriptEnds?.some((end) => Math.abs(end - time) <= transcriptGuardSec)) return null;
  const frame = Math.min(peaks.length - 1, Math.max(0, Math.floor(time * perSec)));
  if (peaks[frame] < threshold) {
    if (!(trackForwardSec > 0)) return null;
    const after = onsetAfter(time, peaks, perSec, threshold, trackForwardSec);
    if (after === null) return null;
    const next = markerStarts.filter((start) => start > time + 0.01).sort((left, right) => left - right)[0];
    if (next !== undefined && after >= next) return null;
    return after - time >= minTrackDeltaSec ? after : null;
  }
  const previous = speech.filter((span) => span.end <= time).sort((left, right) => right.end - left.end)[0];
  const onset = onsetBefore(time, peaks, perSec, threshold, trackBackSec, 5);
  const candidate = onset ?? musicAfterAnnouncement(time, previous, options);
  if (candidate === null || (previous && candidate < previous.end - 0.1)) return null;
  return time - candidate >= minTrackDeltaSec ? candidate : null;
};

export function snapMarkers({
  tracks = [],
  topics = [],
  speech = [],
  transcript = [],
  peaks,
  perSec,
  scale = 1,
  marks = {},
  protectedTracks = new Set(),
  protectedTopics = new Set(),
  skipBeforeSec = 30,
  minTopicDeltaSec = 0.3,
  minTrackDeltaSec = 0.5,
  speechLeadSec = 0.15,
  speechBlockGapSec = 1.5,
  topicBackSec = 8,
  topicForwardSec = 0.5,
  topicSpeechSearchSec = 30,
  topicSpeechLeadSec = -0.25,
  trackBackSec = 10,
  trackForwardSec = 0,
  beforeSpeechSec = 0,
  announcementGapSec = 25,
  transcriptGuardSec = 0.4,
}) {
  if (!peaks?.length || !(perSec > 0)) return [];
  const threshold = activityThreshold(peaks);
  const scaledSpeech = speech
    .map((span) => ({ start: round(span.start * scale), end: round(span.end * scale) }))
    .sort((left, right) => left.start - right.start);
  const speechBlocks = [];
  for (const span of scaledSpeech) {
    const last = speechBlocks.at(-1);
    if (last && span.start - last.end <= speechBlockGapSec) last.end = Math.max(last.end, span.end);
    else speechBlocks.push({ ...span });
  }
  const scaledTranscript = transcript
    .map((segment) => ({ start: round(segment.start * scale), end: round(segment.end * scale) }))
    .filter((segment) => Number.isFinite(segment.start) && Number.isFinite(segment.end))
    .sort((left, right) => left.start - right.start);
  const durations = scaledTranscript.map((segment) => segment.end - segment.start).sort((left, right) => left - right);
  const wordLevel = durations.length > 0 && durations[Math.floor(durations.length / 2)] <= 2.5;
  const transcriptBlocks = [];
  if (wordLevel) {
    for (const segment of scaledTranscript) {
      const last = transcriptBlocks.at(-1);
      if (last && segment.start - last.end <= 0.75) last.end = Math.max(last.end, segment.end);
      else transcriptBlocks.push({ ...segment });
    }
  }
  const options = {
    speech: scaledSpeech,
    speechBlocks,
    transcriptEnds: wordLevel ? scaledTranscript.map((segment) => segment.end) : [],
    transcriptBlocks,
    transcriptGuardSec,
    peaks,
    perSec,
    threshold,
    skipBeforeSec,
    minTopicDeltaSec,
    minTrackDeltaSec,
    speechLeadSec,
    topicBackSec,
    topicForwardSec,
    topicSpeechSearchSec,
    topicSpeechLeadSec,
    trackBackSec,
    trackForwardSec,
    beforeSpeechSec,
    announcementGapSec,
    markerStarts: [...tracks.map((track) => track.start), ...topics.map((topic) => topic.start)].sort((left, right) => left - right),
  };
  const moves = [];

  for (const topic of topics) {
    if (topic._baseIndex === undefined || protectedTopics.has(topic._baseIndex)) continue;
    if (marks[reviewKeyOf('topic', topic)]) continue;
    const to = findTopicSnap(topic.start, options);
    if (to === null || to === topic.start) continue;
    moves.push({ kind: 'topic', baseIndex: topic._baseIndex, key: reviewKeyOf('topic', topic), from: topic.start, to, delta: round(to - topic.start), label: topic.label });
  }

  for (const track of tracks) {
    if (track._index === undefined || protectedTracks.has(track._index)) continue;
    if (marks[reviewKeyOf('track', track)]) continue;
    const to = findTrackSnap(track.start, options);
    if (to === null || to === track.start) continue;
    moves.push({ kind: 'track', baseIndex: track._index, key: reviewKeyOf('track', track), from: track.start, to, delta: round(to - track.start), label: [track.artist, track.title].filter(Boolean).join(' — ') });
  }

  return moves.sort((left, right) => left.from - right.from);
}
