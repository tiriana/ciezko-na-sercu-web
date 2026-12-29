import type { Episode, Track } from './schema.ts';

// Tematy i cytaty mają tylko start, więc koniec wyprowadzamy: początek następnej pozycji
// w tej samej sekcji, a dla ostatniej — 30 s, żeby nie świeciła do końca audycji.
const SPAN_TAIL_SEC = 30;
// Kolejne wejścia bez utworu pomiędzy nimi to dla słuchacza jeden fragment programu.
const GROUP_MAX_GAP_SEC = 60;

export const spanEnd = (items: { start: number }[], index: number, durationSec: number | null) => {
  const next = items[index + 1];
  const end = next ? next.start : (items[index] as { start: number }).start + SPAN_TAIL_SEC;
  return durationSec ? Math.min(end, durationSec) : end;
};

export type TopicSpan = Episode['topics'][number] & { end: number };

export interface TrackBlock {
  kind: 'track';
  index: number;
  start: number;
  end: number;
  track: Track;
}

export interface GroupBlock {
  kind: 'group';
  start: number;
  end: number;
  topics: TopicSpan[];
}

export type TopicBlock = TopicSpan & { kind: 'topic' };
export type ProgramBlock = TrackBlock | GroupBlock | TopicBlock;

export interface ProgramMarker {
  time: number;
  kind: 'track' | 'topic';
  label: string;
}

export const buildProgram = (episode: Episode | undefined | null) => {
  const programStarts = [
    ...(episode?.tracks ?? []).map((track) => track.start),
    ...(episode?.topics ?? []).map((topic) => topic.start),
  ].sort((left, right) => left - right);

  // Długość liczymy zawsze do następnego znacznika — nie z zapisanego `end` ani
  // `durationSec`, bo te bywają nieaktualne po przesunięciu sąsiada.
  const nextStartOf = (start: number) => programStarts.find((candidate) => candidate > start + 0.001) ?? null;

  const topicSpans: TopicSpan[] = (episode?.topics ?? []).map((topic, index) => {
    const nextStart = nextStartOf(topic.start);
    const derived = spanEnd(episode?.topics ?? [], index, episode?.durationSec ?? null);
    const fallback = topic.end ?? derived;
    const end = nextStart ?? (episode?.durationSec ? Math.min(fallback, episode.durationSec) : fallback);
    return { ...topic, end: Math.max(end, topic.start) };
  });

  const items: (TrackBlock | (TopicSpan & { kind: 'topic' }))[] = [
    ...(episode?.tracks ?? []).map((track, index) => ({
      kind: 'track' as const,
      index: index + 1,
      start: track.start,
      end: nextStartOf(track.start) ?? track.end ?? track.start + track.durationSec,
      track,
    })),
    ...topicSpans.map((topic) => ({ kind: 'topic' as const, ...topic })),
  ].sort((left, right) => left.start - right.start || (left.kind === 'track' ? -1 : 1));

  const blocks: ProgramBlock[] = [];
  for (const item of items) {
    const previous = blocks[blocks.length - 1];
    const isTopicRun = item.kind === 'topic' && (previous?.kind === 'topic' || previous?.kind === 'group');
    const gap = isTopicRun ? item.start - (previous as TopicSpan & { kind: 'topic' }).end : Infinity;

    if (item.kind === 'topic' && previous?.kind === 'group' && gap <= GROUP_MAX_GAP_SEC) {
      previous.topics.push(item);
      previous.end = Math.max(previous.end, item.end);
      continue;
    }

    if (item.kind === 'topic' && previous?.kind === 'topic' && gap <= GROUP_MAX_GAP_SEC) {
      blocks.pop();
      blocks.push({ kind: 'group', start: previous.start, end: Math.max(previous.end, item.end), topics: [previous, item] });
      continue;
    }

    blocks.push(item);
  }

  const markers: ProgramMarker[] = blocks.map((block) => {
    if (block.kind === 'track') {
      return {
        time: block.start,
        kind: 'track',
        label: [block.track.artist, block.track.title].filter(Boolean).join(' — ') || 'utwór',
      };
    }
    return {
      time: block.start,
      kind: 'topic',
      label: block.kind === 'group' ? block.topics[0].label : block.label,
    };
  });

  return { topicSpans, blocks, markers };
};
