// @ts-check
'use strict';
const fs = require('fs');
const path = require('path');

const FORMAT = 'commentary/1';

/**
 * @typedef {[number, number]} Lines  An inclusive range of source lines, counted from 1.
 * @typedef {{ id: string, file: string, lines: Lines, anchor: { first: string, last: string } | null }} Entry
 * @typedef {{ path: string, json: any, title: string, files: Map<string, string>, chapters: Map<string, string>,
 *             entries: Entry[], repository: string | null }} Book
 */

/** The file is not a commentary this version can show. The message says why. */
class FormatError extends Error {}

/** @returns {Lines | null} */
function linesOf(value) {
  return Array.isArray(value) && value.length === 2 && value.every(Number.isInteger) && value[0] >= 1 && value[0] <= value[1]
    ? [value[0], value[1]] : null;
}

/**
 * Reads what the editor needs. The page draws the prose from `json`. FORMAT.md describes the format.
 * @param {string} file @param {string} text @returns {Book}
 */
function parse(file, text) {
  let json;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new FormatError(`It is not valid JSON: ${/** @type {Error} */ (e).message}`);
  }
  if (json?.format !== FORMAT) throw new FormatError(`The format is "${json?.format}", and this extension reads "${FORMAT}".`);
  const string = value => {
    if (typeof value !== 'string') throw new TypeError('not a string');
    return value;
  };
  try {
    const files = new Map(Object.entries(json.files).map(([key, value]) => [key, string(value)]));
    const chapters = json.parts.flatMap(part => part.chapters.map(c => c));
    const entries = chapters.flatMap(c => c.blocks.map(b => b)).filter(b => b.type === 'entry').map(b => {
      const id = string(b.id), lines = linesOf(b.lines);
      if (!files.has(b.file)) throw new FormatError(`Entry "${id}" is about "${b.file}", which is not in files.`);
      if (!lines) throw new FormatError(`Entry "${id}" has bad lines.`);
      return { id, file: b.file, lines, anchor: b.anchor ? { first: string(b.anchor.first), last: string(b.anchor.last) } : null };
    });
    const seen = new Set();
    for (const { id } of [...entries, ...chapters]) {
      if (seen.has(string(id))) throw new FormatError(`The id "${id}" is used more than once.`);
      seen.add(id);
    }
    return {
      path: file, json, title: string(json.title), files, entries,
      chapters: new Map(chapters.map(c => [c.id, string(c.title)])),
      repository: repositoryOf(file),
    };
  } catch (e) {
    if (e instanceof TypeError) throw new FormatError('A required field is missing or has the wrong type. Run `commentary check` on it.');
    throw e;
  }
}

const read = file => parse(file, fs.readFileSync(file, 'utf8'));

/** The repository the paths are relative to, or null when the file is not in one. */
function repositoryOf(file) {
  for (let at = path.dirname(file); ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, '.git'))) return at;
    if (at === path.dirname(at)) return null;
  }
}

module.exports = { FormatError, linesOf, parse, read };
