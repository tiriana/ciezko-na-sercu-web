import assert from 'node:assert/strict';
import { test } from 'node:test';

import { mergeEpisode, sanitizeEpisode } from './merge.ts';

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

test('duplikat z umlautem scala się i wybiera nazwę z Shazama', () => {
  const data = episode([
    track('torschlusspanik', 'kot schroedingera', 3533.25, {
      end: 3558.8,
      album: 'Melodic Deep House',
      sources: ['shazam', 'playlista'],
    }),
    track('torschlusspanik', 'Kot Schrödingera', 3558.8, {
      end: 3805.41,
      durationSec: 246.61,
      album: 'Kot Schrödingera - Single',
      sources: ['shazam'],
    }),
  ]);
  sanitizeEpisode(data);
  assert.equal(data.tracks.length, 1);
  assert.equal(data.tracks[0].start, 3533.25);
  assert.equal(data.tracks[0].end, 3805.41);
  assert.equal(data.tracks[0].title, 'Kot Schrödingera');
  assert.equal(data.tracks[0].album, 'Kot Schrödingera - Single');
  assert.equal(data.tracks[0].nameSource, 'shazam');
  assert.deepEqual(data.tracks[0].sources, ['shazam', 'playlista']);
});

test('dodany utwór z override zachowuje źródło nazwy', () => {
  const data = { tags: [], tracks: [], topics: [], credits: [], quotes: [] };
  mergeEpisode(data, {
    override: {
      tracks: [],
      topics: [],
      addTracks: [{ artist: 'Hell-Born', title: 'Funeral Of All', start: 573.76, durationSec: 10, sources: ['playlista'], nameSource: 'playlista' }],
      addTopics: [],
    },
  });
  assert.equal(data.tracks[0].sources[0], 'playlista');
  assert.equal(data.tracks[0].nameSource, 'playlista');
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
