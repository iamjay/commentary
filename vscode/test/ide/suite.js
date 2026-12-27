'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vscode = require('vscode');

const root = process.env.COMMENTARY_TEST, home = process.env.COMMENTARY_HOME;
const at = name => path.join(root, name);
const seen = name => vscode.Uri.file(path.join(vscode.workspace.workspaceFolders[0].uri.fsPath, name));
const book = at('x.commentary.json');
const A = 'fun one() {\n   first()\n}\n\nfun two() {\n   second()\n}\n';
let reader, sent, heard;

function write(title, more = []) {
  const entry = (id, file, lines, first, last) => ({ type: 'entry', id, file, lines, markdown: id, anchor: { first, last } });
  fs.writeFileSync(book, JSON.stringify({ format: 'commentary/1', title, files: { A: 'a.kt', L: 'long.kt', Z: 'later.kt', O: '../../../../../../etc/hosts' },
    parts: [{ chapters: [{ id: 'c', title: 'C', blocks: [
      entry('one', 'A', [1, 3], 'fun one() {', '}'), entry('two', 'A', [5, 7], 'fun two() {', '}'),
      entry('later', 'Z', [1, 1], 'late', 'late'), entry('outside', 'O', [1, 1], '##', '##'), ...more] }] }] }));
}
const long = Array.from({ length: 400 }, (_, i) => `${i % 20 ? '   ' : ''}line ${i + 1}${i % 20 ? '' : ' {'}`).join('\n');
const statuses = () => Object.values(reader.placements()).map(p => p.status).join(' ');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function eventually(what, test) {
  for (const end = Date.now() + 8000; !test(); await pause(30)) assert.ok(Date.now() < end, `Timed out waiting: ${what}`);
}
const editor = () => vscode.window.activeTextEditor;
const caret = async (line, character = 0) => {
  const p = new vscode.Position(line - 1, character);
  editor().selection = new vscode.Selection(p, p);
  await pause(150);
};
const selects = () => sent.filter(m => m.type === 'select').map(m => m.id);
const change = async edit => assert.ok(await editor().edit(edit));

const tests = {
  async 'the page loads, and is told what is open'() {
    assert.deepEqual(sent, []);
    await reader.open(book);
    await eventually('the page is ready', () => reader.post);
    assert.equal(reader.where().title, 'Book');
    assert.equal(statuses(), 'ok ok missing missing', 'a path may not leave the repository');
  },

  async 'an entry follows edits, undo and saving'() {
    await reader.open(book, 'two');
    assert.equal(editor().document.uri.fsPath, seen('a.kt').fsPath, 'one editor for a file, even through a link');
    assert.equal(editor().selection.active.line, 4);
    await change(e => e.insert(new vscode.Position(0, 0), '// new\n'));
    assert.deepEqual(reader.where().entry, { id: 'two', path: 'a.kt', lines: [6, 8], status: 'moved' });
    await change(e => e.insert(new vscode.Position(6, 0), '   more()\n'));
    assert.deepEqual(reader.where().entry.lines, [6, 9], 'text inside belongs to it');
    await pause(600);
    assert.deepEqual(reader.where().entry.lines, [6, 9], 'an unsaved file is not searched again');
    await editor().document.save();
    await pause(600);
    assert.deepEqual(reader.where().entry.lines, [6, 9]);
    await vscode.window.showTextDocument(seen('a.kt'));   // undo is for the editor with the focus
    await vscode.commands.executeCommand('undo');
    await vscode.commands.executeCommand('undo');
    assert.deepEqual(reader.where().entry, { id: 'two', path: 'a.kt', lines: [5, 7], status: 'ok' });
    await editor().document.save();
  },

  async 'showing the book leaves the keyboard with the editor'() {
    await vscode.window.showTextDocument(seen('a.kt'));
    await vscode.commands.executeCommand('workbench.view.explorer');
    await vscode.window.showTextDocument(seen('a.kt'));
    await reader.open(book, 'one');
    await pause(300);
    await vscode.commands.executeCommand('type', { text: 'x' });
    assert.ok(editor().document.getText().startsWith('xfun one'), editor().document.getText());
    await vscode.commands.executeCommand('undo');
    await editor().document.save();
  },

  async 'the book reloads when Claude changes it, and a broken one leaves it alone'() {
    await reader.open(book, 'two');
    sent = [];
    write('Changed');
    await eventually('the change is read', () => reader.book.title === 'Changed');
    assert.equal(reader.where().entry.id, 'two', 'the reader keeps their place');
    assert.equal(sent.find(m => m.type === 'load').same, true);
    fs.writeFileSync(book, '{ half');
    await pause(1500);
    assert.equal(reader.book.title, 'Changed');
    write('Fixed');
    await eventually('the repaired file is read', () => reader.book.title === 'Fixed');
  },

  async 'entries are placed again when files change outside'() {
    await reader.open(book, 'two');
    fs.writeFileSync(at('later.kt'), 'late\n');
    fs.writeFileSync(at('a.kt'), '\n\nfun one() {\n   first()\n}\n\nfun two() {\n   changed()\n   more()\n}\n');
    await eventually('placed again', () => statuses() === 'moved stale ok missing');
    await reader.goTo('later');
    await reader.goTo('one');
    await vscode.window.showTextDocument(seen('a.kt'));
    await caret(4);
    sent = [];
    fs.writeFileSync(at('a.kt'), '// new\n\nfun one() {\n   first()\n}\n\nfun two() {\n   other()\n}\n// end\n');
    await eventually('placed again after most of it changed', () => statuses() === 'moved moved ok missing');
    assert.deepEqual(selects(), [], 'a reload does not move the reader');
    await vscode.window.showTextDocument(seen('a.kt'));
    const all = editor().document.validateRange(new vscode.Range(0, 0, 999, 0));
    await change(e => e.replace(all, `\n\n\n${A}`));
    await eventually('found in what was pasted', () => reader.placements().two.lines[0] === 8);
    await vscode.commands.executeCommand('workbench.action.files.revert');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    fs.writeFileSync(at('a.kt'), A);
    fs.rmSync(at('later.kt'));
    await eventually('placed again with the file closed', () => statuses() === 'ok ok missing missing');
  },

  async 'scrolling the book moves the editor and nothing else'() {
    await reader.open(book, 'one');
    await vscode.window.showTextDocument(seen('a.kt'), { preserveFocus: false });
    await caret(2, 3);
    // Claude Code can be a tab in a group of its own, and must not be covered.
    const panel = vscode.window.createWebviewPanel('claude', 'Claude', { viewColumn: vscode.ViewColumn.Two });
    await eventually('the panel is active', () => panel.active);
    sent = [];
    await reader.receive({ type: 'show', file: 'A', lines: [5, 7], entry: 'two', focus: false });
    await reader.receive({ type: 'show', file: 'L', lines: [150, 152], entry: null, focus: false });
    await pause(300);
    assert.ok(panel.active && panel.visible, 'the other group is left alone');
    const shown = vscode.window.visibleTextEditors;
    assert.deepEqual(shown.map(e => [path.basename(e.document.uri.fsPath), e.viewColumn]), [['long.kt', 1]]);
    assert.ok(shown[0].visibleRanges.some(r => r.contains(new vscode.Range(149, 0, 151, 0))), 'the lines are in sight');
    assert.deepEqual(selects(), [], 'the book is not told to follow');
    panel.dispose();
    await reader.receive({ type: 'show', file: 'A', lines: [5, 7], entry: 'two', focus: false });
    await vscode.window.showTextDocument(seen('a.kt'));
    assert.deepEqual([editor().selection.active.line, editor().selection.active.character], [1, 3], 'the caret stays where the user left it');
  },

  async 'clicking a line number puts the caret there, and folded lines open'() {
    await reader.open(book);
    await vscode.window.showTextDocument(seen('long.kt'));
    await vscode.commands.executeCommand('editor.foldAll');
    await eventually('folded', () => editor().visibleRanges.length > 1);
    sent = [];
    await reader.receive({ type: 'show', file: 'L', lines: [150, 152], entry: null, focus: true });
    await pause(300);
    assert.equal(editor().selection.active.line, 149);
    assert.ok(editor().visibleRanges.some(r => r.contains(new vscode.Range(149, 0, 151, 0))), JSON.stringify(editor().visibleRanges));
    assert.deepEqual(selects(), []);
  },

  async 'the book follows the caret, but not a caret we moved'() {
    write('Narrow', [{ type: 'entry', id: 'narrow', file: 'A', lines: [5, 5], markdown: 'n' }, { type: 'entry', id: 'inner', file: 'A', lines: [6, 6], markdown: 'n' }]);
    await reader.open(book);
    sent = [];
    await reader.goTo('two');
    await pause(300);
    assert.deepEqual(selects(), ['two'], 'two and narrow start on the same line');
    await caret(1);
    await caret(2);
    assert.deepEqual([...new Set(selects())], ['two', 'one']);
    await reader.receive({ type: 'reading', chapter: 'c', entry: 'one' });
    sent = [];
    await caret(4);
    assert.deepEqual(selects(), [], 'the blank line belongs to no entry');
    await caret(6);
    assert.deepEqual(selects(), ['inner'], 'the shortest entry wins');
    write('Book');
  },

  async 'the commands walk through the entries'() {
    await reader.open(book, 'one');
    await vscode.commands.executeCommand('commentary.next');
    assert.equal(reader.entry.id, 'two');
    await vscode.commands.executeCommand('commentary.previous');
    await vscode.commands.executeCommand('commentary.previous');
    assert.equal(reader.entry.id, 'one', 'the first has none before it');
    write('Long', Array.from({ length: 20 }, (_, i) => ({ type: 'entry', id: `e${i}`, file: 'L', lines: [i * 20 + 1, i * 20 + 5], markdown: 'n' })));
    await reader.open(book, 'e0');
    for (let i = 0; i < 15; i++) await vscode.commands.executeCommand('commentary.next');
    assert.equal(reader.entry.id, 'e15', 'no press is lost');
    await pause(300);
    assert.equal(reader.entry.id, 'e15');
    write('Book');
    await reader.open(book, 'one');
    await caret(4);   // on no entry, so the book stays
    await vscode.commands.executeCommand('commentary.back');
    assert.equal(editor().selection.active.line, 0);
    await vscode.commands.executeCommand('commentary.openFile', vscode.Uri.file(at('a.kt')));
    assert.equal(reader.book.title, 'Book', 'a file that is no commentary changes nothing');
  },

  async 'Claude can open, move and ask over MCP'() {
    const token = fs.readFileSync(path.join(home, 'token'), 'utf8').trim();
    const call = async (name, args = {}) => {
      const response = await fetch(`http://127.0.0.1:${process.env.COMMENTARY_PORT}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
      const { result } = await response.json();
      return `${result.isError ? 'failed: ' : ''}${result.content[0].text}`;
    };
    const folder = vscode.workspace.workspaceFolders[0].uri.fsPath;
    assert.equal(await call('open', { path: book, at: 'one' }), `Open in ${folder}. Entries: 2 ok, 2 missing.\nmissing: later, outside`);
    assert.equal(await call('goto', { id: 'two' }), `At two in ${folder}.`);
    assert.equal(await call('goto', { id: 'nowhere' }), 'failed: "Book" has no chapter or entry "nowhere".');
    editor().selection = new vscode.Selection(4, 0, 6, 0);
    await pause(100);
    const [place] = JSON.parse(await call('where'));
    assert.deepEqual(place, {
      project: folder, commentary: book, title: 'Book', chapter: place.chapter,
      entry: { id: 'two', path: 'a.kt', lines: [5, 7], status: 'ok' },
      editor: { path: 'a.kt', line: 7, selection: { lines: [5, 6], text: 'fun two() {\n   second()\n' } },
    });
  },
};

exports.run = async () => {
  fs.writeFileSync(at('a.kt'), A);
  fs.writeFileSync(at('long.kt'), long);
  write('Book');
  ({ reader } = await vscode.extensions.getExtension('iamjay.commentary').activate());
  const send = reader.send.bind(reader);
  reader.send = (type, message) => { sent.push({ type, ...message }); send(type, message); };
  const receive = reader.receive.bind(reader);
  reader.receive = message => { heard.push(message); return receive(message); };
  let failed = 0;
  for (const [name, test] of Object.entries(tests)) {
    sent = [];
    heard = [];
    try {
      await test();
      console.log(`✔ ${name}`);
    } catch (e) {
      failed++;
      console.log(`✖ ${name}\n${e.stack}\nThe page said: ${JSON.stringify(heard)}`);
    }
  }
  if (failed) throw new Error(`${failed} of ${Object.keys(tests).length} failed`);
};
