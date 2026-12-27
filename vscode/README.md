# Commentary for VS Code

Read a commentary beside the code it explains, in the manner of John Lions' *Commentary on
UNIX*. Claude Code writes the commentary and answers questions about it; the source stays in
the normal editor.

![The book on the left, with one entry highlighted. The lines it explains are highlighted in the editor on the right.](https://raw.githubusercontent.com/iamjay/commentary/main/docs/vscode.png)

## Set up

1. Install the extension. When it first starts, it makes the token used below.
2. Tell Claude Code about it, once:

   ```bash
   claude mcp add --transport http --scope user commentary-vscode http://127.0.0.1:41979/mcp --header "Authorization: Bearer $(cat ~/.commentary/token)"
   ```

3. Give Claude Code the skill, from a copy of [the repository](https://github.com/iamjay/commentary):

   ```bash
   ln -s "$PWD/skill" ~/.claude/skills/commentary
   ```

4. Start a new Claude Code session and ask for a commentary.

## Read

- Scrolling the book moves the editor. The Follow box turns that off.
- Clicking a line number, or a link to code, puts the caret there.
- Moving the caret into lines an entry covers moves the book to that entry.
- Next Entry, Previous Entry and Back to Current Entry are on the book's title bar. Their keys
  are Ctrl+Alt+Shift with `]`, `[` and `\`.
- Without Claude: right-click a `.commentary.json` file and choose Open as Commentary.

The book starts in the side bar on the left. You can drag it to the one on the right.
