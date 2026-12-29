const ALBUM_PROVIDERS = ['deezer', 'itunes', 'musicbrainz', 'discogs'];
const TRACK_PROVIDERS = ['deezer', 'itunes'];
const USER_AGENT = 'ciezko-na-sercu-web/1.0 (https://github.com/tiriana/ciezko-na-sercu-web)';

const clean = (value) =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/ł/g, 'l')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const phraseMatch = (left, right) => {
  const a = clean(left);
  const b = clean(right);
  if (!a || !b) return false;
  return a === b || a.startsWith(`${b} `) || b.startsWith(`${a} `);
};

const uniqueAlbum = (rows) => {
  const albums = [...new Set(rows.map((row) => row.album?.trim()).filter(Boolean))];
  return albums.length === 1 ? albums[0] : null;
};

const json = async (fetchImpl, url, options = {}) => {
  const response = await fetchImpl(url, options);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
};

const fromDeezer = async ({ artist, title }, fetchImpl) => {
  const url = `https://api.deezer.com/search?q=${encodeURIComponent(`${artist} ${title}`)}&limit=25`;
  const data = await json(fetchImpl, url);
  const rows = (data.data ?? [])
    .filter((item) => phraseMatch(item.artist?.name, artist) && phraseMatch(item.title, title))
    .map((item) => ({ album: item.album?.title }));
  return uniqueAlbum(rows);
};

const fromItunes = async ({ artist, title }, fetchImpl) => {
  const url = `https://itunes.apple.com/search?term=${encodeURIComponent(`${artist} ${title}`)}&entity=song&limit=25&country=PL`;
  const data = await json(fetchImpl, url);
  const rows = (data.results ?? [])
    .filter((item) => phraseMatch(item.artistName, artist) && phraseMatch(item.trackName, title))
    .map((item) => ({ album: item.collectionName }));
  return uniqueAlbum(rows);
};

let lastMusicBrainz = 0;
const fromMusicBrainz = async ({ artist, title }, fetchImpl, sleep) => {
  const wait = 1100 - (Date.now() - lastMusicBrainz);
  if (wait > 0) await sleep(wait);
  lastMusicBrainz = Date.now();
  const query = encodeURIComponent(`artist:"${artist}" AND recording:"${title}"`);
  const url = `https://musicbrainz.org/ws/2/recording/?query=${query}&fmt=json&limit=25`;
  const data = await json(fetchImpl, url, { headers: { 'user-agent': USER_AGENT } });
  const rows = (data.recordings ?? [])
    .filter((item) => {
      const artistCredit = (item['artist-credit'] ?? []).map((credit) => credit.name).join(' ');
      return phraseMatch(artistCredit, artist) && phraseMatch(item.title, title);
    })
    .flatMap((item) => (item.releases ?? []).map((release) => ({ album: release.title })));
  return uniqueAlbum(rows);
};

const fromDiscogs = async ({ artist, title }, fetchImpl, { token, key, secret }) => {
  if (!token && !(key && secret)) return null;
  const url = `https://api.discogs.com/database/search?type=release&artist=${encodeURIComponent(artist)}&track=${encodeURIComponent(title)}`;
  const authorization = token ? `Discogs token=${token}` : `Discogs key=${key}, secret=${secret}`;
  const data = await json(fetchImpl, url, {
    headers: { 'user-agent': USER_AGENT, authorization },
  });
  const rows = (data.results ?? [])
    .map((item) => String(item.title ?? '').match(/^(.+?)\s[-–—]\s(.+)$/))
    .filter((match) => match && phraseMatch(match[1], artist))
    .map((match) => ({ album: match[2].trim() }));
  return uniqueAlbum(rows);
};

export const lookupAlbum = async ({
  artist,
  title,
  token = process.env.DISCOGS_TOKEN,
  discogsKey = process.env.DISCOGS_CONSUMER_KEY,
  discogsSecret = process.env.DISCOGS_SECRET,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  onError = () => {},
} = {}) => {
  if (!String(artist ?? '').trim() || !String(title ?? '').trim()) return null;
  const auth = { token, key: discogsKey, secret: discogsSecret };
  const hasDiscogsAuth = Boolean(token || (discogsKey && discogsSecret));
  const handlers = {
    deezer: ({ artist, title }) => fromDeezer({ artist, title }, fetchImpl),
    itunes: ({ artist, title }) => fromItunes({ artist, title }, fetchImpl),
    musicbrainz: ({ artist, title }) => fromMusicBrainz({ artist, title }, fetchImpl, sleep),
    discogs: ({ artist, title }) => fromDiscogs({ artist, title }, fetchImpl, auth),
  };
  for (const provider of ALBUM_PROVIDERS) {
    try {
      if (provider === 'discogs' && !hasDiscogsAuth) continue;
      const album = await handlers[provider]({ artist, title });
      if (album) return { album, source: provider };
    } catch (error) {
      onError(provider, error);
    }
  }
  return null;
};

const deezerAlbumTracks = async ({ artist, album }, fetchImpl) => {
  const search = await json(fetchImpl, `https://api.deezer.com/search/album?q=${encodeURIComponent(`${artist} ${album}`)}`);
  const first = search.data?.[0];
  if (!first) return [];
  const data = await json(fetchImpl, `https://api.deezer.com/album/${first.id}`);
  const tracks = [];
  for (const track of data.tracks?.data ?? []) {
    try {
      const full = await json(fetchImpl, `https://api.deezer.com/track/${track.id}`);
      tracks.push({
        artist: (data.artist ?? {}).name, album: data.title, title: full.title ?? track.title,
        duration: full.duration ?? track.duration ?? 0, preview: full.preview, source: 'deezer',
      });
    } catch {
      // brak jednego podglądu nie przerywa szukania całego albumu
    }
  }
  return tracks;
};

const deezerTrackSearch = async ({ artist, title }, fetchImpl) => {
  const query = [artist, title].filter(Boolean).join(' ');
  if (!query) return [];
  const url = `https://api.deezer.com/search/track?q=${encodeURIComponent(query)}&limit=25`;
  const data = await json(fetchImpl, url);
  return (data.data ?? []).map((item) => ({
    artist: (item.artist ?? {}).name, album: (item.album ?? {}).title, title: item.title,
    duration: item.duration ?? 0, preview: item.preview, source: 'deezer',
  }));
};

const itunesTracks = async ({ artist, album, title }, fetchImpl) => {
  const query = [artist, album || title].filter(Boolean).join(' ');
  if (!query) return [];
  const url = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=song&limit=25&country=PL`;
  const data = await json(fetchImpl, url);
  return (data.results ?? [])
    .filter((item) => {
      if (!phraseMatch(item.artistName, artist)) return false;
      if (album) return phraseMatch(item.collectionName, album);
      return !title || phraseMatch(item.trackName, title);
    })
    .map((item) => ({
      artist: item.artistName, title: item.trackName, album: item.collectionName,
      duration: Math.round((item.trackTimeMillis ?? 0) / 1000), preview: item.previewUrl, source: 'itunes',
    }));
};

export const findTracks = async ({
  artist,
  title = '',
  album = '',
  token = process.env.DISCOGS_TOKEN,
  discogsKey = process.env.DISCOGS_CONSUMER_KEY,
  discogsSecret = process.env.DISCOGS_SECRET,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  onError = () => {},
} = {}) => {
  if (!String(artist ?? '').trim()) return [];
  let albumName = String(album ?? '').trim();
  const albumGiven = Boolean(albumName);
  if (!albumName && String(title ?? '').trim()) {
    const found = await lookupAlbum({ artist, title, token, discogsKey, discogsSecret, fetchImpl, sleep, onError });
    albumName = found?.album ?? '';
  }
  const seen = new Set();
  const candidates = [];
  const collect = async (query) => {
    for (const provider of TRACK_PROVIDERS) {
      try {
        const tracks =
          provider === 'deezer'
            ? query.album
              ? await deezerAlbumTracks({ artist, album: query.album }, fetchImpl)
              : await deezerTrackSearch({ artist, title: query.title ?? '' }, fetchImpl)
            : await itunesTracks({ artist, album: query.album, title: query.title ?? '' }, fetchImpl);
        for (const track of tracks) {
          const key = `${clean(track.artist)}|${clean(track.title)}|${clean(track.album)}`;
          if (!track.title || !track.preview || seen.has(key)) continue;
          seen.add(key);
          candidates.push(track);
        }
      } catch (error) {
        onError(provider, error);
      }
    }
  };
  if (albumName) await collect({ album: albumName });
  if (candidates.length === 0 && (!albumGiven || String(title ?? '').trim())) {
    await collect({ title: String(title ?? '').trim() });
  }
  return candidates;
};
