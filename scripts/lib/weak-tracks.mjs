import { findTrackGaps, toWeakTracks } from './track-gaps.mjs';
import { isDismissedGap } from './weak-dismissed.mjs';

export const findWeakTracks = ({ peaks, speech = [], starts = [], perSec, dismissed = [] } = {}) =>
  toWeakTracks(findTrackGaps(peaks, { speech, starts, ...(perSec ? { perSec } : {}) })).filter(
    (marker) => !isDismissedGap(dismissed, marker.from, marker.start)
  );
