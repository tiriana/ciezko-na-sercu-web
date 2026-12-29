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
