// Runs suite.js inside a real VS Code with a profile of its own. Set VSCODE to the program to
// use; otherwise @vscode/test-electron downloads one.
'use strict';
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { runTests } = require('@vscode/test-electron');

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cv-')));
const project = path.join(scratch, 'app'), opened = path.join(scratch, 'link');
fs.mkdirSync(path.join(project, '.git'), { recursive: true });
fs.symlinkSync(project, opened);   // opened through a link, as /tmp is on a Mac

const wait = () => new Promise(resolve => setTimeout(resolve, 500));
const freePort = () => new Promise(resolve => {
  const probe = net.createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});
freePort().then(port => runTests({
  vscodeExecutablePath: process.env.VSCODE,
  extensionDevelopmentPath: path.join(__dirname, '../..'),
  extensionTestsPath: path.join(__dirname, 'suite.js'),
  extensionTestsEnv: { COMMENTARY_HOME: path.join(scratch, 'home'), COMMENTARY_PORT: String(port), COMMENTARY_TEST: project },
  launchArgs: [opened, `--user-data-dir=${path.join(scratch, 'user')}`, `--extensions-dir=${path.join(scratch, 'extensions')}`,
    '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes'],
})).then(() => 0, e => { console.error(String(e)); return 1; }).then(async code => {
  await wait();
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  process.exit(code);
});
