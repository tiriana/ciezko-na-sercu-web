import assert from 'node:assert/strict';
import { test } from 'node:test';

import { findTracks, lookupAlbum } from './song-search.mjs';

const jsonResponse = (body) => ({ ok: true, status: 200, json: async () => body });

test('album z Deezer po zgodnym wykonawcy i tytule', async () => {
  const fetchImpl = async (url) => {
    assert.match(url, /api\.deezer\.com/);
    return jsonResponse({
      data: [
        { artist: { name: 'Ascended Dead' }, title: 'The Curse', album: { title: 'Abhorrent Manifestation' } },
        { artist: { name: 'Inny' }, title: 'The Curse', album: { title: 'Zły album' } },
      ],
    });
  };
  assert.deepEqual(await lookupAlbum({ artist: 'Ascended Dead', title: 'The Curse', fetchImpl }), {
    album: 'Abhorrent Manifestation',
    source: 'deezer',
  });
});

test('przy braku w Deezer schodzi do iTunes', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url.includes('deezer.com')) return jsonResponse({ data: [] });
    if (url.includes('itunes.apple.com')) {
      return jsonResponse({
        results: [{ artistName: 'Immemorial', trackName: 'Dead Inside', collectionName: 'Alienated' }],
      });
    }
    throw new Error(`nieoczekiwany adres ${url}`);
  };
  assert.deepEqual(await lookupAlbum({ artist: 'Immemorial', title: 'Dead Inside', fetchImpl }), {
    album: 'Alienated',
    source: 'itunes',
  });
  assert.equal(urls.length, 2);
});

test('niejednoznaczne wyniki są odrzucane', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('deezer.com')) {
      return jsonResponse({
        data: [
          { artist: { name: 'Zespół' }, title: 'Utwór', album: { title: 'Album A' } },
          { artist: { name: 'Zespół' }, title: 'Utwór', album: { title: 'Album B' } },
        ],
      });
    }
    if (url.includes('itunes.apple.com')) return jsonResponse({ results: [] });
    if (url.includes('musicbrainz.org')) return jsonResponse({ recordings: [] });
    return jsonResponse({ results: [] });
  };
  assert.equal(await lookupAlbum({ artist: 'Zespół', title: 'Utwór', fetchImpl }), null);
});

test('błąd jednego źródła nie blokuje kolejnego', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('deezer.com')) throw new Error('sieć');
    if (url.includes('itunes.apple.com')) return jsonResponse({ results: [] });
    if (url.includes('musicbrainz.org')) {
      return jsonResponse({
        recordings: [
          { title: 'Dead Inside', 'artist-credit': [{ name: 'Immemorial' }], releases: [{ title: 'Alienated' }] },
        ],
      });
    }
    return jsonResponse({ results: [] });
  };
  assert.deepEqual(await lookupAlbum({ artist: 'Immemorial', title: 'Dead Inside', fetchImpl, sleep: async () => {} }), {
    album: 'Alienated',
    source: 'musicbrainz',
  });
});

test('Discogs działa z tokenem albo parą klucz/sekret', async () => {
  let called = 0;
  let auth = null;
  const fetchImpl = async (url, options = {}) => {
    if (url.includes('deezer.com') || url.includes('itunes.apple.com') || url.includes('musicbrainz.org')) {
      return jsonResponse({ data: [], results: [], recordings: [] });
    }
    called += 1;
    auth = options.headers?.authorization ?? null;
    return jsonResponse({ results: [{ title: 'Immemorial - Alienated' }] });
  };
  assert.equal(await lookupAlbum({ artist: 'Immemorial', title: 'Dead Inside', fetchImpl }), null);
  assert.equal(called, 0);
  assert.deepEqual(await lookupAlbum({ artist: 'Immemorial', title: 'Dead Inside', token: 't', fetchImpl }), {
    album: 'Alienated',
    source: 'discogs',
  });
  assert.equal(auth, 'Discogs token=t');
  assert.deepEqual(
    await lookupAlbum({ artist: 'Immemorial', title: 'Dead Inside', discogsKey: 'k', discogsSecret: 's', fetchImpl }),
    { album: 'Alienated', source: 'discogs' }
  );
  assert.equal(auth, 'Discogs key=k, secret=s');
});

test('kandydaci z albumu mają podglądy z Deezera, a duplikat z iTunes jest odsiewany', async () => {
  const fetchImpl = async (url) => {
    if (url.startsWith('https://api.deezer.com/search/album')) return jsonResponse({ data: [{ id: 1 }] });
    if (url === 'https://api.deezer.com/album/1') {
      return jsonResponse({
        title: 'Abhorrent Manifestation',
        artist: { name: 'Ascended Dead' },
        tracks: { data: [{ id: 11 }, { id: 12 }] },
      });
    }
    if (url === 'https://api.deezer.com/track/11') {
      return jsonResponse({ title: 'The Curse', duration: 200, preview: 'https://cdn.example/11.mp3' });
    }
    if (url === 'https://api.deezer.com/track/12') {
      return jsonResponse({ title: 'Bez Podglądu', duration: 180 });
    }
    if (url.includes('itunes.apple.com')) {
      return jsonResponse({
        results: [
          {
            artistName: 'Ascended Dead',
            trackName: 'The Curse',
            collectionName: 'Abhorrent Manifestation',
            trackTimeMillis: 205000,
            previewUrl: 'https://cdn.example/itunes.m4a',
          },
        ],
      });
    }
    throw new Error(`nieoczekiwany adres ${url}`);
  };
  const tracks = await findTracks({
    artist: 'Ascended Dead',
    album: 'Abhorrent Manifestation',
    fetchImpl,
    onError: (provider, error) => assert.fail(`${provider}: ${error.message}`),
  });
  assert.deepEqual(tracks, [
    {
      artist: 'Ascended Dead',
      album: 'Abhorrent Manifestation',
      title: 'The Curse',
      duration: 200,
      preview: 'https://cdn.example/11.mp3',
      source: 'deezer',
    },
  ]);
});

test('gdy Deezer nie działa, podgląd daje iTunes', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('deezer.com')) throw new Error('sieć');
    return jsonResponse({
      results: [
        {
          artistName: 'Immemorial',
          trackName: 'Dead Inside',
          collectionName: 'Alienated',
          trackTimeMillis: 254000,
          previewUrl: 'https://cdn.example/itunes.m4a',
        },
        {
          artistName: 'Inny Wykonawca',
          trackName: 'Dead Inside',
          collectionName: 'Ali',
          previewUrl: 'https://cdn.example/zly.m4a',
        },
      ],
    });
  };
  const tracks = await findTracks({ artist: 'Immemorial', title: 'Dead Inside', album: 'Alienated', fetchImpl });
  assert.deepEqual(tracks, [
    {
      artist: 'Immemorial',
      title: 'Dead Inside',
      album: 'Alienated',
      duration: 254,
      preview: 'https://cdn.example/itunes.m4a',
      source: 'itunes',
    },
  ]);
});

test('brak albumu w zapowiedzi dociąga łańcuch metadanych i szuka po nim podglądów', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url.startsWith('https://api.deezer.com/search/album')) return jsonResponse({ data: [{ id: 1 }] });
    if (url.startsWith('https://api.deezer.com/search?')) return jsonResponse({ data: [] });
    if (url === 'https://api.deezer.com/album/1') {
      return jsonResponse({
        title: 'Alienated',
        artist: { name: 'Immemorial' },
        tracks: { data: [{ id: 11 }] },
      });
    }
    if (url === 'https://api.deezer.com/track/11') {
      return jsonResponse({ title: 'Dead Inside', duration: 254, preview: 'https://cdn.example/11.mp3' });
    }
    if (url.includes('itunes.apple.com')) return jsonResponse({ results: [] });
    if (url.includes('musicbrainz.org')) {
      return jsonResponse({
        recordings: [
          { title: 'Dead Inside', 'artist-credit': [{ name: 'Immemorial' }], releases: [{ title: 'Alienated' }] },
        ],
      });
    }
    return jsonResponse({ results: [] });
  };
  const tracks = await findTracks({
    artist: 'Immemorial',
    title: 'Dead Inside',
    fetchImpl,
    sleep: async () => {},
    onError: (provider, error) => assert.fail(`${provider}: ${error.message}`),
  });
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].album, 'Alienated');
  assert.ok(urls.some((url) => url.includes('musicbrainz.org')));
  assert.ok(urls.some((url) => url.startsWith('https://api.deezer.com/search/album')));
});

test('gdy album nie ma podglądów, zostaje wyszukiwanie po wykonawcy i tytule', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url.startsWith('https://api.deezer.com/search/album')) return jsonResponse({ data: [] });
    if (url.includes('itunes.apple.com')) return jsonResponse({ results: [] });
    if (url.startsWith('https://api.deezer.com/search/track')) {
      return jsonResponse({
        data: [
          {
            artist: { name: 'Immemorial' },
            title: 'Dead Inside',
            album: { title: 'Alienated' },
            duration: 254,
            preview: 'https://cdn.example/11.mp3',
          },
        ],
      });
    }
    throw new Error(`nieoczekiwany adres ${url}`);
  };
  const tracks = await findTracks({ artist: 'Immemorial', title: 'Dead Inside', album: 'Nieznany', fetchImpl });
  assert.equal(tracks.length, 1);
  assert.ok(urls.some((url) => url.startsWith('https://api.deezer.com/search/track')));
});
