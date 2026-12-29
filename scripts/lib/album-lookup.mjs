const PROVIDERS = ['deezer', 'itunes', 'musicbrainz', 'discogs'];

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
  const data = await json(fetchImpl, url, {
    headers: { 'user-agent': 'ciezko-na-sercu-web/1.0 (https://github.com/tiriana/ciezko-na-sercu-web)' },
  });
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
    headers: {
      'user-agent': 'ciezko-na-sercu-web/1.0 (https://github.com/tiriana/ciezko-na-sercu-web)',
      authorization,
    },
  });
  const rows = (data.results ?? [])
    .map((item) => String(item.title ?? ''))
    .filter(Boolean)
    .map((label) => {
      const match = label.match(/^(.+?)\s[-–—]\s(.+)$/);
      if (!match || !phraseMatch(match[1], artist)) return null;
      return { album: match[2].trim() };
    })
    .filter(Boolean);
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
  for (const provider of PROVIDERS) {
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
