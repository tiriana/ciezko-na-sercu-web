#!/usr/bin/env node
/**
 * Streszczenie odcinka i nazwy wejść z modelu językowego.
 *
 * Wysyła transkrypt z osią czasu i listę wejść, a w zamian dostaje streszczenie
 * oraz krótkie nazwy wejść. Wpisuje tylko to, czego brakuje: streszczenie, gdy
 * jest puste, i etykiety wejść, które są surowym tekstem z transkryptu albo
 * znacznikiem `#TODO`. Ręcznie napisane etykiety zostają nietknięte. Wejścia
 * dodane w edytorze leżą w `data/overrides` — ich `#TODO` naprawiamy w miejscu,
 * a nie przez usunięcie wpisu.
 *
 * Modele wybiera `scripts/lib/llm.mjs`: katalog z API dostawcy, losowa kolejność
 * i karencja po 429 — ten skrypt nie zna nazw dostawców.
 *
 *   node scripts/enrich-episode.mjs [--episodes <id|slug,...>] [--limit N] [--model groq:model,...] [--force] [--write]
 */
import { readFile, readdir, writeFile } from 'node:fs/promises';

import { isTechnicalTitle } from '../site/src/lib/titles.ts';
import { askJson, describeCandidates } from './lib/llm.mjs';
import { generateTopicLabels, looksRaw, needsLabel, normalizeLabel } from './lib/topic-labels.mjs';
import { scaleOf } from './lib/timeline.mjs';
import { hasSpeechNear } from './lib/weak-topics.mjs';
import { frozenEpisodes } from './frozen.mjs';

const CHUNK_CHARS = 9000;
const SUMMARY_MIN = 120;
const SUMMARY_MAX = 1200;

const args = new Map();
for (let index = 2; index < process.argv.length; index += 1) {
  const token = process.argv[index];
  if (!token.startsWith('--')) continue;
  const next = process.argv[index + 1];
  if (next && !next.startsWith('--')) {
    args.set(token.slice(2), next);
    index += 1;
  } else args.set(token.slice(2), 'true');
}

const write = args.has('write');
const force = args.has('force');
const relabelRaw = args.has('relabel-raw');
const limit = Number.parseInt(args.get('limit') ?? '0', 10) || 0;
const model = args.get('model') ?? process.env.ENRICH_MODELS ?? '';
const wanted = String(args.get('episodes') ?? '')
  .split(/[\s,]+/)
  .map((value) => value.trim())
  .filter(Boolean);

const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));
const round = (value) => Math.round(value * 100) / 100;

// `--model groq:openai/gpt-oss-120b,openrouter` tylko zawęża losowanie z modułu
// (przydatne przy diagnozie); bez tego flagi wchodzą wszyscy dostawcy z kluczem.
const available = await describeCandidates({ models: model });
if (available.length === 0) {
  console.error(
    'Brak modeli do użycia. Ustaw GROQ_API_KEY, GEMINI_API_KEY, OPENROUTER_API_KEY albo CLOUDFLARE_API_KEY (+ CLOUDFLARE_ACCOUNT_ID).'
  );
  process.exit(1);
}

const catalog = await readJson('data/catalog.json');
const byKey = new Map();
for (const episode of catalog.episodes) {
  byKey.set(episode.id, episode);
  for (const slug of episode.slugs ?? [episode.slug]) byKey.set(slug, episode);
}

const stamp = (seconds) => {
  const total = Math.max(0, Math.round(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
};

// Darmowe tiery liczą tokeny na minutę, a pełny transkrypt bywa większy niż cały
// limit (Groq: 8000 TPM). Dlatego najpierw streszczamy kolejne fragmenty osobno,
// a dopiero z notatek powstaje streszczenie odcinka i nazwy wejść.
const splitChunks = (transcript) => {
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

const notesPrompt = (episode, chunk) =>
  [
    `Audycja „Ciężko na sercu" (Trójka) z ${episode.date}, fragment ${stamp(chunk.start)}–${stamp(chunk.end)}.`,
    '',
    'TRANSKRYPT FRAGMENTU:',
    chunk.text,
    '',
    'Streść ten fragment w 2–3 zdaniach: o czym prowadzący mówi, jakie zespoły, płyty i wydarzenia wymienia. Bez wstępów.',
    'Odpowiedz wyłącznie JSON-em: {"note": "..."}',
  ].join('\n');

const finalPrompt = (episode, notes, topics, needsTitle = false) => {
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

// Kredyty bierzemy z tych fragmentów, w których pada przedstawienie się, wydawca,
// gość albo realizacja — reszta transkryptu to muzyka i tematy.
const CREDITS_ROLES = new Set(['prowadzący', 'wydawca', 'producent', 'gość', 'realizacja', 'autor']);
const creditsPrompt = (episode, transcript) => {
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

// Model pytamy przez moduł: on wybiera kandydata, mierzy czas i zapisuje karencję
// po 429. Tutaj zostaje tylko limit tokenów właściwy dla zadania.
const askNotes = (prompt) => askJson(prompt, { models: model, maxTokens: 300, temperature: 0.2 });
const askOverview = (prompt) => askJson(prompt, { models: model, maxTokens: 2000, temperature: 0.2 });
const askCredits = (prompt) => askJson(prompt, { models: model, maxTokens: 800, temperature: 0.2 });

const selected = [];
if (wanted.length > 0) {
  for (const key of wanted) {
    const episode = byKey.get(key);
    if (episode) {
      selected.push(episode);
      continue;
    }
    // Ręcznie wygodniej podać krótki uuid; przy niejednoznacznym prefiksie
    // lepiej się zatrzymać niż zgadnąć odcinek.
    const matches = catalog.episodes.filter((item) => item.id.startsWith(key));
    if (matches.length === 1) {
      selected.push(matches[0]);
      continue;
    }
    console.error(
      matches.length > 1
        ? `Niejednoznaczny prefiks ${key}: ${matches.map((item) => item.id.slice(0, 8)).join(', ')}`
        : `Nieznany odcinek: ${key}`
    );
    process.exit(1);
  }
} else {
  for (const name of (await readdir('data/episodes')).filter((file) => file.endsWith('.json'))) {
    const episode = byKey.get(name.replace(/\.json$/, ''));
    if (episode) selected.push(episode);
  }
}

let processed = 0;
let updated = 0;
const frozen = frozenEpisodes();

for (const entry of selected) {
  if (limit > 0 && processed >= limit) break;

  const episodePath = `data/episodes/${entry.id}.json`;
  let episode;
  try {
    episode = await readJson(episodePath);
  } catch {
    continue;
  }

  const topics = episode.topics ?? [];
  const overridePath = `data/overrides/${entry.id}.json`;
  let override = await readJson(overridePath).catch(() => null);
  const addedTopics = override?.addTopics ?? [];
  // Edytor zapisuje poprawki jako `newLabel` w `override.topics` — tam `#TODO`
  // dopisuje się na końcu gotowego opisu („… #TODO popraw ten opis”).
  const labelFixes = (override?.topics ?? []).filter((fix) => fix.newLabel !== undefined);
  const currentLabel = (topic, kind) => (kind === 'newLabel' ? topic.newLabel : topic.label);
  const needsSummary = force || !episode.summary;
  const relabel = (frozen.has(entry.id) ? [] : [
    ...topics.map((topic) => ({ topic, kind: 'episode' })),
    ...addedTopics.map((topic) => ({ topic, kind: 'added' })),
    ...labelFixes.map((topic) => ({ topic, kind: 'newLabel' })),
  ]).filter(({ topic, kind }) => {
    const text = currentLabel(topic, kind);
    // Wejścia dopisane automatem to surowe zdania z transkryptu — zawsze dostają nazwę.
    if (kind === 'added') return needsLabel(text) || looksRaw(text);
    return needsLabel(text) || (relabelRaw && looksRaw(text));
  });
  const promptTopics = [...topics, ...addedTopics].filter(
    (topic, index, all) => all.findIndex((other) => other.start === topic.start) === index
  );
  const needsCredits = (episode.credits ?? []).length === 0;
  // Tytuł techniczny bez nieoficjalnego to znak, że redakcja go jeszcze nie nadała —
  // wtedy proponujemy własny, żeby odcinek nie nazywał się „godz. 00:06”.
  const unofficial = (await readJson('data/titles.json').catch(() => ({ titles: {} }))).titles?.[entry.id];
  const needsTitle = !unofficial && isTechnicalTitle(entry.title);
  const weakPath = `data/artifacts/${entry.id}/weak-topics.json`;
  const weakFile = await readJson(weakPath).catch(() => null);
  const weakCandidates = weakFile?.markers ?? [];
  const weakPending = weakCandidates.length > 0 && !frozen.has(entry.id);
  if (!needsSummary && relabel.length === 0 && !needsCredits && !needsTitle && !weakPending) continue;

  const rawTranscript = await readJson(`data/transcripts/${entry.id}.json`).catch(() => null);
  if (!rawTranscript) {
    console.log(`— ${entry.slug}: brak transkryptu`);
    continue;
  }
  const peaksInfo = (await readJson('data/peaks/index.json').catch(() => null))?.episodes?.[entry.id];
  const spansArtifact = await readJson(`data/artifacts/${entry.id}/speech-spans.json`).catch(() => null);
  const scale = scaleOf({ episode, peaksInfo, spans: spansArtifact });
  const transcript =
    scale === 1
      ? rawTranscript
      : {
          ...rawTranscript,
          segments: (rawTranscript.segments ?? []).map((segment) => ({
            ...segment,
            start: segment.start * scale,
            end: segment.end * scale,
          })),
        };

  // Notatki z całego transkryptu i odpowiedź zbiorcza służą streszczeniu i tytułowi.
  // Etykiety wejść pytamy osobno, z ich własnych fragmentów transkryptu, żeby nie
  // powstawały ogólniki z notatek całej audycji.
  const needsWholePicture = needsSummary || needsTitle;
  const notes = [];
  if (needsWholePicture) {
    try {
      for (const chunk of splitChunks(transcript)) {
        const note = await askNotes(notesPrompt(entry, chunk));
        const text = String(note.data?.note ?? '').trim();
        if (text) notes.push({ start: chunk.start, end: chunk.end, text });
      }
    } catch (error) {
      console.error(`— ${entry.slug}: notatki — ${error.message}`);
      continue;
    }
  }

  let answer = {};
  if (needsWholePicture) {
    try {
      answer = (await askOverview(finalPrompt(entry, notes, promptTopics, needsTitle))).data ?? {};
    } catch (error) {
      console.error(`— ${entry.slug}: ${error.message}`);
      continue;
    }
  }

  const summary = String(answer.summary ?? '').trim();
  const usableSummary = summary.length >= SUMMARY_MIN && summary.length <= SUMMARY_MAX;
  console.log(`${write ? '+' : '·'} ${entry.slug}`);
  if (usableSummary && needsSummary) console.log(`   streszczenie: ${summary}`);
  else if (needsSummary) console.log(`   streszczenie odrzucone (${summary.length} znaków)`);

  const relabelSet = new Set(relabel.map((item) => item.topic));
  const allCurrentLabels = [
    ...topics.map((topic) => topic.label),
    ...addedTopics.map((topic) => topic.label),
    ...labelFixes.map((topic) => topic.newLabel),
  ].filter((label) => String(label ?? '').trim());
  const labelCounts = new Map();
  for (const label of allCurrentLabels) {
    const key = normalizeLabel(label);
    const entry = labelCounts.get(key);
    if (entry) entry.count += 1;
    else labelCounts.set(key, { label, count: 1 });
  }
  const takenLabels = [
    ...topics.filter((topic) => !relabelSet.has(topic)).map((topic) => topic.label),
    ...addedTopics.filter((topic) => !relabelSet.has(topic)).map((topic) => topic.label),
    ...labelFixes.filter((topic) => !relabelSet.has(topic)).map((topic) => topic.newLabel),
    ...[...labelCounts.values()].filter((entry) => entry.count > 1).map((entry) => entry.label),
  ];

  const labelTasks = relabel.map(({ topic, kind }, index) => ({
    key: `${kind}:${index}`,
    topic,
    current: currentLabel(topic, kind),
  }));
  const generated = labelTasks.length > 0
    ? await generateTopicLabels({
        episode: entry,
        transcript,
        tasks: labelTasks,
        usedLabels: takenLabels,
        models: model,
        log: (line) => console.log(`   etykieta ${line}`),
      })
    : { labels: new Map(), failures: new Map() };
  const usedGenerated = new Set(
    [...takenLabels, ...[...generated.labels.values()].map((item) => item.label)].map(normalizeLabel)
  );
  let fallbackSeq = 0;
  const fallbackLabel = () => {
    let label;
    do {
      fallbackSeq += 1;
      label = `Wejście ${fallbackSeq}`;
    } while (usedGenerated.has(normalizeLabel(label)));
    usedGenerated.add(normalizeLabel(label));
    return label;
  };

  const changed = [];
  const reviewedMoves = [];
  let episodeLabelChanged = false;
  let overrideLabelChanged = false;
  for (const [index, { topic, kind }] of relabel.entries()) {
    const current = currentLabel(topic, kind);
    let label = generated.labels.get(`${kind}:${index}`)?.label ?? null;
    if (!label && kind !== 'newLabel' && needsLabel(current)) {
      label = fallbackLabel();
    }
    if (!label || label === current) continue;
    changed.push(`${topic.start}: ${label}`);
    // Wspólny placeholder bywa kluczem wielu wejść naraz — przeniesienie go
    // przypisałoby „ok” do pierwszego z brzegu, więc zostawiamy taki wpis w spokoju.
    if (!/^#TODO - wygeneruj opis znacznika$/i.test(String(current).trim())) {
      reviewedMoves.push({ from: `p:${normalizeLabel(current)}`, to: `p:${normalizeLabel(label)}` });
    }
    if (!write) continue;
    if (kind === 'newLabel') {
      topic.newLabel = label;
      overrideLabelChanged = true;
    } else if (kind === 'added') {
      topic.label = label;
      overrideLabelChanged = true;
    } else {
      topic.label = label;
      episodeLabelChanged = true;
    }
  }
  for (const line of changed) console.log(`   ${line}`);

  const weakRemaining = [];
  let weakChanged = false;
  if (weakPending) {
    const weakTasks = [];
    for (const candidate of weakCandidates) {
      const start = Number(candidate.start);
      if (!Number.isFinite(start)) continue;
      if (!hasSpeechNear(transcript, start, 20)) {
        console.log(`   odrzucono słabe wejście ${start}: brak mowy w transkrypcie`);
        weakChanged = true;
        continue;
      }
      weakTasks.push({ key: `weak:${start}`, topic: { start, end: candidate.end }, current: '', candidate });
    }
    const weakLabels = weakTasks.length > 0
      ? await generateTopicLabels({
          episode: entry,
          transcript,
          tasks: weakTasks,
          usedLabels: [
            ...allCurrentLabels,
            ...(episode.topics ?? []).map((topic) => topic.label),
            ...(override?.addTopics ?? []).map((topic) => topic.label),
            ...[...generated.labels.values()].map((item) => item.label),
          ],
          models: model,
          log: (line) => console.log(`   etykieta ${line}`),
        })
      : { labels: new Map(), failures: new Map() };
    for (const { key, candidate } of weakTasks) {
      const start = Number(candidate.start);
      const label = weakLabels.labels.get(key)?.label ?? null;
      if (!label) {
        weakRemaining.push(candidate);
        continue;
      }
      console.log(`   + wejście ${start}: ${label}`);
      weakChanged = true;
      if (!write) continue;
      const existing = [...(episode.topics ?? []), ...(override?.addTopics ?? [])].some(
        (topic) => Math.abs(Number(topic.start) - start) <= 0.5
      );
      if (existing) continue;
      if (!override) override = { version: 1, tracks: [], topics: [], addTracks: [], addTopics: [] };
      override.addTopics = [...(override.addTopics ?? []), { start: round(start), label }].sort(
        (left, right) => Number(left.start) - Number(right.start)
      );
      overrideLabelChanged = true;
    }
    if (write && weakChanged) {
      await writeFile(weakPath, `${JSON.stringify({ version: 1, markers: weakRemaining }, null, 2)}\n`);
      updated += 1;
    }
  }

  // Kredyty uzupełniamy tylko w odcinku, który ich nie ma — ręcznej listy nie ruszamy.
  let credits = null;
  if (needsCredits) {
    try {
      if (transcript?.segments?.length) {
        const response = (await askCredits(creditsPrompt(episode, transcript))).data ?? {};
        const seen = new Set();
        credits = (response.credits ?? [])
          .map((item) => ({
            role: String(item.role ?? '').trim().toLowerCase(),
            name: String(item.name ?? '').trim(),
            time: Number(item.time),
            quote: String(item.quote ?? '').trim().slice(0, 200),
          }))
          .filter((item) => CREDITS_ROLES.has(item.role) && item.name.length >= 3 && Number.isFinite(item.time))
          .filter((item) => {
            const key = `${item.role}|${item.name.toLowerCase()}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          });
        // Model bywa niekonsekwentny przy stałych osobach audycji, a te są znane:
        // jeśli w transkrypcie jest nazwisko, kredyt musi się pojawić.
        const known = [
          // Tylko nazwisko: transkrypt dzieli zdania w środku imienia i nazwiska.
          { role: 'prowadzący', pattern: /Szubrych\w*/i, name: 'Jarek Szubrycht' },
          { role: 'wydawca', pattern: /Owczar\w*/i, name: 'Mariusz Owczarek' },
        ];
        for (const person of known) {
          const segment = (transcript.segments ?? []).find((item) => person.pattern.test(item.text ?? ''));
          if (!segment) continue;
          credits = credits ?? [];
          const existing = credits.find((item) => item.role === person.role);
          // Model oddaje przypadki gramatyczne („Owczarka”), więc przy znanych osobach
          // mianownik z projektu ma pierwszeństwo przed tym, co zwróci odpowiedź.
          if (existing) {
            existing.name = person.name;
            existing.time = Math.round(segment.start);
            existing.quote = String(segment.text).trim().slice(0, 200);
          } else {
            credits.push({
              role: person.role,
              name: person.name,
              time: Math.round(segment.start),
              quote: String(segment.text).trim().slice(0, 200),
            });
          }
        }

        if (credits.length > 0) {
          for (const item of credits) console.log(`   ${item.role}: ${item.name} (${item.time} s)`);
        } else {
          credits = null;
        }
      }
    } catch (error) {
      console.error(`   kredyty: ${error.message}`);
      credits = null;
    }
  }

  // Tytuł nieoficjalny zapisujemy obok odcinka, w `titles.json` — tam trzyma je edytor.
  let proposedTitle = null;
  if (needsTitle) {
    const candidate = String(answer.title ?? '').trim().replace(/^["„”]+|["„”]+$/g, '');
    const words = candidate.split(/\s+/).filter(Boolean).length;
    if (candidate.length >= 12 && words >= 3 && words <= 10 && !isTechnicalTitle(candidate)) {
      proposedTitle = candidate;
      console.log(`   tytuł: ${candidate}`);
    } else {
      console.log(`   tytuł odrzucony: „${candidate.slice(0, 60)}”`);
    }
  }

  if (write && proposedTitle) {
    const titles = await readJson('data/titles.json').catch(() => ({ version: 1, titles: {} }));
    titles.titles = titles.titles ?? {};
    if (!titles.titles[entry.id]) {
      titles.titles[entry.id] = {
        title: proposedTitle,
        kind: 'unofficial',
        originalTitle: entry.title,
        note: 'Tytuł nieoficjalny wygenerowany z transkryptu (AI).',
      };
      await writeFile('data/titles.json', `${JSON.stringify(titles, null, 2)}\n`);
      updated += 1;
    }
  }

  if (write && overrideLabelChanged && override) {
    await writeFile(overridePath, `${JSON.stringify(override, null, 2)}\n`);
    updated += 1;
  }

  // Zmiana etykiety zmienia klucz znacznika „ok” — przenosimy go, żeby po
  // naprawie #TODO odcinek nie wyglądał na pozbawiony recenzji.
  if (write && reviewedMoves.length > 0) {
    const reviewed = await readJson('data/reviewed.json').catch(() => ({ version: 1, episodes: {} }));
    const marks = reviewed.episodes?.[entry.id];
    let touched = false;
    for (const move of reviewedMoves) {
      if (!marks || move.from === move.to || !(move.from in marks)) continue;
      marks[move.to] = true;
      delete marks[move.from];
      touched = true;
    }
    if (touched) await writeFile('data/reviewed.json', `${JSON.stringify(reviewed, null, 2)}\n`);
  }

  if (write && (episodeLabelChanged || (usableSummary && needsSummary) || credits)) {
    if (usableSummary && needsSummary) episode.summary = summary;
    if (credits) episode.credits = credits;
    await writeFile(episodePath, `${JSON.stringify(episode, null, 2)}\n`);
    updated += 1;
  }
  processed += 1;
}

console.log(`\nOdcinków: ${processed}, zapisanych: ${updated}${write ? '' : ' (bez --write nic nie zapisano)'}`);
