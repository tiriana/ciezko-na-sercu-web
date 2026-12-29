import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

import { flushState, reloadState } from './state.mjs';
import { trackCandidates } from './tracks.mjs';

const run = promisify(execFile);

export const runContext = async (state) => {
  const candidates = trackCandidates({ episode: state.episode, override: state.override, marks: state.marks });
  if (candidates.length === 0) return;
  await flushState(state);
  const python = process.env.SPANS_PYTHON || 'python3';
  const script = path.join(state.root, 'scripts/resolve_tracks.py');
  const args = [script, '--episode', state.id, ...(state.write ? ['--write'] : [])];
  try {
    const { stdout, stderr } = await run(python, args, { cwd: state.root, maxBuffer: 16 * 1024 * 1024 });
    if (stdout.trim()) process.stdout.write(stdout);
    if (stderr.trim()) process.stderr.write(stderr);
  } catch (error) {
    console.error(`  kontekst: błąd — ${error.message}`);
    if (error.stderr?.trim()) process.stderr.write(error.stderr);
    return;
  }
  if (state.write) await reloadState(state);
};
