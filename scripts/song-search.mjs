#!/usr/bin/env node
import { readFileSync } from 'node:fs';

import { findTracks, lookupAlbum } from './lib/song-search.mjs';

const input = JSON.parse(readFileSync(0, 'utf8') || '{}');
const onError = (provider, error) => console.error(`${provider}: ${error.message}`);
const result = input.op === 'tracks' ? await findTracks({ ...input, onError }) : await lookupAlbum({ ...input, onError });
process.stdout.write(`${JSON.stringify(result)}\n`);
