import { findTrackGaps, toWeakMarkers } from './track-gaps.mjs';

export const findWeakMarkers = ({ peaks, speech = [], starts = [], perSec } = {}) =>
  toWeakMarkers(findTrackGaps(peaks, { speech, starts, ...(perSec ? { perSec } : {}) }));
