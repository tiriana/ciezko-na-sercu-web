import { resolveAlias } from '../../../lib/aliases.mjs';
import { splitTags, tagId } from './tags.ts';
import type { Aliases, Episode, TagTypes } from './schema.ts';
import type { Override } from './schema.ts';

// Porównujemy po NFC: ten sam tytuł bywa zapisany raz z literą złożoną, raz rozłożoną
// (ö jako jeden znak albo o + diakrytyk), a to ta sama nazwa.
const normalizeText = (value: string) => value.normalize('NFC').trim().toLowerCase();

// Pole niepodane w poprawce nie zawęża dopasowania — inaczej każda korekta startu
// musiałaby powtarzać album, którego nie chcemy ruszać.
const sameText = (left: string | null, right: string | undefined) =>
  right === undefined || normalizeText(left ?? '') === normalizeText(right);

// Warianty mogą wskazywać jeden na drugi, więc idziemy łańcuchem. Reguła żyje
// w `lib/aliases.mjs`, bo ten sam łańcuch rozwiązuje edytor online i `npm run check`.
export { resolveAlias };

// Po podstawieniu kanonicznej etykiety dwa tagi mogą się zlać w jeden: zostaje pierwszy,
// a czas wejścia z drugiego wypełnia lukę, jeśli pierwszy go nie miał.
function mergeAliases(tags: Episode['tags'], aliases: Aliases, types: TagTypes): Episode['tags'] {
  const merged = new Map<string, Episode['tags'][number]>();
  for (const tag of tags) {
    const label = resolveAlias(tag.label, aliases);
    const id = label === tag.label ? tag.id : tagId(label);
    const type = types[label] ?? tag.type;
    const current = merged.get(id);
    if (!current) {
      merged.set(id, { ...tag, id, label, type });
      continue;
    }
    if (current.at === undefined && tag.at !== undefined) current.at = tag.at;
  }
  return [...merged.values()];
}

// Shazam czasem nie zna wykonawcy ("None") albo dzieli ten sam utwór na dwa bloki.
// Bez tego na stronie widać „None" i dwa razy ten sam tytuł pod rząd. Kolejne
// znaczniki tego samego wykonawcy i tytułu (nawet z ciszą między nimi) to jeden wpis.
export function sanitizeEpisode(episode: Episode): void {
  episode.tags = episode.tags.filter((tag) => tag.label !== 'None' && tag.label !== 'null');
  episode.tracks = episode.tracks.map((track) => ({
    ...track,
    artist: track.artist && track.artist !== 'None' && track.artist !== 'null' ? track.artist : null,
  }));

  const merged: Episode['tracks'] = [];
  const topicStarts = episode.topics.map((topic) => topic.start);
  const namedTrack = (track: Episode['tracks'][number]) => {
    const artist = normalizeText(track.artist ?? '');
    const title = normalizeText(track.title ?? '');
    return artist !== '' && title !== '' && !artist.startsWith('#todo') && !title.startsWith('#todo');
  };
  for (const track of episode.tracks) {
    const previous = merged.at(-1);
    const separatedByTopic =
      previous &&
      topicStarts.some((start) => start > previous.start + 0.001 && start < track.start - 0.001);
    const sameTrack =
      previous &&
      !separatedByTopic &&
      namedTrack(previous) &&
      namedTrack(track) &&
      normalizeText(previous.artist ?? '') === normalizeText(track.artist ?? '') &&
      normalizeText(previous.title ?? '') === normalizeText(track.title ?? '');
    if (sameTrack) {
      if (track.end !== undefined) previous.end = track.end;
      previous.durationSec = (previous.durationSec ?? 0) + (track.durationSec ?? 0);
      continue;
    }
    merged.push(track);
  }
  episode.tracks = merged;

  // Temat bez długości to punkt: rozciągamy go do następnego tematu, żeby nie renderował „—”.
  episode.topics = episode.topics.filter((topic, index, all) => {
    if (topic.end === undefined || topic.end > topic.start) return true;
    const next = all[index + 1];
    if (next && next.start > topic.start) {
      topic.end = next.start;
      return true;
    }
    return false;
  });
}

function applyOverride(episode: Episode, override: Override): void {
  // Pliki poprawek z ręki bywają bez pustych sekcji — brak = brak zmian.
  const tracks = override.tracks ?? [];
  const addTracks = override.addTracks ?? [];
  const topics = override.topics ?? [];
  const addTopics = override.addTopics ?? [];
  const credits = override.credits ?? {};

  for (const fix of tracks) {
    const track = episode.tracks.find(
      (candidate) => sameText(candidate.artist, fix.artist) && sameText(candidate.title, fix.title) && sameText(candidate.album, fix.album)
    );
    if (!track) continue;
    if (fix.start !== undefined) track.start = fix.start;
    if (fix.durationSec !== undefined) track.durationSec = fix.durationSec;
    if (fix.end !== undefined) track.end = fix.end;
    if (fix.newArtist !== undefined) track.artist = fix.newArtist;
    if (fix.newTitle !== undefined) track.title = fix.newTitle;
    if (fix.newAlbum !== undefined) track.album = fix.newAlbum;
  }

  if (tracks.some((fix) => fix.hide)) {
    episode.tracks = episode.tracks.filter(
      (track) =>
        !tracks.some(
          (fix) =>
            fix.hide &&
            sameText(track.artist, fix.artist) &&
            sameText(track.title, fix.title) &&
            sameText(track.album, fix.album) &&
            // Ten sam utwór bywa rozpoznany dwa razy (Shazam); `start` zawęża ukrycie
            // do jednego wystąpienia, gdy poprawka go podaje.
            (fix.start === undefined || Math.abs(track.start - fix.start) < 0.01)
        )
    );
  }

  if (addTopics.length > 0) {
    episode.topics.push(
      ...addTopics.map((topic) => ({ start: topic.start, label: topic.label, ...(topic.end !== undefined ? { end: topic.end } : {}) }))
    );
    episode.topics.sort((left, right) => left.start - right.start);
  }

  for (const fix of topics) {
    const topic = episode.topics.find((candidate) => candidate.start === fix.time && sameText(candidate.label, fix.label));
    if (!topic) continue;
    if (fix.start !== undefined) topic.start = fix.start;
    if (fix.end !== undefined) topic.end = fix.end;
    if (fix.newLabel) topic.label = fix.newLabel;
  }

  if (addTracks.length > 0) {
    episode.tracks.push(
      ...addTracks.map((track) => ({
        // Puste pola znaczą „nie wiem”, a nie „pusty tekst” — strona pokazuje wtedy
        // „wykonawca nierozpoznany” / „tytuł nierozpoznany”.
        artist: track.artist || null,
        title: track.title || null,
        album: track.album ?? null,
        start: track.start,
        end: track.end ?? (track.durationSec ? track.start + track.durationSec : undefined),
        durationSec: track.durationSec,
        ...(track.unrecognized ? { unrecognized: true } : {}),
      }))
    );
    episode.tracks.sort((left, right) => left.start - right.start);
  }

  if (topics.some((fix) => fix.hide)) {
    episode.topics = episode.topics.filter(
      (topic) => !topics.some((fix) => fix.hide && fix.time === topic.start && sameText(topic.label, fix.label))
    );
  }

  const rename = credits.rename ?? {};
  if (credits.replace) {
    episode.credits = credits.replace.map((credit) => ({ ...credit }));
  } else if (Object.keys(rename).length > 0) {
    episode.credits = episode.credits.map((credit) => ({ ...credit, name: rename[credit.name] ?? credit.name }));
  }
}

/** Ręczne poprawki, warianty nazw i czyszczenie danych — kolejność ma znaczenie. */
/**
 * Znaczniki `#TODO` to placeholdery z edytora — czasem zostają obok wpisu, który
 * powstał później w tym samym miejscu. Taki duplikat nie wnosi nic i tylko straszy
 * na stronie, więc go usuwamy: utwór wypada, gdy nachodzi na nazwany utwór,
 * wejście — gdy dzieli czas z opisanym wejściem.
 */
function dropTodoDuplicates(episode: Episode): void {
  const isTodo = (text: string | undefined) => /^#TODO/i.test((text ?? '').trim());
  const named = episode.tracks.filter((track) => !isTodo(track.title));
  episode.tracks = episode.tracks.filter((track) => {
    if (!isTodo(track.title)) return true;
    const end = track.end ?? track.start + (track.durationSec ?? 0);
    return !named.some((other) => {
      const otherEnd = other.end ?? other.start + (other.durationSec ?? 0);
      const overlap = Math.min(end, otherEnd) - Math.max(track.start, other.start);
      return overlap >= (end - track.start) * 0.5;
    });
  });

  const labelled = episode.topics.filter((topic) => !isTodo(topic.label));
  episode.topics = episode.topics.filter((topic) => {
    if (!isTodo(topic.label)) return true;
    return !labelled.some((other) => Math.abs(other.start - topic.start) <= 2);
  });
}

export function mergeEpisode(episode: Episode, options: { override?: Override; aliases?: Aliases; types?: TagTypes }): Episode {
  const { override, aliases = {}, types = {} } = options;
  if (override) applyOverride(episode, override);
  // Najpierw rozbijamy zlepione etykiety („A & B”, skład koncertu), potem dopiero
  // podstawiamy aliasy — inaczej alias musiałby znać każdą kombinację składu.
  episode.tags = mergeAliases(splitTags(episode.tags), aliases, types);
  episode.credits = episode.credits.map((credit) => ({ ...credit, name: resolveAlias(credit.name, aliases) }));
  dropTodoDuplicates(episode);
  sanitizeEpisode(episode);
  return episode;
}
