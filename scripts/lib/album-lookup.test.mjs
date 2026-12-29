import assert from 'node:assert/strict';
import { test } from 'node:test';

import { lookupAlbum } from './album-lookup.mjs';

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
