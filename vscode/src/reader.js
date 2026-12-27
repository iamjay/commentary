// @ts-check
'use strict';
const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const { linesOf, read } = require('./book');
const { ToolFailure } = require('./mcp');
const { place, shift, translate } = require('./placement');

const VIEW = 'commentary.book';
const LAST = 'commentary.last';
const SIZE = 'commentary.size';
const MAX_SELECTION = 20_000;

/**
 * @typedef {import('./book').Lines} Lines
 * @typedef {import('./book').Entry} Entry
 * @typedef {import('./placement').Placement} Placement
 *
 * A file of the commentary. `document` is there while VS Code has it loaded.
 * @typedef {{ key: string, uri: vscode.Uri | null, document: vscode.TextDocument | null, eol?: number, stamp: number, marks: Mark[] }} Source
 *
 * Where an entry was placed, and the offsets that follow it through edits while its file is loaded.
 * @typedef {{ entry: Entry, placed: Placement, range: { from: number, to: number } | null }} Mark
 */

/** Keeps the book, the editors and the page in step. There is one for each window. */
class Reader {
  /** @param {vscode.ExtensionContext} context */
  constructor(context) {
    this.context = context;
    /** @type {import('./book').Book | null} */
    this.book = null;
    /** @type {string | null} */
    this.chapter = null;
    /** @type {Entry | null} */
    this.entry = null;
    /** @type {Map<string, Source>} */
    this.sources = new Map();
    /** @type {Map<string, Mark>} */
    this.marks = new Map();
    /** @type {{ key: string, range: { from: number, to: number } } | null}  lines shown by a link, which no entry covers */
    this.linked = null;
    /** @type {((message: object) => void) | null} */
    this.post = null;
    /** @type {{ entry: string | null } | null}  where we sent the page, until it says it is there */
    this.sentTo = null;
    this.stamp = 0;
    this.moving = 0;   // the caret is being moved by us, not by the user
    /** @type {vscode.TextEditor | undefined} */
    this.editor = vscode.window.activeTextEditor;

    const icon = name => vscode.Uri.joinPath(context.extensionUri, 'icons', name);
    const gutter = (light, dark) => vscode.window.createTextEditorDecorationType(
      { light: { gutterIconPath: icon(light) }, dark: { gutterIconPath: icon(dark) }, gutterIconSize: 'contain' });
    this.looks = {
      entry: gutter('entry.svg', 'entry_dark.svg'),
      stale: gutter('stale.svg', 'stale_dark.svg'),
      tint: vscode.window.createTextEditorDecorationType({
        isWholeLine: true, borderStyle: 'solid', borderWidth: '0 0 0 3px',
        overviewRulerLane: vscode.OverviewRulerLane.Left,
        light: { backgroundColor: '#1b6b4320', borderColor: '#1b6b43', overviewRulerColor: '#1b6b43' },
        dark: { backgroundColor: '#7fcfa026', borderColor: '#7fcfa0', overviewRulerColor: '#7fcfa0' },
      }),
    };

    const timer = setInterval(() => this.poll(), 700);
    context.subscriptions.push(...Object.values(this.looks), { dispose: () => { clearInterval(timer); clearTimeout(this.refreshing); } },
      vscode.workspace.onDidOpenTextDocument(document => this.loaded(document)),
      vscode.workspace.onDidCloseTextDocument(document => this.loaded(document)),
      vscode.workspace.onDidChangeTextDocument(event => this.edited(event)),
      vscode.window.onDidChangeVisibleTextEditors(() => this.decorate()),
      vscode.window.onDidChangeActiveTextEditor(editor => { if (editor) this.editor = editor; }),
      vscode.window.onDidChangeTextEditorSelection(event => this.caretMoved(event.textEditor)),
      vscode.window.onDidChangeActiveColorTheme(() => this.sendTheme()));
  }

  // ---- opening ----------------------------------------------------------------------

  /**
   * Shows a file, starting at the chapter or entry `at` if given. Throws FormatError, ToolFailure or an fs error.
   * @param {string} file @param {string} [at]
   */
  async open(file, at) {
    file = fs.realpathSync(file);
    const stamp = modified(file), book = read(file);
    if (at !== undefined) requireTarget(book, at);
    this.install(book, at, stamp);
    await this.context.workspaceState.update(LAST, file);
    await this.showBook();
    if (this.entry) await this.reveal(this.entry.file, this.placement(this.entry).lines, { focus: false, moveCaret: true });
  }

  install(book, at, stamp) {
    const same = this.book?.path === book.path, keep = same ? this.entry?.id : undefined;
    this.book = book;
    this.stamp = stamp;
    this.entry = book.entries.find(e => e.id === at) ?? book.entries.find(e => e.id === keep) ?? null;
    if (!same || !book.chapters.has(this.chapter)) this.chapter = null;
    this.linked = null;
    this.marks.clear();
    this.sources.clear();
    for (const [key, relative] of book.files) {
      this.sources.set(key, { key, uri: this.uriOf(relative), document: null, stamp: 0, marks: [] });
    }
    for (const entry of book.entries) {
      /** @type {Mark} */
      const mark = { entry, placed: { lines: entry.lines, status: 'missing' }, range: null };
      this.marks.set(entry.id, mark);
      this.sources.get(entry.file)?.marks.push(mark);
    }
    for (const source of this.sources.values()) this.place(source);
    vscode.commands.executeCommand('setContext', 'commentary.hasBook', true);
    this.decorate();
    this.sendBook(same, at);
  }

  /** Opens what was being read when the window was last closed. */
  restore() {
    const last = this.context.workspaceState.get(LAST);
    if (this.book || typeof last !== 'string' || !fs.existsSync(last)) return;
    try {
      const stamp = modified(last);
      this.install(read(last), undefined, stamp);
    } catch (e) {
      this.warn(last, e);
    }
  }

  warn(file, e) {
    vscode.window.showWarningMessage(`Cannot read ${path.basename(file)}. ${e.message}`);
  }

  async showBook() {
    await vscode.commands.executeCommand(`${VIEW}.focus`, { preserveFocus: true });
  }

  /**
   * Notices changes made outside VS Code: Claude may be adding to the book while the user reads,
   * and VS Code only reports on source files it has loaded.
   */
  async poll() {
    const book = this.book;
    if (!book || this.polling) return;
    this.polling = true;
    try {
      const now = await stampOf(book.path);
      const changed = [];
      for (const source of this.sources.values()) {
        if (!source.uri) continue;
        const now = await stampOf(source.uri.fsPath);
        if (source.document ? !now !== !source.stamp : now !== source.stamp) changed.push(source);
      }
      if (this.book !== book) return;
      if (now && now !== this.stamp) {
        this.stamp = now;
        try {
          this.install(read(book.path), undefined, now);
        } catch (e) {
          this.warn(book.path, e);
        }
      } else if (changed.length) {
        changed.forEach(s => this.place(s));
        this.refresh();
      }
    } finally {
      this.polling = false;
    }
  }

  // ---- placing ----------------------------------------------------------------------

  /** The file as this window knows it, or null when the path leaves the repository. */
  uriOf(relative) {
    const root = this.root();
    if (!root) return null;
    const file = path.resolve(root, relative);
    if (!inside(root, file)) return null;
    // A folder opened through a symbolic link must not give a second editor for the same file.
    for (const { uri } of vscode.workspace.workspaceFolders ?? []) {
      const real = realFolder(uri.fsPath);
      if (inside(real, file)) return vscode.Uri.file(path.join(uri.fsPath, path.relative(real, file)));
    }
    return vscode.Uri.file(file);
  }

  root() {
    const folders = (vscode.workspace.workspaceFolders ?? []).map(f => realFolder(f.uri.fsPath));
    const book = this.book;
    if (book?.repository) return book.repository;
    return folders.find(f => [...book?.files.values() ?? []].some(file => fs.existsSync(path.join(f, file)))) ?? folders[0]
      ?? (book ? path.dirname(book.path) : null);
  }

  /**
   * Finds the entries of a file from their anchors, and forgets how it was edited before.
   * @param {Source} source @param {boolean} [onlyLost]  leave alone those we still follow
   */
  place(source, onlyLost = false) {
    const { uri } = source;
    source.stamp = uri ? modified(uri.fsPath) : 0;
    // VS Code keeps a document for some minutes after its file and its editor are gone.
    source.document = uri && source.stamp && vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString()) || null;
    source.eol = source.document?.eol;
    const document = source.document;
    const lines = document ? Array.from({ length: document.lineCount }, (_, i) => document.lineAt(i).text) : uri && linesOnDisk(uri.fsPath);
    for (const mark of source.marks) {
      if (onlyLost && mark.range) continue;
      mark.placed = place(mark.entry, lines);
      mark.range = document && mark.placed.lines[1] <= document.lineCount ? offsets(document, mark.placed.lines) : null;
    }
    if (!onlyLost && this.linked?.key === source.key) this.linked = null;
  }

  /** Where an entry is now, after any edits. @param {Entry} entry @returns {Placement} */
  placement(entry) {
    const mark = this.marks.get(entry.id), document = this.sources.get(entry.file)?.document;
    if (!mark) return { lines: entry.lines, status: 'missing' };
    if (!mark.range || !document) return mark.placed;
    const lines = linesAt(document, mark.range);
    const moved = lines[0] !== entry.lines[0] || lines[1] !== entry.lines[1];
    return { lines, status: mark.placed.status === 'ok' && moved ? 'moved' : mark.placed.status };
  }

  placements() {
    return Object.fromEntries((this.book?.entries ?? []).map(entry => [entry.id, this.placement(entry)]));
  }

  sourceOf(document) {
    return [...this.sources.values()].find(s => s.uri?.toString() === document.uri.toString());
  }

  /** A document was loaded or let go. */
  loaded(document) {
    const source = this.sourceOf(document);
    if (!source) return;
    this.place(source);
    this.refresh();
  }

  /** @param {vscode.TextDocumentChangeEvent} event */
  edited({ document, contentChanges }) {
    const source = this.sourceOf(document);
    if (!source) return;
    if (document !== source.document || document.eol !== source.eol) this.place(source);
    else {
      for (const change of contentChanges) {
        for (const mark of source.marks) if (mark.range) mark.range = shift(mark.range, change);
        if (this.linked?.key === source.key) {
          const range = shift(this.linked.range, change);
          this.linked = range && { key: source.key, range };
        }
      }
    }
    if (contentChanges.length) this.refresh(source);
  }

  /** Tells the editors and the page where entries are, once a burst of changes is over. @param {Source} [source]  one that was edited */
  refresh(source) {
    if (source) (this.touched ??= new Set()).add(source);
    clearTimeout(this.refreshing);
    this.refreshing = setTimeout(() => {
      for (const s of this.touched ?? []) {
        // A document with nothing to save was reloaded from disk, perhaps by a branch switch.
        if (s.document && this.sources.get(s.key) === s) this.place(s, s.document.isDirty);
      }
      this.touched = undefined;
      this.decorate();
      this.send('placements', { placements: this.placements() });
    }, 400);
  }

  decorate() {
    for (const editor of vscode.window.visibleTextEditors) {
      const source = this.sourceOf(editor.document);
      const placed = source?.document ? source.marks.map(m => this.placement(m.entry)).filter(p => p.lines[1] <= editor.document.lineCount) : [];
      const at = lines => new vscode.Range(lines[0] - 1, 0, lines[1] - 1, 0);
      const first = p => at([p.lines[0], p.lines[0]]);
      editor.setDecorations(this.looks.entry, placed.filter(p => p.status !== 'stale').map(first));
      editor.setDecorations(this.looks.stale, placed.filter(p => p.status === 'stale').map(first));
      const tinted = !source ? null
        : this.linked ? this.linked.key === source.key && linesAt(editor.document, this.linked.range)
        : this.entry?.file === source.key && this.placement(this.entry).lines;
      editor.setDecorations(this.looks.tint, tinted && tinted[1] <= editor.document.lineCount ? [at(tinted)] : []);
    }
  }

  // ---- moving -----------------------------------------------------------------------

  /** Goes to a chapter or an entry, in both the book and the source. */
  async goTo(id) {
    if (!this.book) throw new ToolFailure('No commentary is open.');
    requireTarget(this.book, id);
    const entry = this.book.entries.find(e => e.id === id);
    await this.showBook();
    this.sendTo(entry?.id ?? null);
    this.send('select', { id });
    if (!entry) return;
    this.read(entry);
    await this.reveal(entry.file, this.placement(entry).lines, { focus: false, moveCaret: true });
  }

  /** The entry `by` places after the current one, or the first when none is current. */
  neighbour(by) {
    const entries = this.book?.entries ?? [], at = this.entry ? entries.indexOf(this.entry) : -1;
    return at < 0 ? entries[0] : entries[at + by];
  }

  /** @param {Entry | null} entry */
  read(entry) {
    this.entry = entry;
    this.linked = null;
    this.decorate();
  }

  /**
   * Brings lines into view. While the user scrolls the book, several of these can be asked for
   * before the first is done, and only the last one matters.
   * @param {string} key @param {Lines} lines @param {{ focus: boolean, moveCaret: boolean }} how
   */
  async reveal(key, lines, { focus, moveCaret }) {
    const uri = this.sources.get(key)?.uri;
    if (!uri || !fs.existsSync(uri.fsPath)) return;
    const turn = this.turn = (this.turn ?? 0) + 1;
    this.moving++;
    try {
      let editor = vscode.window.visibleTextEditors.find(e => e.document.uri.toString() === uri.toString() && e === this.editor)
        ?? vscode.window.visibleTextEditors.find(e => e.document.uri.toString() === uri.toString());
      if (!editor || focus || moveCaret) {
        const document = await vscode.workspace.openTextDocument(uri);
        if (turn !== this.turn) return;
        const caret = new vscode.Position(Math.min(lines[0], document.lineCount) - 1, 0);
        editor = await vscode.window.showTextDocument(document, {
          preview: true, preserveFocus: !focus, viewColumn: editor?.viewColumn ?? this.column(),
          ...moveCaret && { selection: new vscode.Range(caret, caret) },
        });
        this.editor = editor;
      }
      if (turn !== this.turn || lines[1] > editor.document.lineCount) return;
      await this.scroll(editor, lines);
    } finally {
      this.moving--;
    }
  }

  /** Where source goes: the group last used for it, and not the one Claude Code may be in. */
  column() {
    const column = this.editor?.viewColumn;
    return vscode.window.tabGroups.all.some(g => g.viewColumn === column) ? column : vscode.ViewColumn.One;
  }

  /** @param {vscode.TextEditor} editor @param {Lines} lines */
  async scroll(editor, [first, last]) {
    const range = new vscode.Range(first - 1, 0, last - 1, 0);
    const shown = editor.visibleRanges;
    if (shown.some(r => r.contains(range))) return;   // all in sight: leave the page still
    const height = shown.reduce((sum, r) => sum + r.end.line - r.start.line + 1, 0);
    if (last - first + 1 <= height) editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
    else {
      const top = Math.max(0, first - 3);   // two lines that lead up to it
      editor.revealRange(new vscode.Range(top, 0, top, 0), vscode.TextEditorRevealType.AtTop);
    }
    // VS Code only unfolds for the caret, and only in the active editor can we ask it to.
    const folded = Array.from({ length: last - first + 1 }, (_, i) => first - 1 + i);
    if (editor === vscode.window.activeTextEditor) await vscode.commands.executeCommand('editor.unfold', { selectionLines: folded });
  }

  /** @param {vscode.TextEditor} editor */
  caretMoved(editor) {
    if (this.moving || editor !== vscode.window.activeTextEditor) return;
    const source = this.sourceOf(editor.document);
    if (!source) return;
    const line = editor.selection.active.line + 1;
    // The report of a caret we moved can arrive late. A narrower entry may start on the same
    // line, and must not take over.
    if (this.entry?.file === source.key && this.placement(this.entry).lines[0] === line) return;
    // The shortest entry says most precisely what the line is about.
    const size = ({ lines: [first, last] }) => last - first;
    const found = source.marks.filter(m => m.range).map(({ entry }) => ({ entry, ...this.placement(entry) }))
      .filter(m => m.status !== 'stale' && line >= m.lines[0] && line <= m.lines[1])
      .sort((a, b) => size(a) - size(b))[0];
    if (found && found.entry !== this.entry) this.send('select', { id: found.entry.id, soft: true });
  }

  // ---- the page ---------------------------------------------------------------------

  /** @param {(message: object) => void} post */
  attach(post) {
    this.post = post;
    this.sentTo = null;
    this.sendTheme();
    if (this.book) this.sendBook(false, this.entry?.id);
    else this.send('empty', { text: 'No commentary is open. Ask Claude Code for one, or run “Commentary: Open…” from the Command Palette.' });
  }

  send(type, message = {}) {
    this.post?.({ type, ...message });
  }

  sendBook(same, at) {
    if (at !== undefined) this.sendTo(this.entry?.id ?? null);
    this.send('load', { doc: this.book?.json, placements: this.placements(), same, select: at });
  }

  sendTo(entry) {
    if (this.post) this.sentTo = { entry };
  }

  sendTheme() {
    const { Dark, HighContrast } = vscode.ColorThemeKind, { kind } = vscode.window.activeColorTheme;
    this.send('theme', {
      dark: kind === Dark || kind === HighContrast,
      background: 'var(--vscode-editor-background)', foreground: 'var(--vscode-editor-foreground)',
      size: this.context.globalState.get(SIZE, 16),
    });
  }

  /** The messages are listed in web/commentary.js. */
  async receive(message) {
    const entry = this.book?.entries.find(e => e.id === message.entry) ?? null;
    switch (message.type) {
      case 'reading':
        // A report from before our last move would take the reader back.
        if (this.sentTo && this.sentTo.entry !== message.entry) break;
        this.sentTo = null;
        this.chapter = message.chapter;
        if (entry !== this.entry) this.read(entry);
        break;
      case 'show': {
        const focus = message.focus === true;
        if (entry) {
          this.read(entry);
          await this.reveal(entry.file, this.placement(entry).lines, { focus, moveCaret: focus });
          break;
        }
        const source = this.sources.get(message.file), said = linesOf(message.lines);
        if (!source?.uri || !said) break;
        const lines = translate(said, source.marks.map(m => ({ entry: m.entry, placed: this.placement(m.entry) })));
        await this.reveal(source.key, lines, { focus, moveCaret: focus });
        if (source.document && lines[0] >= 1 && lines[1] <= source.document.lineCount) {
          this.linked = { key: source.key, range: offsets(source.document, lines) };
          this.decorate();
        }
        break;
      }
      case 'size': await this.context.globalState.update(SIZE, message.size); break;
      case 'external': break;   // VS Code opens web links in a webview by itself
    }
  }

  // ---- answers for Claude -----------------------------------------------------------

  where() {
    const { book, chapter, entry } = this;
    const placed = entry && this.placement(entry);
    return {
      project: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null,
      commentary: book?.path ?? null,
      title: book?.title ?? null,
      chapter: chapter ? { id: chapter, title: book?.chapters.get(chapter) } : null,
      entry: entry && placed ? { id: entry.id, path: book?.files.get(entry.file), lines: placed.lines, status: placed.status } : null,
      editor: this.describe(vscode.window.activeTextEditor ?? vscode.window.visibleTextEditors.find(e => e === this.editor)),
    };
  }

  /** @param {vscode.TextEditor | undefined} editor */
  describe(editor) {
    if (!editor) return null;
    const { document, selection } = editor, root = this.root();
    const file = document.uri.scheme === 'file' ? realFolder(document.uri.fsPath) : null;
    const { start, end } = selection;
    const last = end.character === 0 && end.line > start.line ? end.line : end.line + 1;
    return {
      path: file === null ? document.uri.toString() : (root && inside(root, file) ? path.relative(root, file) : file).split(path.sep).join('/'),
      line: selection.active.line + 1,
      selection: selection.isEmpty ? null : { lines: [start.line + 1, last], text: document.getText(selection).slice(0, MAX_SELECTION) },
    };
  }
}

function requireTarget(book, id) {
  if (!book.chapters.has(id) && !book.entries.some(e => e.id === id)) {
    throw new ToolFailure(`"${book.title}" has no chapter or entry "${id}".`);
  }
}

const inside = (folder, file) => {
  const relative = path.relative(folder, file);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

/** @param {vscode.TextDocument} document @param {Lines} lines */
const offsets = (document, [first, last]) =>
  ({ from: document.offsetAt(new vscode.Position(first - 1, 0)), to: document.offsetAt(document.lineAt(last - 1).range.end) });

/** @param {vscode.TextDocument} document @returns {Lines} */
const linesAt = (document, { from, to }) => [document.positionAt(from).line + 1, document.positionAt(to).line + 1];

function linesOnDisk(file) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r\n|\r|\n/);
  } catch {
    return null;
  }
}

function modified(file) {
  return fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
}

const stampOf = file => fs.promises.stat(file).then(s => s.mtimeMs, () => 0);

function realFolder(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
}

module.exports = { Reader, VIEW };
