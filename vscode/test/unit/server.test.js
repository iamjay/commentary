'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { ToolFailure } = require('../../src/mcp');
const { CommentaryServer, windowFor } = require('../../src/server');

/** A temporary home and project, and stand-ins for VS Code windows that use them. */
async function setup(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'c-')));   // short: a socket path has a limit
  const home = path.join(root, 'home'), project = path.join(root, 'app'), servers = [];
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  const file = path.join(project, 'x.commentary.json');
  fs.writeFileSync(file, JSON.stringify({ format: 'commentary/1', title: 'T', files: { A: 'a.kt' }, parts: [] }));
  const free = await new Promise(resolve => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
  });
  t.after(() => { servers.forEach(s => s.dispose()); fs.rmSync(root, { recursive: true, force: true }); });

  const make = async (name, folders, focused, commentary = null) => {
    const calls = [], warnings = [];
    const window = {
      state: () => ({ folders, focused, commentary, where: { project: name } }),
      open: async (...args) => { calls.push(['open', ...args]); return `opened by ${name}`; },
      goto: async id => {
        if (id === 'nowhere') throw new ToolFailure('No such passage.');
        calls.push(['goto', id]);
        return `gone by ${name}`;
      },
    };
    const server = new CommentaryServer({ window, version: '1', warn: w => warnings.push(w), home, port: free, retry: 50 });
    servers.push(server);
    await server.start();
    return { server, calls, warnings };
  };
  const post = (body, headers = {}) => fetch(`http://127.0.0.1:${free}/mcp`, { method: 'POST', body: JSON.stringify(body),
    headers: { authorization: `Bearer ${fs.readFileSync(path.join(home, 'token'), 'utf8').trim()}`, ...headers } });
  const call = async (name, args = {}) => {
    const { result } = await (await post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).json();
    return `${result.isError ? 'failed: ' : ''}${result.content[0].text}`;
  };
  return { root, home, project, file, port: free, make, post, call };
}

const eventually = async (what, test) => {
  for (const end = Date.now() + 5000; !await test(); await new Promise(r => setTimeout(r, 20))) assert.ok(Date.now() < end, `Timed out waiting: ${what}`);
};

test('only a caller with the key gets in', async t => {
  const { home, make, post, port } = await setup(t);
  await make('one', [], 1);
  await eventually('listening', () => post({}).then(() => true, () => false));
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  assert.equal((await post(ping)).status, 200);
  assert.equal((await post(ping, { authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await post(ping, { authorization: '' })).status, 401);
  assert.equal((await post(ping, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await fetch(`http://127.0.0.1:${port}/other`)).status, 404);
  assert.equal(fs.statSync(path.join(home, 'token')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(home, 'vscode')).mode & 0o777, 0o700, 'other users cannot reach the sockets');
});

test('each call goes to the window it is for', async t => {
  const { root, project, file, make, call } = await setup(t);
  const other = await make('other', [path.join(root, 'elsewhere')], 9);
  assert.match(await call('open', { path: file }), /^failed: No open window holds .*app\. Open folders: .*elsewhere\.$/);
  const app = await make('app', [project], 1, file);
  assert.equal(await call('open', { path: file, at: 'c' }), 'opened by app');
  assert.deepEqual(app.calls, [['open', file, 'c']]);
  assert.equal(await call('goto', { id: 'e' }), 'gone by app', 'the only window with a book');
  assert.equal(await call('goto', { id: 'nowhere' }), 'failed: No such passage.');
  assert.match(await call('goto', { id: 'e', path: '/none.json' }), /^failed: .*is not open/);
  assert.deepEqual(JSON.parse(await call('where')).map(w => w.project), ['other', 'app'], 'the one used last is first');
  assert.deepEqual(other.calls, []);

  assert.match(await call('open'), /path must be given/);
  assert.match(await call('open', { path: 'x.json' }), /must be absolute/);
  assert.match(await call('open', { path: `${file}.none` }), /Cannot read .*ENOENT/);
  fs.writeFileSync(file, '{');
  assert.match(await call('open', { path: file }), /not valid JSON/);
});

test('when the window with the port closes, another takes over', async t => {
  const { make, call, home } = await setup(t);
  const one = await make('one', ['/one'], 2), two = await make('two', ['/two'], 1);
  assert.ok(one.server.port);
  assert.equal(two.server.port, null);
  fs.writeFileSync(path.join(home, 'vscode/junk.txt'), '');
  one.server.dispose();
  await eventually('taken over', () => two.server.port);
  assert.deepEqual(JSON.parse(await call('where')).map(w => w.project), ['two']);
  await new Promise(r => setTimeout(r, 200));
  assert.deepEqual([...one.warnings, ...two.warnings], [], 'sharing the port is not a problem to report');
});

test('a crashed window is forgotten, and another program on the port is reported', async t => {
  const { make, port, home } = await setup(t);
  const stranger = net.createServer().listen(port, '127.0.0.1');
  t.after(() => stranger.close());
  await new Promise(r => stranger.once('listening', r));
  fs.mkdirSync(path.join(home, 'vscode'), { recursive: true });
  // A process killed while listening leaves its socket behind.
  const dead = path.join(home, 'vscode/9-dead.sock');
  require('child_process').spawnSync(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(dead)}, () => process.kill(process.pid, 'SIGKILL'))`]);
  assert.ok(fs.existsSync(dead));
  const one = await make('one', ['/one'], 1);
  await eventually('a warning', () => one.warnings.length);
  assert.match(one.warnings[0], new RegExp(`another program uses port ${port}`));
  assert.ok(!fs.existsSync(dead));
  await new Promise(r => setTimeout(r, 200));
  assert.equal(one.warnings.length, 1, 'said once');
});

test('the closest folder wins when none is the repository itself', () => {
  const window = (...folders) => ({ state: { folders } });
  const book = (repository, files = {}) => ({ repository, files: new Map(Object.entries(files)) });
  const [above, inside, beside] = [window('/src'), window('/src/app/lib'), window('/src/app2')];
  assert.equal(windowFor([above, beside, inside], book('/src/app')), inside);
  assert.equal(windowFor([above, beside], book('/src/app')), above);
  assert.equal(windowFor([beside, window()], book('/src/app')), undefined);
  assert.equal(windowFor([beside, window(__dirname)], book(null, { A: 'server.test.js' })).state.folders[0], __dirname);
});
