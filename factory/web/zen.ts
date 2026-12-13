// zen.js, a dashboard script (DASHBOARD_SCRIPTS in src/dashboard.ts) right before board.js, built
// from web/zen.ts into dist/web/: Zen's lamps (the ship's computer of Blake's 7) at the right end of
// the board's Landed today header. A small octagonal screen of ten lamps: the bar in the middle,
// which stays at rest, and nine small lamps that spell, in binary, how many Tasks landed today in
// every workspace (before the search and the workspace filter), up to 511 (all nine lit). The lamps
// change together on a redraw, with no transition, animation or timer, and a click does nothing.
// The screen is an image for a screen reader: its label and its title say the count in words. It
// reads nothing and keeps no state: board.js passes the count on every render. A classic script,
// loaded in order with defer, sharing the page's globals with the others. This file has no import
// or export on purpose: the compiler keeps it a script, so its top-level names stay the page's
// globals.
'use strict';

// The lamps on Zen's screen: the bar, then the nine small ones (app.css places them).
const COORD_ZEN_LIGHTS = 10;
// The most the nine small lamps spell: every lamp lit.
const COORD_ZEN_MAX = 511;
// The small lamps in reading order, as a page is read: the two above the bar, the four down the
// right, then below the bar the two upper ones (left, right) and last the lower one between them.
// Reading position k (0 first) is small lamp COORD_ZEN_READING[k] (in child order after the bar)
// and holds bit 8 - k of the number they spell, so the highest bit comes first.
const COORD_ZEN_READING = [4, 5, 0, 1, 2, 3, 6, 8, 7];

// The nine small lamps (in child order) lit for count: its 9 low bits read in COORD_ZEN_READING's
// order, the first the largest bit; a count above COORD_ZEN_MAX lights them all, below 0 none.
function coordZenPattern(count: number): boolean[] {
  const shown = Math.max(0, Math.min(COORD_ZEN_MAX, Math.floor(count)));
  const pattern = Array.from({ length: COORD_ZEN_READING.length }, () => false);
  COORD_ZEN_READING.forEach((light, position) => {
    pattern[light] = ((shown >> (8 - position)) & 1) === 1;
  });
  return pattern;
}

// Zen's screen for count, the Tasks landed today: COORD_ZEN_LIGHTS lamps, the first the bar (never
// on), then the nine small ones, each on as coordZenPattern says. role img with its label and
// title "Zen: N landed today", N the count itself (not capped).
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
