import { generateTopicLabels } from '../topic-labels.mjs';
import { addDismissedRange, hasSpeechNear } from '../weak-topics.mjs';
import { round } from './io.mjs';
import { effectiveTracks } from './tracks.mjs';

export const prepareWeakTasks = ({ weakCandidates = [], transcript, log = () => {} }) => {
  const tasks = [];
  const noSpeech = [];
  for (const candidate of weakCandidates) {
    const start = Number(candidate.start);
    if (!Number.isFinite(start)) continue;
    if (!hasSpeechNear(transcript, start, 20)) {
      log(`   odrzucono słabe wejście ${start}: brak mowy w transkrypcie`);
      noSpeech.push(candidate);
      continue;
    }
    const end = Number(candidate.to ?? candidate.end ?? candidate.from);
    const topic = Number.isFinite(end) && end > start ? { start, end } : { start };
    tasks.push({ key: `weak:${start}`, topic, current: '', removable: true, candidate });
  }
  return { tasks, noSpeech };
};

const topicEnd = (candidate, start) => {
  const end = Number(candidate.to ?? candidate.end ?? candidate.from);
  return Number.isFinite(end) && end > start ? round(end) : undefined;
};

export const applyWeakResults = ({ state, tasks = [], noSpeech = [], results = {}, log = () => {} }) => {
  const { episode, override } = state;
  const weakRemaining = [];
  let weakChanged = false;
  if (!Array.isArray(state.weakTopicsDismissed)) state.weakTopicsDismissed = [];
  const dismiss = (candidate) => {
    state.weakTopicsDismissed = addDismissedRange(state.weakTopicsDismissed, candidate);
    weakChanged = true;
  };
  for (const candidate of noSpeech) dismiss(candidate);
  for (const task of tasks) {
    const start = Number(task.candidate.start);
    const key = task.key;
    if (results.removals?.has(key)) {
      log(`   - usunięto słabe wejście ${start}: brak osobnego wejścia`);
      dismiss(task.candidate);
      continue;
    }
    const label = results.labels?.get(key)?.label;
    if (!label) {
      weakRemaining.push(task.candidate);
      continue;
    }
    log(`   + wejście ${start}: ${label}`);
    weakChanged = true;
    const existing = [...(episode.topics ?? []), ...(override.addTopics ?? [])].some(
      (topic) => Math.abs(Number(topic.start) - start) <= 0.5
    );
    if (existing) continue;
    const end = topicEnd(task.candidate, start);
    const entry = { start: round(start), label, ...(end !== undefined ? { end } : {}) };
    override.addTopics = [...(override.addTopics ?? []), entry].sort(
      (left, right) => Number(left.start) - Number(right.start)
    );
  }
  if (weakChanged) {
    state.artifacts.weakTopics = weakRemaining;
    state.artifactDirty.weakTopics = true;
  }
  return weakChanged;
};

export const processWeakTopics = async ({ state, transcript, weakCandidates, generated, allCurrentLabels }) => {
  const { episode, override } = state;
  const { tasks, noSpeech } = prepareWeakTasks({ weakCandidates, transcript, log: console.log });
  const results = tasks.length > 0
    ? await generateTopicLabels({
        episode: state.entry,
        transcript,
        tasks,
        tracks: effectiveTracks(state.episode, state.override),
        usedLabels: [
          ...allCurrentLabels,
          ...(episode.topics ?? []).map((topic) => topic.label),
          ...(override.addTopics ?? []).map((topic) => topic.label),
          ...[...generated.labels.values()].map((item) => item.label),
        ],
        models: state.opts.model,
        log: (line) => console.log(`   etykieta ${line}`),
      })
    : { labels: new Map(), failures: new Map(), removals: new Set() };
  applyWeakResults({ state, tasks, noSpeech, results, log: console.log });
};
