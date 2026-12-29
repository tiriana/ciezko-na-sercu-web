import { test } from 'node:test';
import assert from 'node:assert/strict';

import { isGap, isTopicGap, isTrackGap } from './gap.mjs';
import { collectRelabel } from './topic-work.mjs';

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

test('etap etykiet pomija odcinek z ok i surowe opisy tylko z relabelRaw', () => {
  const raw = 'To jest bardzo długi surowy opis zdania z transkryptu, który kończy się kropką.';
  assert.deepEqual(collectRelabel({ episode: { topics: [{ label: raw }] }, override: {}, relabelRaw: false, frozen: false }), []);
  assert.equal(collectRelabel({ episode: { topics: [{ label: raw }] }, override: {}, relabelRaw: true, frozen: false }).length, 1);
  assert.deepEqual(collectRelabel({ episode: { topics: [{ label: '#TODO' }] }, override: {}, relabelRaw: false, frozen: true }), []);
});
