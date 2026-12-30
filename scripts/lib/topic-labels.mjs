import { askJson } from './llm.mjs';
import { batchPrompt, normalizeLabel, SPAN_CHARS, validate } from './topic-label-batch.mjs';

export { LABEL_MAX, normalizeLabel, usableLabel } from './topic-label-batch.mjs';

// Darmowy tier Groqa liczy 8000 tokenów/min — większa paczka od razu kończy się 429.
const BATCH_CHARS = 3200;
const BATCH_ITEMS = 5;
const round = (value) => Math.round(value * 100) / 100;
const stamp = (seconds) => {
  const total = Math.max(0, Math.round(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
};

export const isTodoLabel = (label) => /#TODO/i.test(String(label ?? ''));

export const needsLabel = (label) => {
  const text = String(label ?? '').trim();
  return !text || isTodoLabel(text) || /^Wejście \d+$/.test(text);
};
export const looksRaw = (label) => {
  const text = String(label ?? '').trim();
  return text.length > 70 || (/[.!?…]$/.test(text) && text.split(/\s+/).length > 14);
};
export const draftLabel = (label) =>
  String(label ?? '').replace(/#TODO[^\n]*/gi, ' ').replace(/\s+/g, ' ').trim();

const trackDescription = (track) => {
  const name = [track.artist, track.title].filter(Boolean).join(' — ');
  return `${name}${track.album ? ` (${track.album})` : ''}`;
};

export const neighborTracks = (tracks, topic) => {
  const start = Number(topic.start);
  const sorted = (tracks ?? [])
    .map((track) => ({ ...track, start: Number(track.start) }))
    .filter((track) => Number.isFinite(track.start) && (track.artist || track.title))
    .sort((left, right) => left.start - right.start);
  const previous = [...sorted].reverse().find((track) => track.start < start - 0.01) ?? null;
  const next = sorted.find((track) => track.start > start + 0.01) ?? null;
  return {
    previous: previous ? `[${stamp(previous.start)}] ${trackDescription(previous)}` : null,
    next: next ? `[${stamp(next.start)}] ${trackDescription(next)}` : null,
  };
};

export const topicSpan = (transcript, topic) => {
  const start = Number(topic.start);
  const end = Number(topic.end);
  const to = Number.isFinite(end) && end > start ? end : start + 120;
  const lines = [];
  let used = 0;
  for (const segment of transcript?.segments ?? []) {
    const text = String(segment.text ?? '').trim();
    if (!text || segment.end < start || segment.start > to) continue;
    const line = `[${stamp(segment.start)}] ${text}`;
    if (lines.length > 0 && used + line.length > SPAN_CHARS) break;
    lines.push(line);
    used += line.length + 1;
  }
  return {
    start,
    end: to,
    text: lines.map((line) => line.replace(/^\[[^\]]+\]\s*/, '')).join(' '),
    context: lines.join('\n'),
  };
};

const batches = (items) => {
  const result = [];
  let current = [];
  let used = 0;
  for (const item of items) {
    const size = item.span.context.length + (item.draft?.length ?? 0) + 220;
    if (current.length > 0 && (used + size > BATCH_CHARS || current.length >= BATCH_ITEMS)) {
      result.push(current);
      current = [];
      used = 0;
    }
    current.push(item);
    used += size;
  }
  if (current.length > 0) result.push(current);
  return result;
};

export const generateTopicLabels = async (options) => {
  const { episode, transcript, tasks, tracks = [], usedLabels = [], models = '', ask = askJson, pauseMs = 0, log = () => {} } = options;
  const forbidden = new Map();
  for (const label of usedLabels) {
    const key = normalizeLabel(label);
    if (key) forbidden.set(key, String(label).trim());
  }
  let pending = tasks
    .map((task) => ({
      ...task,
      start: round(Number(task.topic.start)),
      span: topicSpan(transcript, task.topic),
      neighbors: neighborTracks(tracks, task.topic),
      draft: needsLabel(task.current) ? draftLabel(task.current) : '',
    }))
    .filter((task) => Number.isFinite(task.start) && task.span.text);
  const labels = new Map();
  const failures = new Map();
  const removals = new Set();
  for (let round = 0; round < 2 && pending.length > 0; round += 1) {
    const retry = [];
    let call = 0;
    for (const batch of batches(pending)) {
      if (call > 0 && pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
      call += 1;
      let payload = {};
      try {
        const answer = await ask(batchPrompt(episode, batch, forbidden), {
          models,
          maxTokens: Math.max(1200, Math.min(3000, batch.length * 320)),
          temperature: 0.2,
        });
        payload = answer.data ?? {};
      } catch (error) {
        for (const item of batch) {
          failures.set(item.key, error.message);
          log(`${item.start}: błąd — ${error.message}`);
        }
        continue;
      }
      const result = validate(payload, batch, forbidden);
      for (const item of result.accepted) {
        if (item.remove) {
          removals.add(item.key);
          labels.delete(item.key);
        } else {
          labels.set(item.key, { label: item.label, evidence: item.evidence });
          removals.delete(item.key);
        }
        failures.delete(item.key);
      }
      for (const item of result.rejected) {
        failures.set(item.key, item.reason);
        log(`${item.start}: odrzucone — ${item.reason}`);
        retry.push(item);
      }
    }
    pending = retry;
  }
  return { labels, failures, removals };
};
