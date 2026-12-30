export const isGap = (value) => {
  const text = String(value ?? '').trim();
  return /#TODO/i.test(text) || /^Wejście \d+$/.test(text) || text === '';
};

export const isTrackGap = (track) =>
  Boolean(track?.unrecognized) || isGap(track?.artist) || isGap(track?.title);

export const isTopicGap = (topic) => isGap(topic?.label);
