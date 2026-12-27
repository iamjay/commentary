// @ts-check
'use strict';

/**
 * @typedef {import('./book').Lines} Lines
 * @typedef {import('./book').Entry} Entry
 * @typedef {'ok' | 'moved' | 'stale' | 'missing'} Status  FORMAT.md defines these.
 * @typedef {{ lines: Lines, status: Status }} Placement
 */

/** @param {Lines} lines @param {number} by @returns {Lines} */
const shifted = ([first, last], by) => [first + by, last + by];

/**
 * Finds an entry in the current lines of its file, or null when there is no file.
 * @param {Entry} entry @param {string[] | null} source @returns {Placement}
 */
function place({ lines: said, anchor }, source) {
  if (!source) return { lines: said, status: 'missing' };
  if (!anchor) return { lines: said, status: said[1] <= source.length ? 'ok' : 'stale' };

  const matches = ([first, last]) => first >= 1 && last <= source.length
    && source[first - 1].trim() === anchor.first && source[last - 1].trim() === anchor.last;

  if (matches(said)) return { lines: said, status: 'ok' };
  for (let distance = 1; distance <= Math.max(source.length, said[1]); distance++) {
    for (const by of [-distance, distance]) {
      const at = shifted(said, by);
      if (matches(at)) return { lines: at, status: 'moved' };
    }
  }
  return { lines: said, status: 'stale' };
}

/**
 * Where a range of offsets is after an edit. VS Code moves its decorations by itself, but does
 * not say where they went. Text typed at either edge stays outside. The answer is null when the
 * range was replaced along with text around it, as when a file changes on disk.
 * @param {{ from: number, to: number }} range
 * @param {{ rangeOffset: number, rangeLength: number, text: string }} change
 * @returns {{ from: number, to: number } | null}
 */
function shift({ from, to }, { rangeOffset: at, rangeLength, text }) {
  const end = at + rangeLength, by = text.length - rangeLength;
  if (at <= from && end >= to && (at < from || end > to) && end > from) return null;
  const start = end <= from ? from + by : Math.min(at, from);
  const stop = at >= to ? to : end <= to ? to + by : at + text.length;
  return { from: start, to: Math.max(start, stop) };
}

/**
 * Where lines of the commentary's own version are now, judging by the nearest entry we could find.
 * @param {Lines} lines @param {{ entry: Entry, placed: Placement }[]} marks  those of the same file
 */
function translate(lines, marks) {
  const distance = ({ entry: { lines: [first, last] } }) => lines[0] >= first && lines[0] <= last ? 0
    : Math.min(Math.abs(first - lines[0]), Math.abs(last - lines[0]));
  const nearest = marks.filter(m => m.placed.status === 'ok' || m.placed.status === 'moved')
    .sort((a, b) => distance(a) - distance(b))[0];
  return nearest ? shifted(lines, nearest.placed.lines[0] - nearest.entry.lines[0]) : lines;
}

module.exports = { place, shift, translate };
