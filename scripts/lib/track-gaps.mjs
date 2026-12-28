// Cisze w środku bloków muzyki bez znacznika w pobliżu — typowe przejście między
// dwoma utworami puszczonymi jeden po drugim. Waveform ma 100 słupków na sekundę.
export const PEAKS_PER_SEC = 100;

const lowRuns = (peaks, level, minSec) => {
  const runs = [];
  let from = null;
  for (let index = 0; index <= peaks.length; index += 1) {
    const low = index < peaks.length && peaks[index] < level;
    if (low && from === null) from = index;
    if (!low && from !== null) {
      if ((index - from) / PEAKS_PER_SEC >= minSec) runs.push([from / PEAKS_PER_SEC, index / PEAKS_PER_SEC]);
      from = null;
    }
  }
  return runs;
};

export const findTrackGaps = (peaks, { speech, starts, level = 35, minSec = 0.8, margin = 2 }) =>
  lowRuns(peaks, level, minSec).filter(([from, to]) => {
    if (speech.some((span) => span.start < to + 1 && span.end > from - 1)) return false;
    return !starts.some((start) => start >= from - margin && start <= to + margin);
  });

export const toWeakMarkers = (gaps) =>
  gaps.map(([from, to]) => ({
    start: Math.round(to * 100) / 100,
    from: Math.round(from * 100) / 100,
    silence: Math.round((to - from) * 100) / 100,
  }));
