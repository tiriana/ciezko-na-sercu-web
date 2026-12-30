const round = (value) => Math.round(value * 100) / 100;

const rangeOf = (value) => {
  const from = Number(value?.from ?? value?.start);
  const start = Number(value?.start);
  const rawTo = Number(value?.to ?? value?.end ?? (start > from ? start : undefined));
  if (!Number.isFinite(from)) return null;
  const to = Number.isFinite(rawTo) && rawTo > from ? rawTo : from + 0.01;
  return { from, to };
};

export const isDismissedGap = (dismissed, from, to) =>
  (dismissed ?? []).some((item) => {
    const range = rangeOf(item);
    return range !== null && range.from < to && range.to > from;
  });

export const addDismissedRange = (dismissed, marker) => {
  const next = rangeOf(marker);
  if (!next) return dismissed;
  const ranges = [...(dismissed ?? []).map(rangeOf).filter(Boolean), next].sort((a, b) => a.from - b.from);
  const merged = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last && range.from <= last.to) last.to = Math.max(last.to, range.to);
    else merged.push({ ...range });
  }
  return merged.map((range) => ({ from: round(range.from), to: round(range.to) }));
};
