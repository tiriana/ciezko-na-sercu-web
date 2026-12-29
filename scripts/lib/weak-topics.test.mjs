import { test } from 'node:test';
import assert from 'node:assert/strict';

import { findWeakTopics, hasSpeechNear, WEAK_TOPIC_LABEL } from './weak-topics.mjs';

test('dwa utwory bez wejścia i długa luka dają słabe wejście', () => {
  const found = findWeakTopics({
    tracks: [
      { start: 100, durationSec: 200 },
      { start: 600, durationSec: 180 },
    ],
  });
  assert.deepEqual(found, [
    { start: 300, from: 300, to: 600, gap: 300, label: WEAK_TOPIC_LABEL },
  ]);
});

test('wejście między utworami wyłącza parę z heurystyki', () => {
  const found = findWeakTopics({
    tracks: [
      { start: 100, durationSec: 200 },
      { start: 600, durationSec: 180 },
    ],
    topics: [{ start: 320, label: 'Zapowiedź' }],
  });
  assert.deepEqual(found, []);
});

test('krótka luka nie jest kandydatem', () => {
  const found = findWeakTopics({
    tracks: [
      { start: 100, durationSec: 200 },
      { start: 350, durationSec: 180 },
    ],
  });
  assert.deepEqual(found, []);
});

test('start kandydata trafia na początek pierwszego bloku mowy w luce', () => {
  const found = findWeakTopics({
    tracks: [
      { start: 100, durationSec: 200 },
      { start: 700, durationSec: 180 },
    ],
    speech: [
      { start: 260, end: 280 },
      { start: 340.26, end: 380 },
      { start: 500, end: 520 },
    ],
  });
  assert.equal(found[0].start, 340.26);
});

test('używa końca utworu z end zamiast durationSec i respektuje próg', () => {
  const tracks = [
    { start: 10, durationSec: 50, end: 90 },
    { start: 250, durationSec: 100 },
  ];
  const found = findWeakTopics({ tracks, minGapSec: 161 });
  assert.deepEqual(found, []);
  assert.equal(findWeakTopics({ tracks, minGapSec: 160 }).length, 1);
});

test('mowę potwierdza tylko niepusty segment w oknie wokół czasu', () => {
  const transcript = {
    segments: [
      { start: 100, end: 120, text: 'Zapowiedź' },
      { start: 300, end: 320, text: '   ' },
    ],
  };
  assert.equal(hasSpeechNear(transcript, 115, 20), true);
  assert.equal(hasSpeechNear(transcript, 300, 20), false);
  assert.equal(hasSpeechNear(transcript, 250, 20), false);
  assert.equal(hasSpeechNear(null, 100, 20), false);
});
