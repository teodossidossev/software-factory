// zen.js, Zen's lamps: they show today's landings across all workspaces, before the board filters.
// The count is capped at 511 in the lamps. The accessible label gives the full count.
'use strict';

const COORD_ZEN_LIGHTS = 10;
const COORD_ZEN_MAX = 511;
// app.css positions lamps by child order. Index 0 is the first small lamp after the bar.
// List the indices in screen reading order so the first lamp you read shows the highest bit.
const COORD_ZEN_READING = [4, 5, 0, 1, 2, 3, 6, 8, 7];

function coordZenPattern(count: number): boolean[] {
  const shown = Math.max(0, Math.min(COORD_ZEN_MAX, Math.floor(count)));
  const pattern = Array.from({ length: COORD_ZEN_READING.length }, () => false);
  COORD_ZEN_READING.forEach((light, position) => {
    pattern[light] = ((shown >> (8 - position)) & 1) === 1;
  });
  return pattern;
}

function coordZen(count: number): HTMLElement {
  const zen = el('span', 'coord-zen');
  const words = `Zen: ${count} landed today`;
  zen.setAttribute('role', 'img');
  zen.setAttribute('aria-label', words);
  zen.setAttribute('title', words);
  const pattern = coordZenPattern(count);
  zen.append(el('i', 'bar'), ...pattern.map((on) => el('i', on ? 'on' : undefined)));
  return zen;
}
