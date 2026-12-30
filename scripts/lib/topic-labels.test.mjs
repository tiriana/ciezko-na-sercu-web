import { test } from 'node:test';
import assert from 'node:assert/strict';

import { generateTopicLabels, looksRaw, needsLabel, topicSpan, usableLabel } from './topic-labels.mjs';

const episode = { date: '2026-12-09' };
const transcript = {
  segments: [
    { start: 10, end: 12, text: 'Metallica na początek audycji' },
    { start: 12, end: 15, text: 'instrumentalny utwór o zębach' },
    { start: 100, end: 105, text: 'Sepultura wraca z nową płytą' },
  ],
};
const tasks = [
  { key: 'a', topic: { start: 10, end: 15 }, current: '#TODO - wygeneruj opis znacznika' },
  { key: 'b', topic: { start: 100, end: 105 }, current: 'Krótki szkic #TODO popraw' },
];

test('walidacja etykiet odrzuca placeholdery i wyliczanki', () => {
  assert.equal(usableLabel('Metallica na początek audycji'), true);
  assert.equal(usableLabel('Metal'), false);
  assert.equal(usableLabel('Metallica / Sepultura na początek'), false);
  assert.equal(usableLabel('#TODO - wygeneruj opis'), false);
  assert.equal(needsLabel('Wejście 4'), true);
  assert.equal(needsLabel('Metallica na początek'), false);
  assert.equal(looksRaw('To jest bardzo długie zdanie z transkryptu, które ma ponad siedemdziesiąt znaków i kończy się kropką.'), true);
  assert.equal(looksRaw('Metallica na początek'), false);
});

test('fragment wejścia zawiera tylko segmenty z jego zakresu', () => {
  const span = topicSpan(transcript, { start: 10, end: 15 });
  assert.match(span.context, /^\[0:10\] Metallica/);
  assert.match(span.context, /instrumentalny utwór/);
  assert.doesNotMatch(span.context, /Sepultura/);
  assert.equal(span.text, 'Metallica na początek audycji instrumentalny utwór o zębach');
});

test('zbiorcze zapytanie przyjmuje unikalne etykiety oparte na fragmentach', async () => {
  const prompts = [];
  const ask = async (prompt) => {
    prompts.push(prompt);
    return {
      data: {
        labels: [
          { start: 10, label: 'Metallica na początek', evidence: 'Metallica na początek audycji' },
          { start: 100, label: 'Sepultura nowa płyta', evidence: 'Sepultura wraca z nową płytą' },
        ],
      },
    };
  };
  const result = await generateTopicLabels({ episode, transcript, tasks, ask, log: () => {} });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /WEJŚCIE 1/);
  assert.match(prompts[0], /WEJŚCIE 2/);
  assert.match(prompts[0], /OBECNY OPIS \(szkic do poprawy\): Krótki szkic/);
  assert.equal(result.labels.get('a').label, 'Metallica na początek');
  assert.equal(result.labels.get('b').label, 'Sepultura nowa płyta');
  assert.equal(result.failures.size, 0);
});

test('powtórzona etykieta idzie do zapytania naprawczego z listą zakazanych', async () => {
  const prompts = [];
  const ask = async (prompt) => {
    prompts.push(prompt);
    if (prompts.length === 1) {
      return {
        data: {
          labels: [
            { start: 10, label: 'Instrumentalne granie', evidence: 'Metallica na początek audycji' },
            { start: 100, label: 'Instrumentalne granie', evidence: 'Sepultura wraca z nową płytą' },
          ],
        },
      };
    }
    return {
      data: {
        labels: [{ start: 100, label: 'Sepultura nowa płyta', evidence: 'Sepultura wraca z nową płytą' }],
      },
    };
  };
  const result = await generateTopicLabels({ episode, transcript, tasks, ask, log: () => {} });
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /Nie używaj ponownie etykiet:.*Instrumentalne granie/);
  assert.equal(result.labels.get('a').label, 'Instrumentalne granie');
  assert.equal(result.labels.get('b').label, 'Sepultura nowa płyta');
});

test('słabe wejście można opisać albo odrzucić przez remove, ręcznego nie', async () => {
  const ask = async () => ({
    data: {
      labels: [
        { start: 10, remove: true },
        { start: 100, label: 'Sepultura nowa płyta', evidence: 'Sepultura wraca z nową płytą' },
      ],
    },
  });
  const weakTasks = [
    { key: 'weak:10', topic: { start: 10, end: 12 }, current: '', removable: true },
    { key: 'weak:100', topic: { start: 100, end: 105 }, current: '', removable: true },
  ];
  const weak = await generateTopicLabels({ episode, transcript, tasks: weakTasks, ask, log: () => {} });
  assert.equal(weak.removals.has('weak:10'), true);
  assert.equal(weak.labels.get('weak:100').label, 'Sepultura nowa płyta');

  const manual = await generateTopicLabels({
    episode,
    transcript,
    tasks: [{ key: 'manual', topic: { start: 10, end: 15 }, current: 'Krótki szkic #TODO popraw' }],
    ask: async () => ({ data: { labels: [{ start: 10, remove: true }] } }),
    log: () => {},
  });
  assert.equal(manual.labels.size, 0);
  assert.equal(manual.removals.size, 0);
  assert.match(manual.failures.get('manual'), /nie można usuwać/);
});

test('paczka ma maksymalnie 5 zadań i okno kończy się na końcu luki', async () => {
  const segments = [];
  const tasks = [];
  for (let index = 0; index < 6; index += 1) {
    const start = 10 + index * 100;
    const text = `Temat numer ${index} w audycji`;
    segments.push({ start, end: start + 5, text });
    tasks.push({ key: `k${index}`, topic: { start, end: start + 5 }, current: '#TODO', removable: true });
  }
  segments.push({ start: 606, end: 610, text: 'Zupełnie inny temat po luce' });
  const prompts = [];
  const ask = async (prompt) => {
    prompts.push(prompt);
    const labels = [...prompt.matchAll(/start=(\d+(?:\.\d+)?)/g)].map((match) => {
      const start = Number(match[1]);
      const index = Math.round((start - 10) / 100);
      return { start, label: `Temat numer ${index}`, evidence: `Temat numer ${index} w audycji` };
    });
    return { data: { labels } };
  };
  const result = await generateTopicLabels({ episode, transcript: { segments }, tasks, ask, log: () => {} });
  assert.equal(prompts.length, 2);
  assert.equal((prompts[0].match(/WEJŚCIE /g) ?? []).length, 5);
  assert.equal((prompts[1].match(/WEJŚCIE /g) ?? []).length, 1);
  assert.equal(result.labels.size, 6);
  const lastSpan = topicSpan({ segments: [{ start: 600, end: 604, text: 'Pierwszy temat' }, { start: 610, end: 614, text: 'Późniejszy tekst' }] }, { start: 600, end: 604 });
  assert.equal(lastSpan.text, 'Pierwszy temat');
});

test('sąsiednie utwory w promptcie pozwalają poprawić pisownię nazwy własnej', async () => {
  const neighborTranscript = { segments: [{ start: 10, end: 15, text: 'Kalt Windur gra Ataraxię' }] };
  const neighborTracks = [
    { start: 0, artist: 'Mentor', title: 'Be My Butcherette' },
    { start: 15, artist: 'Kalt Vindur', title: 'Ataraxia', album: 'The Void of Time' },
  ];
  const prompts = [];
  const ask = async (prompt) => {
    prompts.push(prompt);
    return {
      data: {
        labels: [{ start: 10, label: 'Kalt Vindur nowa płyta', evidence: 'Kalt Windur gra Ataraxię' }],
      },
    };
  };
  const task = [{ key: 'a', topic: { start: 10, end: 15 }, current: '#TODO' }];
  const withTracks = await generateTopicLabels({
    episode,
    transcript: neighborTranscript,
    tasks: task,
    tracks: neighborTracks,
    ask,
    log: () => {},
  });
  assert.match(prompts[0], /poprzedni: \[0:00\] Mentor — Be My Butcherette/);
  assert.match(prompts[0], /następny: \[0:15\] Kalt Vindur — Ataraxia \(The Void of Time\)/);
  assert.equal(withTracks.labels.get('a')?.label, 'Kalt Vindur nowa płyta');
  assert.equal(withTracks.failures.size, 0);

  const withoutTracks = await generateTopicLabels({
    episode,
    transcript: neighborTranscript,
    tasks: task,
    ask,
    log: () => {},
  });
  assert.equal(withoutTracks.labels.size, 0);
  assert.match(withoutTracks.failures.get('a'), /nazwa własna spoza fragmentu/);
});

test('cytat i nazwa własna spoza fragmentu są odrzucane', async () => {
  const calls = [];
  const ask = async (prompt) => {
    calls.push(prompt);
    return {
      data: {
        labels: [
          { start: 10, label: 'Sepultura nowa płyta', evidence: 'Sepultura wraca z nową płytą' },
          { start: 100, label: 'Metallica na początek', evidence: 'Metallica na początek audycji' },
        ],
      },
    };
  };
  const result = await generateTopicLabels({ episode, transcript, tasks, ask, log: () => {} });
  assert.equal(calls.length, 2);
  assert.equal(result.labels.size, 0);
  assert.match(result.failures.get('a'), /cytat spoza fragmentu/);
  assert.match(result.failures.get('b'), /cytat spoza fragmentu/);
});
