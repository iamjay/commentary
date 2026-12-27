'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { FormatError, parse, read } = require('../../src/book');
const { place, shift, translate } = require('../../src/placement');

const book = (over = {}) => ({ format: 'commentary/1', title: 'T', files: { A: 'a.kt' }, parts: [{ chapters: [{ id: 'c', title: 'C', blocks: [
  { type: 'text', markdown: 'x' }, { type: 'entry', id: 'e', file: 'A', lines: [1, 3], markdown: 'x' }, { type: 'later', odd: 1 }] }] }], ...over });
const parsed = value => parse('/nowhere/x.json', typeof value === 'string' ? value : JSON.stringify(value));

test('a book is read, with block types from the future left to the page', () => {
  const b = parsed(book());
  assert.deepEqual(b.entries, [{ id: 'e', file: 'A', lines: [1, 3], anchor: null }]);
  assert.equal(b.chapters.get('c'), 'C');
  assert.equal(b.repository, null);
});

test('the commentary on this repository is readable, and knows its repository', () => {
  const root = path.join(__dirname, '../../..');
  const b = read(path.join(root, 'examples/commentary-itself.commentary.json'));
  assert.equal(b.repository, root);
  for (const e of b.entries) {
    assert.equal(place(e, fs.readFileSync(path.join(root, b.files.get(e.file)), 'utf8').split('\n')).status, 'ok', e.id);
  }
});

test('a file that cannot be shown says why', () => {
  const entry = over => book({ parts: [{ chapters: [{ id: 'c', title: 'C', blocks: [{ type: 'entry', id: 'e', file: 'A', lines: [1, 1], ...over }] }] }] });
  for (const [value, why] of [['{', /not valid JSON/], [book({ format: 'commentary/2' }), /commentary\/2/], ['null', /undefined/], [book({ parts: 3 }), /required field/],
    [book({ title: 1 }), /required field/], [entry({ file: 'B' }), /not in files/], [entry({ lines: [3, 1] }), /bad lines/], [entry({ lines: [0, 1] }), /bad lines/],
    [entry({ id: 'c' }), /more than once/], [entry({ anchor: {} }), /required field/]]) {
    assert.throws(() => parsed(value), e => e instanceof FormatError && why.test(e.message), JSON.stringify(value));
  }
});

test('an entry is found where it is, near where it was, or not at all', () => {
  const entry = (lines, first = 'a {', last = '}') => ({ id: 'e', file: 'A', lines, anchor: { first, last } });
  const source = ['a {', '  x', '}', '', '  a {  ', 'y', '}'];
  assert.deepEqual(place(entry([1, 3]), source), { lines: [1, 3], status: 'ok' });
  assert.deepEqual(place(entry([5, 7]), source), { lines: [5, 7], status: 'ok' }, 'spaces at the edges do not matter');
  assert.deepEqual(place(entry([4, 6]), source), { lines: [5, 7], status: 'moved' }, 'the nearest wins');
  assert.deepEqual(place(entry([3, 5]), source), { lines: [1, 3], status: 'moved' }, 'above comes before below');
  assert.deepEqual(place(entry([90, 92]), source), { lines: [5, 7], status: 'moved' }, 'from past the end');
  assert.deepEqual(place(entry([1, 3], 'gone'), source), { lines: [1, 3], status: 'stale' });
  assert.deepEqual(place(entry([1, 3]), null), { lines: [1, 3], status: 'missing' });
  assert.equal(place({ ...entry([7, 7]), anchor: null }, source).status, 'ok');
  assert.equal(place({ ...entry([7, 8]), anchor: null }, source).status, 'stale');
});

test('a range follows edits, and text typed at its edges stays out', () => {
  const after = (rangeOffset, rangeLength, text) => shift({ from: 10, to: 20 }, { rangeOffset, rangeLength, text });
  const at = (...change) => Object.values(after(...change));
  assert.deepEqual(at(0, 0, 'abc'), [13, 23], 'before');
  assert.deepEqual(at(10, 0, 'abc'), [13, 23], 'at the start');
  assert.deepEqual(at(15, 0, 'abc'), [10, 23], 'inside');
  assert.deepEqual(at(20, 0, 'abc'), [10, 20], 'at the end');
  assert.deepEqual(at(25, 3, ''), [10, 20], 'after');
  assert.deepEqual(at(12, 4, 'x'), [10, 17], 'a part replaced');
  assert.deepEqual(at(10, 10, 'xyz'), [10, 13], 'all of it replaced');
  assert.deepEqual(at(5, 8, 'x'), [5, 13], 'across the start');
  assert.deepEqual(at(18, 6, 'x'), [10, 19], 'across the end');
  assert.equal(after(5, 30, ''), null, 'deleted');
  assert.equal(after(0, 20, 'x'), null, 'replaced with what is before it');
  assert.equal(after(10, 11, 'x'), null, 'replaced with what is after it');
  const empty = shift({ from: 10, to: 10 }, { rangeOffset: 10, rangeLength: 0, text: 'ab' });
  assert.deepEqual(empty, { from: 12, to: 12 }, 'an empty line');
});

test('a link moves with the nearest entry that was found', () => {
  const mark = (said, now, status) => ({ entry: { lines: said }, placed: { lines: now, status } });
  const marks = [mark([1, 5], [1, 5], 'ok'), mark([20, 30], [27, 37], 'moved'), mark([40, 41], [40, 41], 'stale')];
  assert.deepEqual(translate([25, 26], marks), [32, 33]);
  assert.deepEqual(translate([7, 7], marks), [7, 7]);
  assert.deepEqual(translate([40, 40], marks), [47, 47], 'a stale entry tells us nothing');
  assert.deepEqual(translate([4, 4], []), [4, 4]);
});
