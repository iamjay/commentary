// @ts-check
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { FormatError, read } = require('./book');
const { Mcp, ToolFailure } = require('./mcp');

const PORT = 41979;   // the IntelliJ plugin has 41977, so both editors can be open
const PIPE = '\\\\.\\pipe\\';

/**
 * What the server needs from the VS Code window it runs in.
 * @typedef {{ folders: string[], focused: number, commentary: string | null, where: object }} WindowState
 *   folders are real paths; focused is when the window was last used
 * @typedef {{ state(): WindowState, open(file: string, at?: string): Promise<string>, goto(id: string): Promise<string> }} Window
 */

/**
 * The MCP server Claude Code connects to: `http://127.0.0.1:41979/mcp`. FORMAT.md lists the tools.
 *
 * Each VS Code window is a process of its own, but Claude Code knows one address. So every
 * window listens on a private socket in `~/.commentary/vscode`, and whichever window holds the
 * port passes each call to the window it is for. When that window closes, another takes the port.
 */
class CommentaryServer {
  /** @param {{ window: Window, version: string, warn: (text: string) => void, home?: string, port?: number, retry?: number }} options */
  constructor({ window, version, warn, home = path.join(os.homedir(), '.commentary'), port = PORT, retry = 2000 }) {
    this.window = window;
    this.warn = warn;
    this.home = home;
    this.wanted = port;
    this.retry = retry;
    this.token = '';
    /** @type {NodeJS.Timeout | undefined} */
    this.again = undefined;
    this.failures = 0;
    this.mcp = new Mcp('commentary', version,
      'Shows commentaries, books that explain code, beside the source in the user\'s VS Code. ' +
      'While the user is reading one, call `where` before answering a question about "this" or "here".', this.tools());
    this.front = http.createServer((request, response) => this.answer(request, response, () => this.fromClaude(request)));
    this.back = http.createServer((request, response) => this.answer(request, response, () => this.fromWindow(request)));
    const name = `${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    this.sockets = process.platform === 'win32' ? PIPE : path.join(home, 'vscode');
    this.socket = process.platform === 'win32' ? `${PIPE}commentary-vscode-${name}` : path.join(this.sockets, `${name}.sock`);
  }

  /** The port, when this is the window that has it. */
  get port() {
    const address = this.front.address();
    return address && typeof address === 'object' ? address.port : null;
  }

  async start() {
    try {
      this.token = token(this.home);
      if (process.platform !== 'win32') fs.mkdirSync(this.sockets, { recursive: true, mode: 0o700 });
      await new Promise((resolve, reject) => this.back.once('error', reject).listen(this.socket, () => resolve(null)));
    } catch (e) {
      this.warn(`Claude Code cannot reach this window. ${e.message}`);
      return;
    }
    this.front.on('error', e => this.portTaken(/** @type {NodeJS.ErrnoException} */ (e)));
    this.front.on('listening', () => { this.failures = 0; });
    this.front.listen(this.wanted, '127.0.0.1');
  }

  /** @param {NodeJS.ErrnoException} e */
  async portTaken(e) {
    if (e.code !== 'EADDRINUSE') return this.warn(`Claude Code cannot reach VS Code. ${e.message}`);
    if (this.stopped) return;
    this.again = setTimeout(() => this.front.listen(this.wanted, '127.0.0.1'), this.retry);
    // Another window having it is the usual case. With no other window, something else does.
    if (++this.failures === 2 && (await this.windows()).length < 2) {
      this.warn(`Claude Code cannot reach VS Code, because another program uses port ${this.wanted}. You can still open commentaries yourself.`);
    }
  }

  dispose() {
    this.stopped = true;
    clearTimeout(this.again);
    for (const server of [this.front, this.back]) {
      server.close();
      server.closeAllConnections();
    }
  }

  // ---- requests ---------------------------------------------------------------------

  /** @param {http.IncomingMessage} request @param {http.ServerResponse} response @param {() => Promise<import('./mcp').Reply>} work */
  async answer(request, response, work) {
    let reply;
    try {
      reply = await work();
    } catch (e) {
      console.error('Commentary server', e);
      reply = { status: 500, body: null };
    }
    response.writeHead(reply.status, reply.body ? { 'Content-Type': 'application/json' } : {});
    response.end(reply.body ? JSON.stringify(reply.body) : undefined);
    if (!request.complete) request.destroy();   // refused before its body was read
  }

  async fromClaude(request) {
    if (new URL(request.url, 'http://localhost').pathname !== '/mcp') return { status: 404, body: null };
    if (!same(request.headers.authorization ?? '', `Bearer ${this.token}`)) return { status: 401, body: null };
    return this.mcp.handle(request.method, request.headers, await textOf(request));
  }

  async fromWindow(request) {
    const { ask, args } = JSON.parse(await textOf(request));
    try {
      const value = ask === 'state' ? this.window.state()
        : ask === 'open' ? await this.window.open(args.path, args.at)
        : await this.window.goto(args.id);
      return { status: 200, body: { value } };
    } catch (e) {
      if (!(e instanceof ToolFailure)) throw e;
      return { status: 200, body: { failure: e.message } };
    }
  }

  // ---- windows ----------------------------------------------------------------------

  /** Every open window, the one used last first. */
  async windows() {
    const names = await fs.promises.readdir(this.sockets);
    const sockets = process.platform === 'win32'
      ? names.filter(n => n.startsWith('commentary-vscode-')).map(n => PIPE + n)
      : names.filter(n => n.endsWith('.sock')).map(n => path.join(this.sockets, n));
    const found = await Promise.all(sockets.map(async socket => {
      try {
        return { socket, state: /** @type {WindowState} */ (await ask(socket, 'state', {}, 2000)) };
      } catch (e) {
        // Nobody listens on a socket whose window crashed.
        if (e.code === 'ECONNREFUSED') await fs.promises.rm(socket, { force: true });
        return null;
      }
    }));
    return found.filter(w => w !== null).sort((a, b) => b.state.focused - a.state.focused);
  }

  // ---- tools ------------------------------------------------------------------------

  /** @returns {import('./mcp').Tool[]} */
  tools() {
    return [{
      name: 'open', title: 'Open a commentary', readOnly: false, run: args => this.open(args),
      description: 'Show a commentary file beside the source in VS Code. It opens in the window that holds the file\'s repository. ' +
        'Reports entries whose source has moved or changed since the commentary was written. ' +
        'An open commentary reloads by itself when its file changes, so there is no need to open it again.',
      parameters: [
        { name: 'path', description: 'Absolute path of the .commentary.json file', required: true },
        { name: 'at', description: 'Id of the chapter or entry to start at', required: false }],
    }, {
      name: 'goto', title: 'Go to a passage', readOnly: false, run: args => this.goto(args),
      description: 'Move both the open commentary and the editor to a chapter or an entry. This moves what the user is looking at, ' +
        'so use it when they ask, or when you are pointing at that passage.',
      parameters: [
        { name: 'id', description: 'Id of the chapter or entry', required: true },
        { name: 'path', description: 'Absolute path of the commentary, when several windows have one open', required: false }],
    }, {
      name: 'where', title: 'See what the user is reading', readOnly: true, run: () => this.where(),
      description: 'What the user is reading in VS Code: the chapter and entry of the commentary, the file and line of the caret, and the ' +
        'selected text. The window used last comes first. Lines are current ones, even if the source has moved.',
      parameters: [],
    }];
  }

  /** @param {Record<string, string>} args */
  async open({ path: given, at }) {
    const file = real(given);
    let book;
    try {
      book = read(file);
    } catch (e) {
      throw new ToolFailure(e instanceof FormatError ? `${file} cannot be shown. ${e.message}` : `Cannot read ${file}: ${e.code ?? e.message}`);
    }
    const windows = await this.windows();
    const chosen = windowFor(windows, book);
    if (!chosen) {
      const folders = windows.flatMap(w => w.state.folders);
      throw new ToolFailure(`No open window holds ${book.repository ?? `the files of ${file}`}. Open folders: ${folders.join(', ') || 'none'}.`);
    }
    return ask(chosen.socket, 'open', { path: file, at });
  }

  /** @param {Record<string, string>} args */
  async goto({ id, path: given }) {
    const file = given === undefined ? null : real(given);
    const chosen = (await this.windows()).find(w => file ? w.state.commentary === file : w.state.commentary);
    if (!chosen) throw new ToolFailure(file ? `${file} is not open.` : 'No commentary is open.');
    return ask(chosen.socket, 'goto', { id });
  }

  async where() {
    const places = (await this.windows()).filter(w => w.state.folders.length || w.state.commentary).map(w => w.state.where);
    return places.length ? JSON.stringify(places, null, 2) : 'No folder is open.';
  }
}

const holds = (folder, file) => file === folder || file.startsWith(folder.endsWith(path.sep) ? folder : folder + path.sep);

/**
 * The window to show a book in: one with its repository open, or else a folder inside or around it.
 * @template {{ state: WindowState }} W
 * @param {W[]} windows @param {import('./book').Book} book @returns {W | undefined}
 */
function windowFor(windows, { repository: root, files }) {
  if (!root) return windows.find(w => w.state.folders.some(f => [...files.values()].some(file => fs.existsSync(path.join(f, file)))));
  const exact = windows.find(w => w.state.folders.includes(root));
  if (exact) return exact;
  const depth = w => Math.max(0, ...w.state.folders.filter(f => holds(root, f) || holds(f, root)).map(f => f.split(path.sep).length));
  return windows.filter(w => depth(w) > 0).sort((a, b) => depth(b) - depth(a))[0];
}

/** Asks one window for something over its socket. */
function ask(socket, what, args, timeout = 15_000) {
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath: socket, method: 'POST', timeout }, async response => {
      try {
        if (response.statusCode !== 200) throw new Error(`The window answered ${response.statusCode}`);
        const { value, failure } = JSON.parse(await textOf(response, Infinity));
        if (failure !== undefined) reject(new ToolFailure(failure)); else resolve(value);
      } catch (e) {
        reject(e);
      }
    });
    request.on('timeout', () => request.destroy(new ToolFailure('The window is busy.')));
    request.on('error', reject);
    request.end(JSON.stringify({ ask: what, args }));
  });
}

async function textOf(stream, limit = 1_000_000) {
  const parts = [];
  let size = 0;
  for await (const part of stream) {
    if ((size += part.length) > limit) throw new Error('The request is too long');
    parts.push(part);
  }
  return Buffer.concat(parts).toString();
}

function real(file) {
  if (!path.isAbsolute(file)) throw new ToolFailure('path must be absolute.');
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
}

function same(given, expected) {
  const [a, b] = [given, expected].map(text => crypto.createHash('sha256').update(text).digest());
  return crypto.timingSafeEqual(a, b);
}

/** The key Claude Code must show. Made once and shared by every editor that serves commentaries. */
function token(home) {
  const file = path.join(home, 'token');
  if (!fs.existsSync(file)) {
    fs.mkdirSync(home, { recursive: true });
    // Written in full under another name, so that a second window never reads half of it.
    const draft = `${file}.${process.pid}`;
    fs.writeFileSync(draft, `${crypto.randomUUID()}\n`, { mode: 0o600, flag: 'wx' });
    try {
      fs.linkSync(draft, file);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    } finally {
      fs.rmSync(draft);
    }
  }
  const key = fs.readFileSync(file, 'utf8').trim();
  if (!key) throw new Error(`${file} is empty. Delete it, then restart the editor.`);
  return key;
}

module.exports = { CommentaryServer, windowFor };
