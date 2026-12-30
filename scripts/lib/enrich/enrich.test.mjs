import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { addDismissedRange } from '../weak-dismissed.mjs';
import { weakTopicCandidates } from '../weak-topics.mjs';
import { findWeakTracks } from '../weak-tracks.mjs';
import { parseArgs } from './cli.mjs';
import { isGap, isTopicGap, isTrackGap } from './gap.mjs';
import { nonFrozenTargets, pendingTargets, rotationSlice } from './pending.mjs';
import { runPrune } from './prune.mjs';
import { snapPlaylistStart } from './radio.mjs';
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

test('utwór z playlisty nie ucina wejścia ani nie staje tuż przed nim', () => {
  const topics = [
    { start: 526.93, end: 573.61 },
    { start: 4609.59, end: 4663.58 },
    { start: 5335.57, end: 5360.76 },
  ];
  assert.equal(snapPlaylistStart(538.76, topics), 573.61);
  assert.equal(snapPlaylistStart(4609.41, topics), 4663.58);
  assert.equal(snapPlaylistStart(5327.76, topics), 5360.76);
  assert.equal(snapPlaylistStart(900, topics), 900);
});

test('odrzucony słaby utwór nie wraca przy kolejnym wykrywaniu', () => {
  const peaks = new Array(300).fill(100);
  for (let index = 100; index < 200; index += 1) peaks[index] = 10;
  const found = findWeakTracks({ peaks, speech: [], starts: [], perSec: 100 });
  assert.equal(found.length, 1);
  assert.equal(found[0].from, 1);
  assert.equal(found[0].start, 2);
  assert.deepEqual(
    findWeakTracks({ peaks, speech: [], starts: [], perSec: 100, dismissed: [{ from: 0.5, to: 2.5 }] }),
    []
  );
});

test('--force z --pending wymaga wyboru odcinków albo limitu', () => {
  assert.throws(() => parseArgs(['--pending', '--force']), /--episodes albo --limit/);
  assert.deepEqual(parseArgs(['--pending', '--force', '--limit', '3']).limit, 3);
  assert.deepEqual(parseArgs(['--pending', '--force', 'abc']).wanted, ['abc']);
});

test('rotacja dzienna przechodzi przez wszystkie nie-frozen odcinki', () => {
  const catalog = {
    episodes: [
      { id: 'e', date: '2026-01-05' },
      { id: 'c', date: '2026-01-03' },
      { id: 'a', date: '2026-01-01' },
      { id: 'd', date: '2026-01-04' },
      { id: 'b', date: '2026-01-02' },
    ],
  };
  const frozen = new Set(['c']);
  const entries = nonFrozenTargets({ catalog, frozen });
  assert.deepEqual(entries.map((entry) => entry.id), ['a', 'b', 'd', 'e']);
  const days = [0, 1, 2, 3].map((day) => rotationSlice(entries, 2, day).map((entry) => entry.id));
  assert.deepEqual(days, [['a', 'b'], ['d', 'e'], ['a', 'b'], ['d', 'e']]);
  assert.deepEqual(rotationSlice(entries, 0, 0), []);
  assert.equal(parseArgs(['--rotate', '3']).rotate, 3);
  assert.throws(() => parseArgs(['--rotate', '0']), /--rotate/);
});

test('odrzucony zakres scala się z nachodzącym zamiast być ignorowany', () => {
  assert.deepEqual(addDismissedRange([{ from: 300, to: 400 }], { from: 350, to: 500 }), [{ from: 300, to: 500 }]);
  assert.deepEqual(addDismissedRange([{ from: 300, to: 400 }], { from: 100, to: 250 }), [
    { from: 100, to: 250 },
    { from: 300, to: 400 },
  ]);
  assert.deepEqual(addDismissedRange([{ from: 100, to: 200 }, { from: 250, to: 300 }], { from: 150, to: 280 }), [
    { from: 100, to: 300 },
  ]);
});

test('prune scala duplikat z różną pisownią i wybiera nazwę z Shazama', async () => {
  const playlist = {
    start: 3533.25,
    end: 3558.8,
    durationSec: 25.55,
    artist: 'torschlusspanik',
    title: 'kot schroedingera',
    album: 'Melodic Deep House',
    sources: ['shazam', 'playlista'],
  };
  const shazam = {
    start: 3558.8,
    end: 3805.41,
    durationSec: 246.61,
    artist: 'torschlusspanik',
    title: 'Kot Schrödingera',
    album: 'Kot Schrödingera - Single',
    sources: ['shazam'],
  };
  const state = {
    episode: { tracks: [playlist, shazam], topics: [] },
    override: { tracks: [], topics: [], addTracks: [], addTopics: [] },
    marks: {},
    lookupErrors: new Set(),
    weakSearched: false,
    artifacts: {},
    artifactDirty: { weakTracks: false },
  };
  await runPrune(state);
  assert.equal(state.episode.tracks.length, 1);
  assert.equal(state.episode.tracks[0].start, 3533.25);
  assert.equal(state.episode.tracks[0].end, 3805.41);
  assert.equal(state.episode.tracks[0].durationSec, 272.16);
  assert.equal(state.episode.tracks[0].title, 'Kot Schrödingera');
  assert.equal(state.episode.tracks[0].nameSource, 'shazam');
  assert.deepEqual(state.episode.tracks[0].sources, ['shazam', 'playlista']);
});

test('prune zachowuje utwory zapamiętane jako contextMiss', async () => {
  const kept = {
    start: 10,
    artist: '#TODO - wykonawca',
    title: '#TODO - rozpoznaj piosenkę',
    unrecognized: true,
    contextMiss: true,
  };
  const removed = { start: 100, artist: '#TODO - wykonawca', title: '#TODO - rozpoznaj piosenkę', unrecognized: true };
  const state = {
    episode: { tracks: [kept, removed], topics: [] },
    override: { tracks: [], topics: [], addTracks: [], addTopics: [] },
    marks: {},
    lookupErrors: new Set(),
    weakSearched: false,
    artifacts: {},
    artifactDirty: { weakTracks: false },
  };
  await runPrune(state);
  assert.deepEqual(state.episode.tracks, [kept]);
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
});

test('zamrożony odcinek naprawia tylko #TODO', () => {
  const todo = collectRelabel({ episode: { topics: [{ start: 10, label: '#TODO' }] }, override: {}, relabelRaw: false, frozen: true });
  assert.equal(todo.length, 1);
  assert.deepEqual(collectRelabel({ episode: { topics: [{ label: 'Wejście 4' }] }, override: {}, relabelRaw: false, frozen: true }), []);
  const raw = 'To jest bardzo długi surowy opis zdania z transkryptu, który kończy się kropką.';
  assert.deepEqual(collectRelabel({ episode: { topics: [{ label: raw }] }, override: {}, relabelRaw: true, frozen: true }), []);
});

test('zamrożony odcinek z #TODO trafia do enrich mimo ok', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'enrich-todo-'));
  const write = async (file, value) => {
    const full = path.join(root, file);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, JSON.stringify(value));
  };
  try {
    const id = 'aaaa';
    await write(`data/episodes/${id}.json`, { topics: [{ start: 10, label: 'Zwykłe wejście' }] });
    await write(`data/overrides/${id}.json`, { addTopics: [{ start: 50, label: '#TODO - wygeneruj opis znacznika' }] });
    await write('data/reviewed.json', { episodes: { [id]: { 'p:#todo - wygeneruj opis znacznika': true } } });
    const catalog = { episodes: [{ id, date: '2026-12-30', title: 'Odcinek', slug: 'odcinek' }] };
    const frozen = new Set([id]);
    const opts = parseArgs(['--pending']);
    assert.deepEqual((await pendingTargets({ root, catalog, frozen, opts })).map((entry) => entry.id), [id]);
    await write(`data/overrides/${id}.json`, { addTopics: [{ start: 50, label: 'Gotowe wejście' }] });
    assert.deepEqual(await pendingTargets({ root, catalog, frozen, opts }), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
