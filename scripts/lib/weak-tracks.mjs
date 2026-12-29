import { findTrackGaps, toWeakTracks } from './track-gaps.mjs';

export const findWeakTracks = ({ peaks, speech = [], starts = [], perSec } = {}) =>
  toWeakTracks(findTrackGaps(peaks, { speech, starts, ...(perSec ? { perSec } : {}) }));
