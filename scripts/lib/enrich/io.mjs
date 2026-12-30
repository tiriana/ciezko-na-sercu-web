import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const round = (value) => Math.round(value * 100) / 100;

export const readJson = async (file, fallback = null) => {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
};

export const writeJson = async (file, value) => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
};

export const loadCatalog = async (root) => {
  const catalog = await readJson(path.join(root, 'data/catalog.json'), { episodes: [] });
  const byKey = new Map();
  for (const entry of catalog.episodes ?? []) {
    byKey.set(entry.id, entry);
    for (const slug of entry.slugs ?? [entry.slug]) byKey.set(slug, entry);
  }
  return { catalog, byKey };
};

export const resolveKeys = (catalog, byKey, keys) => {
  const selected = [];
  for (const key of keys) {
    const exact = byKey.get(key);
    if (exact) {
      selected.push(exact);
      continue;
    }
    const matches = (catalog.episodes ?? []).filter((entry) => entry.id.startsWith(key));
    if (matches.length === 1) {
      selected.push(matches[0]);
      continue;
    }
    const detail = matches.length > 1 ? `Niejednoznaczny prefiks ${key}: ${matches.map((entry) => entry.id.slice(0, 8)).join(', ')}` : `Nieznany odcinek: ${key}`;
    throw new Error(detail);
  }
  return selected;
};
