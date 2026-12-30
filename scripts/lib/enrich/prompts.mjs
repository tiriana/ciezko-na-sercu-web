import { needsLabel } from '../topic-labels.mjs';

const CHUNK_CHARS = 9000;

export const stamp = (seconds) => {
  const total = Math.max(0, Math.round(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
};

export const splitChunks = (transcript) => {
  const chunks = [];
  let current = [];
  let used = 0;
  for (const segment of transcript.segments ?? []) {
    const line = `[${stamp(segment.start)}] ${String(segment.text ?? '').trim()}`;
    if (current.length > 0 && used + line.length > CHUNK_CHARS) {
      chunks.push(current);
      current = [];
      used = 0;
    }
    current.push({ line, start: segment.start, end: segment.end });
    used += line.length + 1;
  }
  if (current.length > 0) chunks.push(current);
  return chunks.map((entries) => ({
    start: entries[0].start,
    end: entries[entries.length - 1].end,
    text: entries.map((entry) => entry.line).join('\n'),
  }));
};

export const notesPrompt = (episode, chunk) =>
  [
    `Audycja „Ciężko na sercu" (Trójka) z ${episode.date}, fragment ${stamp(chunk.start)}–${stamp(chunk.end)}.`,
    '',
    'TRANSKRYPT FRAGMENTU:',
    chunk.text,
    '',
    'Streść ten fragment w 2–3 zdaniach: o czym prowadzący mówi, jakie zespoły, płyty i wydarzenia wymienia. Bez wstępów.',
    'Odpowiedz wyłącznie JSON-em: {"note": "..."}',
  ].join('\n');

export const finalPrompt = (episode, notes, topics, needsTitle = false, relabelRaw = false) => {
  const entries = topics
    .map((topic) => {
      const label = needsLabel(topic.label) || relabelRaw ? '' : String(topic.label).trim();
      return `${topic.start}–${topic.end ?? topic.start}${label ? `: ${label}` : ''}`;
    })
    .join('\n');

  const tracks = (episode.tracks ?? [])
    .filter((track) => track.title)
    .map((track) => `- ${track.artist ?? '?'} — ${track.title}${track.album ? ` (${track.album})` : ''}`)
    .join('\n');

  return [
    `Odcinek audycji „Ciężko na sercu" (Trójka) z ${episode.date}, tytuł: ${episode.title}.`,
    '',
    'WEJŚCIA (start–koniec w sekundach):',
    entries || '(brak)',
    '',
    'UTWORY W ODCINKU (wykonawca — tytuł — album):',
    tracks || '(brak)',
    '',
    'NOTATKI Z KOLEJNYCH FRAGMENTÓW:',
    notes.map((note) => `[${stamp(note.start)}–${stamp(note.end)}] ${note.text}`).join('\n') || '(brak)',
    '',
    'Zadania:',
    '1. "summary": 3–5 zdań streszczenia odcinka po polsku — o czym była audycja, jakie płyty i zespoły, co je łączy. Bez wstępów typu „w tym odcinku".',
    ...(needsTitle
      ? ['2. "title": tytuł odcinka na stronę (4–8 słów), oddający główny temat — bez cudzysłowów, bez daty i godziny, bez „Ciężko na sercu”.']
      : []),
    '',
    'Zasady:',
    '- Wykonawców, tytuły i albumy bierz wyłącznie z listy utworów i notatek; nie zgaduj ani nie poprawiaj pisowni nazw własnych.',
    '- Jeśli czegoś nie ma w materiale, pomiń to zamiast domyślać się.',
    '',
    needsTitle
      ? 'Odpowiedz wyłącznie JSON-em: {"summary": "...", "title": "..."}'
      : 'Odpowiedz wyłącznie JSON-em: {"summary": "..."}',
  ].join('\n');
};

export const CREDITS_ROLES = new Set(['prowadzący', 'wydawca', 'producent', 'gość', 'realizacja', 'autor']);

export const creditsPrompt = (episode, transcript) => {
  const hints = /(prowadz|wydaj|wydawc|producent|realizac|zaprosi|gości|gość|wita|kłania|montaż|reżyser)/i;
  const excerpts = (transcript.segments ?? [])
    .filter((segment) => hints.test(segment.text ?? ''))
    .slice(0, 40)
    .map((segment) => `[${Math.round(segment.start)}] ${String(segment.text).trim()}`)
    .join('\n');
  return [
    `Audycja „Ciężko na sercu" (Trójka) z ${episode.date}.`,
    '',
    'FRAGMENTY TRANSKRYPTU, W KTÓRYCH MOWA O OSOBACH (czas w sekundach):',
    excerpts || '(brak)',
    '',
    'Zadanie: wypisz osoby odpowiedzialne za audycję i gości, których prowadzący wymienia.',
    'Rola musi być jedną z: prowadzący, wydawca, producent, gość, realizacja, autor.',
    '"time" to sekunda, w której pada ta informacja; "quote" to krótki cytat z transkryptu (do 160 znaków).',
    'Bierz wyłącznie osoby wprost wymienione; nie zgaduj imion ani nazwisk.',
    '',
    'Odpowiedz wyłącznie JSON-em: {"credits": [{"role": "prowadzący", "name": "...", "time": 0, "quote": "..."}]}',
  ].join('\n');
};
