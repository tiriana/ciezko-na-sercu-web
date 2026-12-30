import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import { reviewKeyOf, snapMarkers } from './lib/markers.mjs';

const PER_SEC = 20;
const peaks = (length, active) => {
  const values = new Array(length).fill(10);
  for (const [from, to] of active) {
    for (let index = from; index < to; index += 1) values[index] = 200;
  }
  return Buffer.from(values);
};

const snap = (input) => snapMarkers({ peaks: peaks(400, [[60, 100]]), perSec: PER_SEC, skipBeforeSec: 0, ...input });

test('wejście w środku mowy cofa się do początku dźwięku', () => {
  const moves = snap({ topics: [{ start: 3.4, label: 'Temat', _baseIndex: 0 }] });
  assert.equal(moves.length, 1);
  assert.equal(moves[0].kind, 'topic');
  assert.equal(moves[0].to, 2.95);
});

test('wejście w ciszy przed mową zostaje, gdy następny dźwięk jest daleko', () => {
  const moves = snap({ topics: [{ start: 2, label: 'Temat', _baseIndex: 0 }] });
  assert.deepEqual(moves, []);
});

test('wejście w mowie cofa się do początku bloku mowy', () => {
  const moves = snap({
    topics: [{ start: 4, label: 'Temat', _baseIndex: 0 }],
    speech: [{ start: 3.2, end: 10 }],
  });
  assert.equal(moves.length, 1);
  assert.equal(moves[0].to, 2.95);
});


test('wejście w pauzie wewnątrz mowy cofa się do początku całej wypowiedzi', () => {
  const moves = snap({
    topics: [{ start: 4.5, label: 'Temat', _baseIndex: 0 }],
    speech: [
      { start: 3, end: 4 },
      { start: 4.3, end: 5 },
      { start: 5.2, end: 9 },
    ],
  });
  assert.equal(moves.length, 1);
  assert.equal(moves[0].to, 2.75);
});

test('początek utworu w końcówce mowy przechodzi za jej koniec', () => {
  const moves = snap({
    tracks: [{ start: 6.5, artist: 'Zespół', title: 'Utwór', _index: 0 }],
    speech: [{ start: 3, end: 7 }],
  });
  assert.equal(moves.length, 1);
  assert.equal(moves[0].to, 7.15);
});

test('początek utworu w długiej mowie przechodzi za jej koniec', () => {
  const moves = snap({
    tracks: [{ start: 4, artist: 'Zespół', title: 'Utwór', _index: 0 }],
    speech: [{ start: 3, end: 10 }],
  });
  assert.equal(moves.length, 1);
  assert.equal(moves[0].to, 10.15);
});

test('pauza w mowie nie zostawia znacznika utworu między słowami', () => {
  const moves = snap({
    tracks: [{ start: 5.2, artist: 'Zespół', title: 'Utwór', _index: 0 }],
    speech: [
      { start: 3, end: 5 },
      { start: 5.4, end: 9.5 },
    ],
  });
  assert.equal(moves.length, 1);
  assert.equal(moves[0].to, 9.65);
});

test('utwór z playlisty tuż przed blokiem mowy trafia za jej koniec', () => {
  const move = (beforeSpeechSec) =>
    snap({
      tracks: [{ start: 5, artist: 'Zespół', title: 'Utwór', _index: 0 }],
      speech: [{ start: 7, end: 12 }],
      beforeSpeechSec,
    })[0];
  assert.equal(move(0), undefined);
  assert.equal(move(15).to, 12.15);
});

test('utwór z playlisty w ciszy przed dźwiękiem trafia na początek dźwięku', () => {
  const moves = snap({
    tracks: [{ start: 2.3, artist: 'Zespół', title: 'Utwór', _index: 0 }],
    speech: [],
    trackForwardSec: 20,
  });
  assert.equal(moves.length, 1);
  assert.equal(moves[0].to, 2.95);
});

test('czas mowy przeliczany jest skalą odtwarzacza', () => {
  const moves = snap({
    tracks: [{ start: 249, artist: 'Zespół', title: 'Utwór', _index: 0 }],
    speech: [{ start: 300, end: 500 }],
    scale: 0.5,
  });
  assert.equal(moves.length, 1);
  assert.equal(moves[0].to, 250.15);
});

test('znaczniki z „ok” i zmienione ręcznie są pomijane', () => {
  const track = { start: 6.5, artist: 'Zespół', title: 'Utwór', _index: 0 };
  const topic = { start: 3.4, label: 'Temat', _baseIndex: 0 };
  const speech = [{ start: 3, end: 7 }];
  assert.deepEqual(
    snap({ tracks: [track], topics: [topic], speech, marks: { [reviewKeyOf('track', track)]: true, [reviewKeyOf('topic', topic)]: true } }),
    []
  );
  assert.deepEqual(snap({ tracks: [track], topics: [topic], speech, protectedTracks: new Set([0]), protectedTopics: new Set([0]) }), []);
});

test('krótki segment transkryptu przedłuża mowę, gdy VAD zgubił koniec zdania', () => {
  const moves = snapMarkers({
    peaks: peaks(400, [[120, 400]]),
    perSec: PER_SEC,
    skipBeforeSec: 0,
    tracks: [{ start: 6.5, artist: 'Zespół', title: 'Utwór', _index: 0 }],
    speech: [{ start: 3, end: 5 }],
    transcript: [
      { start: 3, end: 4.5 },
      { start: 5.5, end: 6.4 },
      { start: 6.4, end: 7.9 },
    ],
  }).filter((move) => move.kind === 'track');
  assert.equal(moves.length, 1);
  assert.equal(moves[0].to, 8.05);
});

test('utwór po zapowiedzi na cichym wstępie zaczyna się zaraz po ostatnim słowie', () => {
  const moves = snapMarkers({
    peaks: peaks(600, [[0, 560]]),
    perSec: PER_SEC,
    skipBeforeSec: 0,
    topics: [{ start: 1, label: 'Wejście', _baseIndex: 0 }],
    tracks: [{ start: 25, artist: 'Zespół', title: 'Utwór', _index: 0 }],
    speech: [{ start: 2, end: 12 }],
  }).filter((move) => move.kind === 'track');
  assert.equal(moves.length, 1);
  assert.equal(moves[0].to, 12.15);
});

test('mowa sprzed poprzedniego znacznika nie przesuwa utworu', () => {
  const moves = snapMarkers({
    peaks: peaks(600, [[0, 560]]),
    perSec: PER_SEC,
    skipBeforeSec: 0,
    tracks: [{ start: 3, artist: 'A', title: 'a', _index: 0 }, { start: 25, artist: 'Zespół', title: 'Utwór', _index: 1 }],
    speech: [{ start: 0.5, end: 2.5 }],
  });
  assert.deepEqual(moves, []);
});

test('skala odtwarzacza wynika z peaks i speech-spans, a bez nich z odcinka', async () => {
  const { scaleOf } = await import('./lib/timeline.mjs');
  assert.equal(scaleOf({ peaksInfo: { durationSec: 997.707 }, spans: { durationSec: 1000 } }), 997.707 / 1000);
  assert.equal(scaleOf({ episode: { durationSec: 900, audioDurationSec: 1000 } }), 0.9);
  assert.equal(scaleOf({}), 1);
});

test('--write bez odcinków kończy się błędem', () => {
  const result = spawnSync(process.execPath, [new URL('./snap-markers.mjs', import.meta.url).pathname, '--write'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--write wymaga wskazania odcinków/);
});
