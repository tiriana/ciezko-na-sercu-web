import { test } from 'node:test';
import assert from 'node:assert/strict';

import { weakTopicCandidates } from '../weak-topics.mjs';
import { isGap, isTopicGap, isTrackGap } from './gap.mjs';
import { collectRelabel } from './topic-work.mjs';
import { applyWeakResults, prepareWeakTasks } from './weak-topic-work.mjs';

test('luka w tekście obejmuje #TODO, Wejście N i pusty tekst', () => {
  assert.equal(isGap('#TODO - popraw'), true);
  assert.equal(isGap('Wejście 4'), true);
  assert.equal(isGap('   '), true);
  assert.equal(isGap('Zapowiedź płyty'), false);
});

test('utwór jest luką także z flagą unrecognized', () => {
  assert.equal(isTrackGap({ artist: 'A', title: 'B', unrecognized: true }), true);
  assert.equal(isTrackGap({ artist: '#TODO - wykonawca', title: 'B' }), true);
  assert.equal(isTrackGap({ artist: 'A', title: 'B' }), false);
  assert.equal(isTopicGap({ label: 'Wejście 1' }), true);
});

test('słabe wejście dostaje wpis z końcem luki, remove zapisuje odrzucenie, brak odpowiedzi zostaje', () => {
  const candidates = [
    { start: 300, from: 300, to: 600, gap: 300, label: 'TODO' },
    { start: 900, from: 900, to: 1100, gap: 200, label: 'TODO' },
    { start: 1300, from: 1300, to: 1500, gap: 200, label: 'TODO' },
  ];
  const transcript = {
    segments: [
      { start: 290, end: 320, text: 'mowa o płycie' },
      { start: 890, end: 920, text: 'ciągła mowa' },
      { start: 1290, end: 1320, text: 'mowa bez odpowiedzi' },
    ],
  };
  const state = {
    episode: { topics: [] },
    override: { addTopics: [] },
    artifacts: { weakTopics: candidates },
    artifactDirty: { weakTopics: false },
    weakTopicsDismissed: [],
  };
  const { tasks, noSpeech } = prepareWeakTasks({ weakCandidates: candidates, transcript });
  assert.equal(tasks.length, 3);
  assert.equal(noSpeech.length, 0);
  const results = {
    labels: new Map([[tasks[0].key, { label: 'Zapowiedź nowej płyty' }]]),
    removals: new Set([tasks[1].key]),
  };
  applyWeakResults({ state, tasks, noSpeech, results });
  assert.deepEqual(state.override.addTopics, [{ start: 300, end: 600, label: 'Zapowiedź nowej płyty' }]);
  assert.deepEqual(state.artifacts.weakTopics, [candidates[2]]);
  assert.deepEqual(state.weakTopicsDismissed, [{ from: 900, to: 1100 }]);
  assert.equal(state.artifactDirty.weakTopics, true);

  const episode = { tracks: [{ start: 800, durationSec: 100 }, { start: 1200, durationSec: 100 }], topics: [] };
  assert.deepEqual(
    weakTopicCandidates({ episode, override: {}, dismissed: state.weakTopicsDismissed }),
    []
  );
});

test('brak mowy w transkrypcie odrzuca lukę na stałe', () => {
  const candidate = { start: 300, from: 300, to: 600, gap: 300, label: 'TODO' };
  const state = {
    episode: { topics: [] },
    override: { addTopics: [] },
    artifacts: { weakTopics: [candidate] },
    artifactDirty: { weakTopics: false },
    weakTopicsDismissed: [],
  };
  const { tasks, noSpeech } = prepareWeakTasks({ weakCandidates: [candidate], transcript: { segments: [] } });
  applyWeakResults({ state, tasks, noSpeech, results: { labels: new Map(), removals: new Set() } });
  assert.deepEqual(state.override.addTopics, []);
  assert.deepEqual(state.artifacts.weakTopics, []);
  assert.deepEqual(state.weakTopicsDismissed, [{ from: 300, to: 600 }]);
});

test('etap etykiet pomija odcinek z ok i surowe opisy tylko z relabelRaw', () => {
  const raw = 'To jest bardzo długi surowy opis zdania z transkryptu, który kończy się kropką.';
  assert.deepEqual(collectRelabel({ episode: { topics: [{ label: raw }] }, override: {}, relabelRaw: false, frozen: false }), []);
  assert.equal(collectRelabel({ episode: { topics: [{ label: raw }] }, override: {}, relabelRaw: true, frozen: false }).length, 1);
  assert.deepEqual(collectRelabel({ episode: { topics: [{ label: '#TODO' }] }, override: {}, relabelRaw: false, frozen: true }), []);
});
