#!/usr/bin/env node
/** Liczy z góry waveformy brakujące w cache lokalnego edytora (.cache/peaks), od najnowszych.
 * Wymaga działającego edytora: `npm run edytor`, potem `npm run edytor:waveformy [-- --limit N]`. */

const base = `http://localhost:${process.env.PORT ?? 4330}`;
const limitArg = process.argv.indexOf('--limit');
const limit = limitArg > 0 ? Number(process.argv[limitArg + 1]) : Infinity;

const { episodes } = await (await fetch(`${base}/api/episodes`)).json();
const todo = episodes.filter((entry) => entry.audioUrl).slice(0, limit);
for (const [index, entry] of todo.entries()) {
  const started = Date.now();
  const response = await fetch(`${base}/api/peaks?id=${entry.id}`);
  const seconds = Math.round((Date.now() - started) / 1000);
  console.log(`${index + 1}/${todo.length} ${entry.date} ${response.ok ? 'ok' : `błąd ${response.status}`} (${seconds} s)`);
  await response.arrayBuffer();
}
