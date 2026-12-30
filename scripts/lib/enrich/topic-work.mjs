import { isTodoLabel, looksRaw, needsLabel } from '../topic-labels.mjs';

export const currentLabel = (topic, kind) => (kind === 'newLabel' ? topic.newLabel : topic.label);

export const collectRelabel = ({ episode, override, relabelRaw, frozen }) => {
  const topics = episode.topics ?? [];
  const addedTopics = override?.addTopics ?? [];
  const labelFixes = (override?.topics ?? []).filter((fix) => fix.newLabel !== undefined);
  const entries = [
    ...topics.map((topic) => ({ topic, kind: 'episode' })),
    ...addedTopics.map((topic) => ({ topic, kind: 'added' })),
    ...labelFixes.map((topic) => ({ topic, kind: 'newLabel' })),
  ];
  return entries.filter(({ topic, kind }) => {
    const text = currentLabel(topic, kind);
    if (frozen) return isTodoLabel(text);
    if (kind === 'added') return needsLabel(text) || looksRaw(text);
    return needsLabel(text) || (relabelRaw && looksRaw(text));
  });
};
