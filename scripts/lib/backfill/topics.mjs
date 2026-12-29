import { generateTopicLabels, needsLabel, normalizeLabel } from '../topic-labels.mjs';
import { hasSpeechNear } from '../weak-topics.mjs';
import { round } from './io.mjs';
import { collectRelabel, currentLabel } from './topic-work.mjs';
import { transcriptFor } from './transcript-state.mjs';

const buildTakenLabels = (state, relabel) => {
  const { episode, override } = state;
  const relabelSet = new Set(relabel.map((item) => item.topic));
  const topics = episode.topics ?? [];
  const addedTopics = override.addTopics ?? [];
  const labelFixes = (override.topics ?? []).filter((fix) => fix.newLabel !== undefined);
  const allCurrentLabels = [
    ...topics.map((topic) => topic.label),
    ...addedTopics.map((topic) => topic.label),
    ...labelFixes.map((topic) => topic.newLabel),
  ].filter((label) => String(label ?? '').trim());
  const labelCounts = new Map();
  for (const label of allCurrentLabels) {
    const key = normalizeLabel(label);
    const entry = labelCounts.get(key);
    if (entry) entry.count += 1;
    else labelCounts.set(key, { label, count: 1 });
  }
  const takenLabels = [
    ...topics.filter((topic) => !relabelSet.has(topic)).map((topic) => topic.label),
    ...addedTopics.filter((topic) => !relabelSet.has(topic)).map((topic) => topic.label),
    ...labelFixes.filter((topic) => !relabelSet.has(topic)).map((topic) => topic.newLabel),
    ...[...labelCounts.values()].filter((entry) => entry.count > 1).map((entry) => entry.label),
  ];
  return { allCurrentLabels, takenLabels };
};

const relabelTopics = async (state, transcript, relabel, allCurrentLabels, takenLabels) => {
  const labelTasks = relabel.map(({ topic, kind }, index) => ({
    key: `${kind}:${index}`,
    topic,
    current: currentLabel(topic, kind),
  }));
  const generated = labelTasks.length > 0
    ? await generateTopicLabels({
        episode: state.entry,
        transcript,
        tasks: labelTasks,
        usedLabels: takenLabels,
        models: state.opts.model,
        log: (line) => console.log(`   etykieta ${line}`),
      })
    : { labels: new Map(), failures: new Map() };
  const usedGenerated = new Set(
    [...takenLabels, ...[...generated.labels.values()].map((item) => item.label)].map(normalizeLabel)
  );
  let fallbackSeq = 0;
  const fallbackLabel = () => {
    let label;
    do {
      fallbackSeq += 1;
      label = `Wejście ${fallbackSeq}`;
    } while (usedGenerated.has(normalizeLabel(label)));
    usedGenerated.add(normalizeLabel(label));
    return label;
  };
  const changed = [];
  for (const [index, { topic, kind }] of relabel.entries()) {
    const current = currentLabel(topic, kind);
    let label = generated.labels.get(`${kind}:${index}`)?.label ?? null;
    if (!label && kind !== 'newLabel' && needsLabel(current)) {
      label = fallbackLabel();
    }
    if (!label || label === current) continue;
    changed.push(`${topic.start}: ${label}`);
    if (!/^#TODO - wygeneruj opis znacznika$/i.test(String(current).trim())) {
      state.reviewedMoves.push({ from: `p:${normalizeLabel(current)}`, to: `p:${normalizeLabel(label)}` });
    }
    if (kind === 'newLabel') topic.newLabel = label;
    else topic.label = label;
  }
  for (const line of changed) console.log(`   ${line}`);
  return { generated, allCurrentLabels };
};

const processWeakTopics = async (state, transcript, weakCandidates, generated, allCurrentLabels) => {
  const { episode, override } = state;
  const weakRemaining = [];
  let weakChanged = false;
  const weakTasks = [];
  for (const candidate of weakCandidates) {
    const start = Number(candidate.start);
    if (!Number.isFinite(start)) continue;
    if (!hasSpeechNear(transcript, start, 20)) {
      console.log(`   odrzucono słabe wejście ${start}: brak mowy w transkrypcie`);
      weakChanged = true;
      continue;
    }
    weakTasks.push({ key: `weak:${start}`, topic: { start, end: candidate.end }, current: '', candidate });
  }
  const weakLabels = weakTasks.length > 0
    ? await generateTopicLabels({
        episode: state.entry,
        transcript,
        tasks: weakTasks,
        usedLabels: [
          ...allCurrentLabels,
          ...(episode.topics ?? []).map((topic) => topic.label),
          ...(override.addTopics ?? []).map((topic) => topic.label),
          ...[...generated.labels.values()].map((item) => item.label),
        ],
        models: state.opts.model,
        log: (line) => console.log(`   etykieta ${line}`),
      })
    : { labels: new Map(), failures: new Map() };
  for (const { key, candidate } of weakTasks) {
    const start = Number(candidate.start);
    const label = weakLabels.labels.get(key)?.label ?? null;
    if (!label) {
      weakRemaining.push(candidate);
      continue;
    }
    console.log(`   + wejście ${start}: ${label}`);
    weakChanged = true;
    const existing = [...(episode.topics ?? []), ...(override.addTopics ?? [])].some(
      (topic) => Math.abs(Number(topic.start) - start) <= 0.5
    );
    if (existing) continue;
    override.addTopics = [...(override.addTopics ?? []), { start: round(start), label }].sort(
      (left, right) => Number(left.start) - Number(right.start)
    );
  }
  if (weakChanged) {
    state.artifacts.weakTopics = weakRemaining;
    state.artifactDirty.weakTopics = true;
  }
};

export const runTopics = async (state) => {
  const relabel = collectRelabel({
    episode: state.episode,
    override: state.override,
    relabelRaw: Boolean(state.opts.relabelRaw),
    frozen: state.frozen,
  });
  const weakCandidates = state.artifacts.weakTopics ?? [];
  const weakPending = weakCandidates.length > 0 && !state.frozen;
  if (relabel.length === 0 && !weakPending) return;
  const transcript = await transcriptFor(state);
  if (!transcript) return;
  const { allCurrentLabels, takenLabels } = buildTakenLabels(state, relabel);
  const { generated } = await relabelTopics(state, transcript, relabel, allCurrentLabels, takenLabels);
  if (weakPending) await processWeakTopics(state, transcript, weakCandidates, generated, allCurrentLabels);
};
