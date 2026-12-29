import { askJson } from './llm.mjs';

export const LABEL_MAX = 70;
const LABEL_WORDS = 8;
// Darmowy tier Groqa liczy 8000 tokenów/min — większa paczka od razu kończy się 429.
const BATCH_CHARS = 3200;
const SPAN_CHARS = 1400;
const round = (value) => Math.round(value * 100) / 100;
const stamp = (seconds) => {
  const total = Math.max(0, Math.round(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
};
export const normalizeLabel = (value) => String(value ?? '').normalize('NFC').trim().toLowerCase();

export const needsLabel = (label) => {
  const text = String(label ?? '').trim();
  return !text || /#TODO/i.test(text) || /^Wejście \d+$/.test(text);
};
export const looksRaw = (label) => {
  const text = String(label ?? '').trim();
  return text.length > 70 || (/[.!?…]$/.test(text) && text.split(/\s+/).length > 14);
};
export const draftLabel = (label) =>
  String(label ?? '').replace(/#TODO[^\n]*/gi, ' ').replace(/\s+/g, ' ').trim();
export const usableLabel = (label) => {
  const text = String(label ?? '').trim();
  if (!text || text.length > LABEL_MAX || /brak tytułu|\(brak|#TODO|\s\/\s/i.test(text)) return false;
  const words = text.split(/\s+/).length;
  return words >= 2 && words <= LABEL_WORDS;
};
const fold = (value) =>
  String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
export const topicSpan = (transcript, topic) => {
  const start = Number(topic.start);
  const end = Number(topic.end);
  const to = Number.isFinite(end) && end > start ? end : start + 120;
  const lines = [];
  let used = 0;
  for (const segment of transcript?.segments ?? []) {
    const text = String(segment.text ?? '').trim();
    if (!text || segment.end < start || segment.start > to) continue;
    const line = `[${stamp(segment.start)}] ${text}`;
    if (lines.length > 0 && used + line.length > SPAN_CHARS) break;
    lines.push(line);
    used += line.length + 1;
  }
  return {
    start,
    end: to,
    text: lines.map((line) => line.replace(/^\[[^\]]+\]\s*/, '')).join(' '),
    context: lines.join('\n'),
  };
};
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
const namesGrounded = (label, spanText) => {
  const haystack = fold(spanText);
  return properNames(label).every((name) => {
    const folded = fold(name);
    return !folded || haystack.includes(folded.length > 5 ? folded.slice(0, 5) : folded);
  });
};
const batchPrompt = (episode, batch, forbidden) => {
  const blocks = batch
    .map((item, index) =>
      [
        `WEJŚCIE ${index + 1} (start=${item.start.toFixed(2)})`,
        'TRANSKRYPT FRAGMENTU:',
        item.span.context,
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
    '- Nie wyliczaj płyt ani zespołów; nazwy własne bierz wyłącznie z danego fragmentu i zostaw ich pisownię.',
    '- Jeśli pada nazwa wykonawcy lub zespołu, zostaw ją i dopisz, czego dotyczy (płyta, koncert, anegdota) — nie kończ na samym gatunku.',
    '- "evidence" to dosłowny, ciągły cytat z TRANSKRYPTU tego wejścia (bez czasu), na którym oparłeś etykietę.',
    ...(used.length ? [`- Nie używaj ponownie etykiet: ${used.map((label) => `„${label}”`).join(', ')}.`] : []),
    '',
    blocks,
    '',
    'Odpowiedz wyłącznie JSON-em: {"labels":[{"start":267.41,"label":"...","evidence":"..."}]}',
  ].join('\n');
};

const batches = (items) => {
  const result = [];
  let current = [];
  let used = 0;
  for (const item of items) {
    const size = item.span.context.length + (item.draft?.length ?? 0) + 220;
    if (current.length > 0 && used + size > BATCH_CHARS) {
      result.push(current);
      current = [];
      used = 0;
    }
    current.push(item);
    used += size;
  }
  if (current.length > 0) result.push(current);
  return result;
};

const validate = (payload, batch, forbidden) => {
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
    const label = String(match.label ?? '').trim();
    const evidence = String(match.evidence ?? '').replace(/\[\d+:\d+\]/g, ' ').trim();
    const key = normalizeLabel(label);
    if (!usableLabel(label)) fail(`nieużywalna etykieta „${label.slice(0, 60)}”`);
    else if (forbidden.has(key)) fail(`powtórzona etykieta „${label}”`);
    else if (!grounded(evidence, item.span.text)) fail('cytat spoza fragmentu');
    else if (!namesGrounded(label, item.span.text)) fail('nazwa własna spoza fragmentu');
    else {
      forbidden.set(key, label);
      accepted.push({ ...item, label, evidence });
    }
  }
  return { accepted, rejected };
};
export const generateTopicLabels = async (options) => {
  const { episode, transcript, tasks, usedLabels = [], models = '', ask = askJson, pauseMs = 0, log = () => {} } = options;
  const forbidden = new Map();
  for (const label of usedLabels) {
    const key = normalizeLabel(label);
    if (key) forbidden.set(key, String(label).trim());
  }
  let pending = tasks
    .map((task) => ({
      ...task,
      start: round(Number(task.topic.start)),
      span: topicSpan(transcript, task.topic),
      draft: needsLabel(task.current) ? draftLabel(task.current) : '',
    }))
    .filter((task) => Number.isFinite(task.start) && task.span.text);
  const labels = new Map();
  const failures = new Map();
  for (let round = 0; round < 2 && pending.length > 0; round += 1) {
    const retry = [];
    let call = 0;
    for (const batch of batches(pending)) {
      if (call > 0 && pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
      call += 1;
      let payload = {};
      try {
        const answer = await ask(batchPrompt(episode, batch, forbidden), {
          models,
          maxTokens: Math.max(1200, Math.min(3000, batch.length * 320)),
          temperature: 0.2,
        });
        payload = answer.data ?? {};
      } catch (error) {
        for (const item of batch) {
          failures.set(item.key, error.message);
          log(`${item.start}: błąd — ${error.message}`);
        }
        continue;
      }
      const result = validate(payload, batch, forbidden);
      for (const item of result.accepted) {
        labels.set(item.key, { label: item.label, evidence: item.evidence });
        failures.delete(item.key);
      }
      for (const item of result.rejected) {
        failures.set(item.key, item.reason);
        log(`${item.start}: odrzucone — ${item.reason}`);
        retry.push(item);
      }
    }
    pending = retry;
  }
  return { labels, failures };
};
