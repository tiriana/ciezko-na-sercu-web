export const LABEL_MAX = 70;
const LABEL_WORDS = 8;
export const SPAN_CHARS = 1400;

export const normalizeLabel = (value) => String(value ?? '').normalize('NFC').trim().toLowerCase();

export const usableLabel = (label) => {
  const text = String(label ?? '').trim();
  if (!text || text.length > LABEL_MAX || /brak tytułu|\(brak|#TODO|\s\/\s/i.test(text)) return false;
  const words = text.split(/\s+/).length;
  return words >= 2 && words <= LABEL_WORDS;
};

const fold = (value) =>
  String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const properNames = (label) => {
  const words = String(label ?? '').match(/[\p{L}\p{N}][\p{L}\p{N}'’.-]*/gu) ?? [];
  return words.filter((word, index) => {
    if (!/\p{Lu}/u.test(word)) return false;
    if (index === 0 && !/^\p{Lu}{2,}$/u.test(word) && !/\p{Lu}/u.test(word.slice(1))) return false;
    return true;
  });
};

const grounded = (evidence, spanText) => {
  const quote = fold(evidence);
  return quote.length >= 4 && ` ${fold(spanText)} `.includes(` ${quote} `);
};

const namesGrounded = (label, spanText, neighbors) => {
  const neighborText = [neighbors?.previous, neighbors?.next].filter(Boolean).join(' ');
  const haystack = fold(`${spanText} ${neighborText}`);
  return properNames(label).every((name) => {
    const folded = fold(name);
    return !folded || haystack.includes(folded.length > 5 ? folded.slice(0, 5) : folded);
  });
};

const neighborBlock = (neighbors) => {
  const lines = [neighbors?.previous, neighbors?.next].filter(Boolean);
  if (lines.length === 0) return [];
  return [
    '',
    'SĄSIEDNIE UTWORY (do pisowni nazw):',
    ...(neighbors?.previous ? [`- poprzedni: ${neighbors.previous}`] : []),
    ...(neighbors?.next ? [`- następny: ${neighbors.next}`] : []),
  ];
};

export const batchPrompt = (episode, batch, forbidden) => {
  const hasRemovable = batch.some((item) => item.removable);
  const blocks = batch
    .map((item, index) =>
      [
        `WEJŚCIE ${index + 1} (start=${item.start.toFixed(2)})${item.removable ? ' — DO SPRAWDZENIA' : ''}`,
        'TRANSKRYPT FRAGMENTU:',
        item.span.context,
        ...neighborBlock(item.neighbors),
        ...(item.draft
          ? ['', `OBECNY OPIS (szkic do poprawy): ${item.draft}`, 'Skróć ten szkic bez dodawania faktów spoza niego.']
          : []),
      ].join('\n')
    )
    .join('\n\n');
  const used = [...forbidden.values()];
  return [
    `Audycja „Ciężko na sercu" (Trójka) z ${episode.date}.`,
    '',
    'Dla każdego poniższego wejścia nazwij tylko to, o czym mówi JEGO WŁASNY fragment transkryptu.',
    'Zasady:',
    '- Etykieta po polsku: 2–6 słów, maks. 60 znaków, jeden najważniejszy temat.',
    '- Każda etykieta musi być inna; nie nadawaj tej samej nazwy kilku wejściom.',
    '- Nie wyliczaj płyt ani zespołów; nazwy własne bierz z danego fragmentu albo z listy sąsiednich utworów i zapisuj je dokładnie tak, jak tam.',
    '- Jeśli fragment zapowiada lub omawia utwór z listy sąsiednich, wykonawcę, tytuł i album zapisz według tej listy, nawet gdy transkrypt przekręca nazwę.',
    '- Jeśli pada nazwa wykonawcy lub zespołu, zostaw ją i dopisz, czego dotyczy (płyta, koncert, anegdota) — nie kończ na samym gatunku.',
    '- "evidence" to dosłowny, ciągły cytat z TRANSKRYPTU tego wejścia (bez czasu), na którym oparłeś etykietę.',
    ...(hasRemovable
      ? [
          '- Wejścia oznaczone „DO SPRAWDZENIA” to tylko kandydaci: jeśli w ich fragmencie jest osobne wejście, nadaj etykietę jak wyżej; jeśli to ciągła mowa bez osobnego tematu, zwróć zamiast pola "label" pole "remove": true (bez "evidence").',
        ]
      : []),
    ...(used.length ? [`- Nie używaj ponownie etykiet: ${used.map((label) => `„${label}”`).join(', ')}.`] : []),
    '',
    blocks,
    '',
    hasRemovable
      ? 'Odpowiedz wyłącznie JSON-em: {"labels":[{"start":267.41,"label":"...","evidence":"..."},{"start":500,"remove":true}]}'
      : 'Odpowiedz wyłącznie JSON-em: {"labels":[{"start":267.41,"label":"...","evidence":"..."}]}',
  ].join('\n');
};

export const validate = (payload, batch, forbidden) => {
  const accepted = [];
  const rejected = [];
  const items = Array.isArray(payload?.labels) ? payload.labels : [];
  for (const item of batch) {
    const fail = (reason) => rejected.push({ ...item, reason });
    const match = items.find((entry) => Math.abs(Number(entry.start) - item.start) < 0.06);
    if (!match) {
      fail('brak odpowiedzi');
      continue;
    }
    if (match.remove === true) {
      if (!item.removable) fail('nie można usuwać ręcznie dodanego wejścia');
      else accepted.push({ ...item, remove: true });
      continue;
    }
    const label = String(match.label ?? '').trim();
    const evidence = String(match.evidence ?? '').replace(/\[\d+:\d+\]/g, ' ').trim();
    const key = normalizeLabel(label);
    if (!usableLabel(label)) fail(`nieużywalna etykieta „${label.slice(0, 60)}”`);
    else if (forbidden.has(key)) fail(`powtórzona etykieta „${label}”`);
    else if (!grounded(evidence, item.span.text)) fail('cytat spoza fragmentu');
    else if (!namesGrounded(label, item.span.text, item.neighbors)) fail('nazwa własna spoza fragmentu');
    else {
      forbidden.set(key, label);
      accepted.push({ ...item, label, evidence });
    }
  }
  return { accepted, rejected };
};
