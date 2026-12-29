import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sanitizeEpisode } from './merge.ts';

const episode = (tracks, topics = []) => ({ tags: [], tracks, topics });
const track = (artist, title, start, extra = {}) => ({
  artist,
  title,
  album: null,
  start,
  durationSec: 10,
  ...extra,
});

test('kolejne znaczniki tego samego wykonawcy i tytułu zostają jako pierwszy', () => {
  const data = episode([
    track('Ação Direta', 'Tempos de Individualização', 2722.73, { end: 2977 }),
    track('Ação Direta', 'Tempos de Individualização', 2815.67, { album: 'Inny album' }),
    track('Ação Direta', 'Tempos de Individualização', 2977, { durationSec: 0 }),
    track('Dying Fetus', 'One Shot, One Kill', 3160.68),
  ]);
  sanitizeEpisode(data);
  assert.equal(data.tracks.length, 2);
  assert.equal(data.tracks[0].start, 2722.73);
  assert.equal(data.tracks[0].artist, 'Ação Direta');
  assert.equal(data.tracks[0].title, 'Tempos de Individualização');
  assert.equal(data.tracks[1].artist, 'Dying Fetus');
});

test('ten sam utwór przedzielony innym znacznikiem nie jest scalany', () => {
  const data = episode([
    track('Final Exit', '1', 10),
    track('Inhume', 'Airplane Crash', 20),
    track('Final Exit', '1', 30),
  ]);
  sanitizeEpisode(data);
  assert.equal(data.tracks.length, 3);
});

test('ten sam utwór przedzielony wejściem nie jest scalany', () => {
  const data = episode(
    [
      track('Ciśnienie', 'Rawa', 2123, { end: 2640.93 }),
      track('Ciśnienie', 'Rawa', 2648, { end: 2734.76 }),
    ],
    [{ start: 2646.33, end: 2648, label: 'Rozmowa z zespołem' }]
  );
  sanitizeEpisode(data);
  assert.equal(data.tracks.length, 2);
  assert.equal(data.tracks[0].end, 2640.93);
  assert.equal(data.tracks[1].start, 2648);
});

test('placeholdery #TODO i puste pola nie są scalane', () => {
  const data = episode([
    track('#TODO - wykonawca', '#TODO - rozpoznaj piosenkę', 10),
    track('#TODO - wykonawca', '#TODO - rozpoznaj piosenkę', 20),
    track(null, null, 30),
    track(null, null, 40),
  ]);
  sanitizeEpisode(data);
  assert.equal(data.tracks.length, 4);
});
