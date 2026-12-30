import { test } from 'node:test';
import assert from 'node:assert/strict';

import { addDismissedRange, findWeakTopics, hasSpeechNear, WEAK_TOPIC_LABEL, weakTopicCandidates } from './weak-topics.mjs';

test('mowa nakładająca się na utwór daje kandydata na wejście', () => {
  const found = findWeakTopics({
    tracks: [{ start: 0, end: 200 }],
    speech: [{ start: 50, end: 95 }],
  });
  assert.deepEqual(found, [
    { start: 50, from: 50, to: 95, gap: 45, label: WEAK_TOPIC_LABEL },
  ]);
});

test('mowa przykryta istniejącym wejściem nie jest kandydatem', () => {
  const found = findWeakTopics({
    tracks: [{ start: 0, end: 200 }],
    topics: [{ start: 45, end: 100, label: 'Zapowiedź' }],
    speech: [{ start: 50, end: 95 }],
  });
  assert.deepEqual(found, []);
});

test('krótka mowa nie jest kandydatem', () => {
  const found = findWeakTopics({
    tracks: [{ start: 0, end: 200 }],
    speech: [{ start: 50, end: 60 }],
  });
  assert.deepEqual(found, []);
});

test('dwa bloki mowy rozdzielone długą ciszą dają osobne wejścia', () => {
  const found = findWeakTopics({
    tracks: [{ start: 0, end: 400 }],
    speech: [
      { start: 50, end: 90 },
      { start: 130, end: 180 },
    ],
    speechGapSec: 25,
  });
  assert.deepEqual(
    found.map((item) => [item.start, item.to]),
    [
      [50, 90],
      [130, 180],
    ]
  );
});

test('krótka pauza scala bloki mowy w jedno wejście', () => {
  const found = findWeakTopics({
    tracks: [{ start: 0, end: 400 }],
    speech: [
      { start: 50, end: 80 },
      { start: 90, end: 130 },
    ],
  });
  assert.equal(found.length, 1);
  assert.equal(found[0].start, 50);
  assert.equal(found[0].to, 130);
});

test('mowa w krótkiej luce między utworami też jest kandydatem', () => {
  const found = findWeakTopics({
    tracks: [
      { start: 0, end: 200 },
      { start: 250, end: 500 },
    ],
    speech: [{ start: 205, end: 240 }],
  });
  assert.equal(found.length, 1);
  assert.equal(found[0].start, 205);
  assert.equal(found[0].to, 240);
});

test('odrzucony zakres jest pomijany, a dopisanie zakresu jest idempotentne', () => {
  const speech = [{ start: 50, end: 95 }];
  assert.deepEqual(findWeakTopics({ speech, dismissed: [{ from: 40, to: 100 }] }), []);
  assert.equal(findWeakTopics({ speech, dismissed: [{ from: 0, to: 20 }] }).length, 1);
  const once = addDismissedRange([], { from: 300, to: 600 });
  assert.deepEqual(once, [{ from: 300, to: 600 }]);
  assert.deepEqual(addDismissedRange(once, { from: 300, to: 600 }), once);
  assert.deepEqual(addDismissedRange([], { start: 2, from: 1, silence: 1 }), [{ from: 1, to: 2 }]);
});

test('kandydaci liczą się z efektywnych danych, skali i ukrytych wejść', () => {
  const episode = {
    tracks: [{ start: 0, durationSec: 200 }],
    topics: [],
  };
  const spans = { spans: [{ start: 100, end: 180 }] };
  const found = weakTopicCandidates({ episode, override: {}, spans, scale: 0.5 });
  assert.equal(found.length, 1);
  assert.equal(found[0].start, 50);
  assert.equal(found[0].to, 90);

  const hidden = { topics: [{ time: 45, label: 'Ukryte wejście', hide: true, start: 45, end: 95 }] };
  assert.deepEqual(weakTopicCandidates({ episode, override: hidden, spans, scale: 0.5 }), []);
  const added = { addTopics: [{ start: 45, end: 95, label: 'Dodane wejście' }] };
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
