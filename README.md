# Commentary

Read a commentary beside the code it explains, in the manner of John Lions' *Commentary on
UNIX*, inside the IDE. Claude Code writes the commentary and answers questions about it; the
source stays in the normal editor, so navigation, search and debugging all work.

![The commentary on the left, with one entry highlighted. The lines it explains are highlighted in the editor on the right.](docs/screenshot.png)

The picture shows the plugin explaining its own code. To read that commentary, open this
repository in the IDE and right-click `examples/commentary-itself.commentary.json`.

It looks like this in VS Code:

![The same commentary in VS Code's side bar, in a light theme.](docs/vscode.png)

| Part | What it is |
|---|---|
| `FORMAT.md`, `format/` | The commentary file: JSON, with nothing in it specific to an editor |
| `web/` | The page that draws the book. Any editor with an embedded browser can host it |
| `bin/commentary` | Checks a file against its source (Python 3, no dependencies) |
| `skill/` | Teaches Claude Code to write commentaries and use the plugin |
| `intellij/` | The IntelliJ IDEA plugin, which is also an MCP server |
| `vscode/` | The VS Code extension, likewise |
| `examples/` | A commentary on this repository |

## Install

For VS Code, build the extension as described below, install the `.vsix` file with Extensions |
… | Install from VSIX, and follow [its README](vscode/README.md). For IntelliJ IDEA:

1. In version 2026.3 or later: Settings | Plugins | gear icon | Install Plugin from
   Disk, and choose `intellij/build/distributions/commentary-intellij-0.3.0.zip`. Open a project;
   that starts the server and makes the token.
2. Tell Claude Code about the server, once:

   ```bash
   claude mcp add --transport http --scope user commentary http://127.0.0.1:41977/mcp --header "Authorization: Bearer $(cat ~/.commentary/token)"
   ```

3. Give Claude Code the skill, from this folder:

   ```bash
   ln -s "$PWD/skill" ~/.claude/skills/commentary
   ```

4. Start a new Claude Code session and ask for a commentary.

The two editors use different ports and share the token, so you can set up both.

## Read

- Scrolling the book moves the editor. The Follow box turns that off.
- Clicking a line number, or a link to code, puts the caret there, ready for Go to Declaration.
- Moving the caret into lines an entry covers moves the book to that entry.
- Next Entry, Previous Entry and Back to Current Entry are in Tools | Commentary and on the
  book's title bar. Their keys are Ctrl+Alt+Shift with `]`, `[` and `\`.
- A commentary can be opened without Claude: right-click a `.commentary.json` file.

Entries keep to their lines as you edit. After larger changes, the plugin finds an entry again
by its first and last line. It marks "source changed" on those it cannot find.

## Build for IntelliJ IDEA

```bash
cd intellij
```

```bash
./gradlew test buildPlugin
```

`./gradlew runIde --args=/path/to/project` starts a sandbox IDE on port 41978, beside your own.
Add `-PpageDebugPort=9333` to attach browser developer tools to the page. The build uses the
IDE named in `intellij/gradle.properties` and the JCEF plugin that IDE has installed.

The script has its own tests: `python3 tests/test_commentary.py`.

## Build for VS Code

```bash
cd vscode
```

```bash
npm install && npm run package
```

There is nothing to compile. `npm test` checks the types, runs the unit tests, and runs more
inside a real VS Code with a profile of its own. It downloads one unless `VSCODE` names the
program to use, which on a Mac is `/Applications/Visual Studio Code.app/Contents/MacOS/Code`.

## Another editor

Show `web/` in an embedded browser, implement the messages listed at the top of
`web/commentary.js`, place entries as FORMAT.md describes, and serve the three MCP tools. The
files, the script and the skill stay as they are.

## Licence

MIT; see [LICENSE](LICENSE). The page includes
[markdown-it](https://github.com/markdown-it/markdown-it), also MIT, whose licence is in
`web/vendor/markdown-it.LICENSE`.
