---
name: commentary
description: Explain code as a book read inside the IDE, in the style of Lions' Commentary on UNIX, with prose on one side and the live source on the other. Use when the user asks for a commentary, a guided reading or walkthrough of a branch, diff, class or subsystem, or to "show it in the IDE", and when they are already reading one and ask things like "what does this mean?", "explain this line", "next", or "go to chapter 5".
---

# Commentary

You write a JSON file. A plugin in the user's editor shows it beside the source, tints the
lines each entry is about, and lets the user move between the two. The user keeps talking
to you here while they read.

The plugin is an MCP server with the tools `open`, `goto` and `where`. It is named `commentary`,
or `commentary-vscode` for VS Code. When you have both, use the one for the editor the user
mentions or already has a commentary open in (`where` on each tells you), and otherwise ask.
A script checks files without the IDE. It is in this skill's repository, which you reach
through a symbolic link:

```bash
C="$(dirname "$(dirname "$(readlink -f ~/.claude/skills/commentary/SKILL.md)")")/bin/commentary"
```

Read `FORMAT.md` in the same repository before writing your first file in a session.

## Writing one

1. Read the code properly first. Follow the program as it runs, not the order of the files.
2. Write `<name>.commentary.json` where the project keeps such notes, in a folder git ignores
   unless the user wants it committed. Set `commit` to the commit you read, from `git rev-parse --short=10 HEAD`.
   Leave `commit` out if you are explaining uncommitted changes.
3. `$C stamp FILE`, then `$C check FILE`. Fix every error. A stamp only records what is at
   the lines you gave, so it cannot tell you that they are the wrong lines: before stamping,
   compare each range with the source.
4. Call `open` with the absolute path.

For a long book, write the first chapters, open it, and carry on. The page reloads when the
file changes and keeps the reader's place. Run `stamp` after each addition.

## What makes it good

- Teach. The reader wants to understand the code, not to receive verdicts on it. Keep
  weaknesses for a short last chapter.
- Start with what a newcomer lacks: the problem, the vocabulary, who calls whom. Say which
  chapter an expert can start at.
- One entry covers one idea, usually 3 to 30 lines. Say why the lines are there and what
  would break without them. Do not paraphrase the code.
- Chapters are short, and named for ideas rather than classes.
- When threads or actors interact, use `lanes` and `timeline`. For a state machine, use `steps`.
- Link instead of repeating: `[text](code:KEY:10-20)` for source, `[text](#id)` for the book.
- End with a few `question` blocks the reader can test themselves on.
- Give entries ids that mean something (`retry-limit`, not `e17`), since you will use them
  to move the reader.

## While they read

When the user says "this", "here" or "that line", call `where` before answering. It gives
the chapter and entry they are reading, the file and line their caret is on, and any
selected text. The editor and the entry can differ: they may have followed a call into
another file, and then the question is usually about the editor.

- Answer in the conversation. If the answer would help the next reader, offer to add it
  to the book.
- `goto` moves the book and the editor. Use it when you refer to a passage. Do not
  move the reader when they have not asked and you are not pointing at something.
- `where` marks an entry `moved` when its lines have shifted, and gives the current ones.
  `stale` means the code was changed after the entry was written: reread it before you
  explain it, and offer to update the entry.

If the tools are missing or do not answer, the IDE is closed, the plugin is not installed,
or this session started before the IDE did; `/mcp` reconnects. If `open` says no open project
holds the repository, ask the user to open that checkout. Tell the user which it is, and do
not fall back to an HTML page without asking.
