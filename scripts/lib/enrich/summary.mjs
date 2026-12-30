import path from 'node:path';

import { isTechnicalTitle } from '../../../site/src/lib/titles.ts';
import { askJson } from '../llm.mjs';
import { readJson, writeJson } from './io.mjs';
import { CREDITS_ROLES, creditsPrompt, finalPrompt, notesPrompt, splitChunks } from './prompts.mjs';
import { transcriptFor } from './transcript-state.mjs';

const SUMMARY_MIN = 120;
const SUMMARY_MAX = 1200;

const knownCredits = (credits, transcript) => {
  const known = [
    // Tylko nazwisko: transkrypt dzieli zdania w środku imienia i nazwiska.
    { role: 'prowadzący', pattern: /Szubrych\w*/i, name: 'Jarek Szubrycht' },
    { role: 'wydawca', pattern: /Owczar\w*/i, name: 'Mariusz Owczarek' },
  ];
  let result = credits;
  for (const person of known) {
    const segment = (transcript.segments ?? []).find((item) => person.pattern.test(item.text ?? ''));
    if (!segment) continue;
    result = result ?? [];
    const existing = result.find((item) => item.role === person.role);
    if (existing) {
      existing.name = person.name;
      existing.time = Math.round(segment.start);
      existing.quote = String(segment.text).trim().slice(0, 200);
    } else {
      result.push({
        role: person.role,
        name: person.name,
        time: Math.round(segment.start),
        quote: String(segment.text).trim().slice(0, 200),
      });
    }
  }
  return result;
};

const resolveCredits = async (state, transcript) => {
  if (!transcript?.segments?.length) return null;
  try {
    const response = (await askJson(creditsPrompt(state.entry, transcript), {
      models: state.opts.model,
      maxTokens: 800,
      temperature: 0.2,
    })).data ?? {};
    const seen = new Set();
    const parsed = (response.credits ?? [])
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
    const credits = knownCredits(parsed, transcript);
    if (credits && credits.length > 0) {
      for (const item of credits) console.log(`   ${item.role}: ${item.name} (${item.time} s)`);
      return credits;
    }
    return null;
  } catch (error) {
    console.error(`   kredyty: ${error.message}`);
    return null;
  }
};

const buildOverview = async (state, transcript, promptTopics, needsSummary, needsTitle) => {
  const needsWholePicture = needsSummary || needsTitle;
  const notes = [];
  if (needsWholePicture) {
    try {
      for (const chunk of splitChunks(transcript)) {
        const note = await askJson(notesPrompt(state.entry, chunk), {
          models: state.opts.model,
          maxTokens: 300,
          temperature: 0.2,
        });
        const text = String(note.data?.note ?? '').trim();
        if (text) notes.push({ start: chunk.start, end: chunk.end, text });
      }
    } catch (error) {
      console.error(`— ${state.slug}: notatki — ${error.message}`);
      return null;
    }
  }
  let answer = {};
  if (needsWholePicture) {
    try {
      const prompt = finalPrompt(state.entry, notes, promptTopics, needsTitle, state.opts.relabelRaw);
      answer = (await askJson(prompt, { models: state.opts.model, maxTokens: 2000, temperature: 0.2 })).data ?? {};
    } catch (error) {
      console.error(`— ${state.slug}: ${error.message}`);
      return null;
    }
  }
  const summary = String(answer.summary ?? '').trim();
  const usableSummary = summary.length >= SUMMARY_MIN && summary.length <= SUMMARY_MAX;
  if (needsSummary) {
    if (usableSummary) console.log(`   streszczenie: ${summary}`);
    else console.log(`   streszczenie odrzucone (${summary.length} znaków)`);
  }
  return { answer, summary, usableSummary };
};

const proposeTitle = (answer) => {
  const candidate = String(answer.title ?? '').trim().replace(/^["„”]+|["„”]+$/g, '');
  const words = candidate.split(/\s+/).filter(Boolean).length;
  if (candidate.length >= 12 && words >= 3 && words <= 10 && !isTechnicalTitle(candidate)) {
    console.log(`   tytuł: ${candidate}`);
    return candidate;
  }
  console.log(`   tytuł odrzucony: „${candidate.slice(0, 60)}”`);
  return null;
};

const saveTitle = async (state, proposedTitle) => {
  const titlesPath = path.join(state.root, 'data/titles.json');
  const titles = await readJson(titlesPath, { version: 1, titles: {} });
  titles.titles = titles.titles ?? {};
  if (titles.titles[state.id]) return;
  titles.titles[state.id] = {
    title: proposedTitle,
    kind: 'unofficial',
    originalTitle: state.entry.title,
    note: 'Tytuł nieoficjalny wygenerowany z transkryptu (AI).',
  };
  await writeJson(titlesPath, titles);
  if (!state.written.includes('titles')) state.written.push('titles');
};

export const runSummary = async (state) => {
  const { episode, entry, override } = state;
  const unofficial = (await readJson(path.join(state.root, 'data/titles.json'), { titles: {} })).titles?.[state.id];
  const needsSummary = state.opts.force || !episode.summary;
  const needsCredits = (episode.credits ?? []).length === 0;
  const needsTitle = !unofficial && isTechnicalTitle(entry.title);
  if (!needsSummary && !needsCredits && !needsTitle) return;
  const transcript = await transcriptFor(state);
  if (!transcript) return;
  const promptTopics = [...(episode.topics ?? []), ...(override.addTopics ?? [])].filter(
    (topic, index, all) => all.findIndex((other) => other.start === topic.start) === index
  );
  const overview = await buildOverview(state, transcript, promptTopics, needsSummary, needsTitle);
  if (overview === null) return;
  const credits = needsCredits ? await resolveCredits(state, transcript) : null;
  const proposedTitle = needsTitle ? proposeTitle(overview.answer) : null;
  if (state.write && proposedTitle) await saveTitle(state, proposedTitle);
  if (overview.usableSummary && needsSummary) episode.summary = overview.summary;
  if (credits) episode.credits = credits;
};
