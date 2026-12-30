import { test } from 'node:test';
import assert from 'node:assert/strict';

import { addDismissedRange, findWeakTopics, hasSpeechNear, WEAK_TOPIC_LABEL, weakTopicCandidates } from './weak-topics.mjs';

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

test('odrzucona luka jest pomijana, a dopisanie zakresu jest idempotentne', () => {
  const tracks = [
    { start: 100, durationSec: 200 },
    { start: 600, durationSec: 180 },
  ];
  assert.deepEqual(findWeakTopics({ tracks, dismissed: [{ from: 250, to: 650 }] }), []);
  assert.equal(findWeakTopics({ tracks, dismissed: [{ from: 0, to: 200 }] }).length, 1);
  const once = addDismissedRange([], { from: 300, to: 600 });
  assert.deepEqual(once, [{ from: 300, to: 600 }]);
  assert.deepEqual(addDismissedRange(once, { from: 300, to: 600 }), once);
  assert.deepEqual(addDismissedRange([], { start: 2, from: 1, silence: 1 }), [{ from: 1, to: 2 }]);
});

test('kandydaci liczą się z efektywnych danych, skali i ukrytych wejść', () => {
  const episode = {
    tracks: [
      { start: 100, durationSec: 200 },
      { start: 600, durationSec: 180 },
    ],
    topics: [],
  };
  const spans = { spans: [{ start: 680, end: 700 }] };
  const found = weakTopicCandidates({ episode, override: {}, spans, scale: 0.5 });
  assert.equal(found.length, 1);
  assert.equal(found[0].start, 340);
  assert.equal(found[0].to, 600);

  const hidden = { topics: [{ time: 320, label: 'Ukryte wejście', hide: true }] };
  assert.deepEqual(weakTopicCandidates({ episode, override: hidden, spans, scale: 0.5 }), []);
  const added = { addTracks: [{ start: 350, durationSec: 250 }] };
  assert.deepEqual(weakTopicCandidates({ episode, override: added, spans, scale: 0.5 }), []);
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
