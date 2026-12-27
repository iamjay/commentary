// @ts-check
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const { Reader, VIEW } = require('./reader');
const { CommentaryServer } = require('./server');

/** @param {vscode.ExtensionContext} context */
async function activate(context) {
  const reader = new Reader(context);

  const open = async file => {
    try {
      await reader.open(file);
    } catch (e) {
      reader.warn(file, e);
    }
  };
  const move = by => async () => {
    const entry = reader.neighbour(by);
    if (entry) await reader.goTo(entry.id);
  };
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW, { resolveWebviewView: view => show(view, reader, context) },
      { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand('commentary.open', async () => {
      const chosen = await vscode.window.showOpenDialog({ title: 'Open Commentary', filters: { Commentary: ['json'] } });
      if (chosen) await open(chosen[0].fsPath);
    }),
    vscode.commands.registerCommand('commentary.openFile', async uri => {
      const file = uri ?? vscode.window.activeTextEditor?.document.uri;
      if (file) await open(file.fsPath);
    }),
    vscode.commands.registerCommand('commentary.next', move(1)),
    vscode.commands.registerCommand('commentary.previous', move(-1)),
    vscode.commands.registerCommand('commentary.back', move(0)));

  let focused = Date.now();
  context.subscriptions.push(vscode.window.onDidChangeWindowState(() => { focused = Date.now(); }));
  const real = folder => fs.existsSync(folder) ? fs.realpathSync(folder) : folder;
  const project = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? 'this window';
  const server = new CommentaryServer({
    version: context.extension.packageJSON.version,
    warn: text => { vscode.window.showWarningMessage(text); },
    home: process.env.COMMENTARY_HOME,   // these two are for the tests
    port: process.env.COMMENTARY_PORT ? Number(process.env.COMMENTARY_PORT) : undefined,
    window: {
      state: () => ({
        folders: (vscode.workspace.workspaceFolders ?? []).map(f => real(f.uri.fsPath)),
        focused: vscode.window.state.focused ? Date.now() : focused,
        commentary: reader.book?.path ?? null,
        where: reader.where(),
      }),
      async open(file, at) {
        await reader.open(file, at);
        const placed = Object.entries(reader.placements());
        const with_ = status => placed.filter(([, p]) => p.status === status).map(([id]) => id);
        const counts = ['ok', 'moved', 'stale', 'missing'].map(s => [with_(s).length, s]).filter(([n]) => n).map(([n, s]) => `${n} ${s}`);
        return [`Open in ${project()}. Entries: ${counts.join(', ') || 'none'}.`,
          ...['stale', 'missing'].filter(s => with_(s).length).map(s => `${s}: ${with_(s).join(', ')}`)].join('\n');
      },
      async goto(id) {
        await reader.goTo(id);
        return `At ${id} in ${project()}.`;
      },
    },
  });
  context.subscriptions.push(server);
  await server.start();
  return { reader, server };   // for the tests
}

/** Puts the shared page in the view. @param {vscode.WebviewView} view @param {InstanceType<typeof import('./reader').Reader>} reader @param {vscode.ExtensionContext} context */
function show(view, reader, context) {
  const web = vscode.Uri.joinPath(context.extensionUri, 'web'), { webview } = view;
  const nonce = crypto.randomUUID();
  const policy = `default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'`;
  webview.options = { enableScripts: true, localResourceRoots: [web] };
  webview.onDidReceiveMessage(message => {
    if (message.type === 'ready') reader.attach(m => { webview.postMessage(m); });
    else reader.receive(message);
  });
  view.onDidDispose(() => { reader.post = null; });
  reader.restore();
  webview.html = fs.readFileSync(path.join(web.fsPath, 'index.html'), 'utf8')
    .replace('<!--csp-->', `<meta http-equiv="Content-Security-Policy" content="${policy}">`)
    .replace(/(<link rel="stylesheet" href=")([^"]+)/g, (_, tag, name) => `${tag}${webview.asWebviewUri(vscode.Uri.joinPath(web, name))}`)
    .replace(/<script src="([^"]+)"/g, (_, name) => `<script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(web, name))}"`);
}

module.exports = { activate };
