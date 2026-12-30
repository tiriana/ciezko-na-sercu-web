#!/usr/bin/env node
/**
 * Uzupełnia odcinek: słabe utwory i wejścia, playlista Radia, kontekst, Shazam,
 * albumy, etykiety wejść, streszczenie, tytuł i kredyty, a na końcu porządki.
 *
 *   node scripts/enrich.mjs <id|slug>... [--pending] [--rotate N] [--only etap,etap] [--write]
 */
import { frozenEpisodes } from './frozen.mjs';
import { runAlbums } from './lib/enrich/albums.mjs';
import { parseArgs, STAGES } from './lib/enrich/cli.mjs';
import { runContext } from './lib/enrich/context.mjs';
import { loadCatalog, resolveKeys } from './lib/enrich/io.mjs';
import { allNotOkTargets, nonFrozenTargets, pendingTargets, rotationTargets, stateIsFullyOk } from './lib/enrich/pending.mjs';
import { runPrune } from './lib/enrich/prune.mjs';
import { runRadio } from './lib/enrich/radio.mjs';
import { createState, flushState, hasChanges } from './lib/enrich/state.mjs';
import { runSummary } from './lib/enrich/summary.mjs';
import { collectRelabel } from './lib/enrich/topic-work.mjs';
import { runTopics } from './lib/enrich/topics.mjs';
import { runWeak } from './lib/enrich/weak.mjs';

const USAGE =
  'Użycie: node scripts/enrich.mjs <id|slug>... [--pending] [--all-not-ok] [--all-non-frozen] [--rotate N] [--include-partial] [--only etap,etap] [--limit N] [--min 25] [--model ...] [--force] [--relabel-raw] [--write] [--json] [--list]';

const STEPS = {
  weak: runWeak,
  radio: runRadio,
  context: runContext,
  shazam: async (state) => (await import('./lib/enrich/shazam.mjs')).runShazam(state),
  albums: runAlbums,
  topics: runTopics,
  summary: runSummary,
  prune: runPrune,
};

const selectTargets = async ({ root, opts, catalog, byKey }) => {
  const frozen = frozenEpisodes(root);
  if (opts.wanted.length > 0) return resolveKeys(catalog, byKey, opts.wanted);
  if (opts.rotate > 0) return rotationTargets({ catalog, frozen, size: opts.rotate });
  if (opts.allNonFrozen) return nonFrozenTargets({ catalog, frozen });
  if (opts.pending) return pendingTargets({ root, catalog, frozen, opts });
  return allNotOkTargets({ root, catalog });
};

const runEpisode = async ({ root, entry, opts, frozen }) => {
  const state = await createState({ root, entry, opts, frozen });
  if (!state) {
    console.error(`${entry.date} ${entry.id.slice(0, 8)}: brak opracowania odcinka`);
    return { missing: true };
  }
  const todoRepair =
    collectRelabel({ episode: state.episode, override: state.override, relabelRaw: Boolean(opts.relabelRaw), frozen: true }).length > 0;
  if (stateIsFullyOk(state) && !todoRepair) {
    console.log(`${entry.date} ${entry.id.slice(0, 8)}: pominięte — wszystkie znaczniki mają „ok”`);
    return { skipped: true };
  }
  if (state.frozen && !opts.includePartial && !todoRepair) {
    console.log(`${entry.date} ${entry.id.slice(0, 8)}: pominięte — odcinek ma znaczniki „ok” (użyj --include-partial)`);
    return { skipped: true };
  }
  console.log(`\n${entry.date} ${entry.slug} (${entry.id.slice(0, 8)})`);
  const requested = opts.only.length > 0 ? STAGES.filter((name) => opts.only.includes(name)) : STAGES;
  const steps = state.frozen && !opts.includePartial ? requested.filter((name) => name === 'topics') : requested;
  let failed = 0;
  for (const name of steps) {
    try {
      await STEPS[name](state);
    } catch (error) {
      console.error(`  ${name}: ${error.message}`);
      failed += 1;
    }
  }
  const changed = hasChanges(state);
  await flushState(state);
  if (state.written.length > 0) console.log(`  zapisano: ${state.written.join(', ')}`);
  else if (!opts.write && changed) console.log('  bez --write nic nie zapisano');
  if (opts.json) {
    console.log(
      JSON.stringify({
        episodeId: state.id,
        saved: state.written,
        weakTracks: state.weakTrackCount,
        candidates: state.candidatesCount,
      })
    );
  }
  return { failed, saved: state.written.length > 0 };
};

const main = async () => {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    console.error(USAGE);
    process.exit(1);
  }
  if (opts.wanted.length === 0 && !opts.pending && !opts.allNotOk && !opts.allNonFrozen && opts.rotate === 0) {
    console.error(USAGE);
    process.exit(1);
  }
  const root = process.cwd();
  const { catalog, byKey } = await loadCatalog(root);
  let targets;
  try {
    targets = await selectTargets({ root, opts, catalog, byKey });
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  if (opts.list) {
    for (const entry of targets) console.log(entry.id);
    return;
  }
  const frozen = frozenEpisodes(root);
  let processed = 0;
  let updated = 0;
  let failures = 0;
  for (const entry of targets) {
    if (opts.limit > 0 && processed >= opts.limit) break;
    const result = await runEpisode({ root, entry, opts, frozen });
    if (result.missing) failures += 1;
    if (result.skipped) continue;
    if (result.failed > 0) failures += result.failed;
    processed += 1;
    if (result.saved) updated += 1;
  }
  console.log(`\nOdcinków: ${processed}, zapisanych: ${updated}${opts.write ? '' : ' (bez --write nic nie zapisano)'}`);
  if (failures > 0) process.exit(1);
};

await main();
