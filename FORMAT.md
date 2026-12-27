# The commentary format, version 1

A commentary is one JSON file, normally named `<something>.commentary.json`. It holds
the prose and says which source lines each piece of prose is about. It never holds the
source itself: the editor already has that.

Nothing in the file is specific to an editor. Paths are relative to the repository
root and use forward slashes, line numbers start at 1 and ranges include both ends,
and prose is Markdown.

The formal definition is [format/commentary.schema.json](format/commentary.schema.json).
`bin/commentary check` tests a file against the rules below.

## Example

```json
{
  "format": "commentary/1",
  "title": "A Commentary on the Print Queue",
  "subtitle": "How a document gets from Print to paper",
  "commit": "3f9c1e07ab",
  "files": {
    "PQ": "src/print/PrintQueue.kt"
  },
  "lanes": [
    { "id": "feeder", "name": "Feeder", "description": "The thread that talks to the printer." }
  ],
  "parts": [
    {
      "title": "Part I. The code",
      "chapters": [
        {
          "id": "waiting",
          "title": "1. Waiting your turn",
          "blocks": [
            { "type": "text", "markdown": "Documents print in the order they arrive." },
            {
              "type": "entry",
              "id": "enqueue",
              "file": "PQ",
              "lines": [42, 48],
              "markdown": "A new document joins the end. See also [cancelling](code:PQ:61-70)."
            }
          ]
        }
      ]
    }
  ]
}
```

## Top level

| Field | Required | Meaning |
|---|---|---|
| `format` | yes | Always `commentary/1`. A reader must refuse a major version it does not know. |
| `title` | yes | Title of the book. |
| `subtitle` | no | One line under the title. Markdown, inline only. |
| `commit` | no | The commit the line numbers belong to. Without it they belong to the working tree. |
| `files` | yes | Short key to repository-relative path. Keys match `[A-Za-z0-9_-]+`. |
| `lanes` | no | Threads or actors that `timeline` blocks refer to. Colours follow this order. |
| `parts` | yes | Parts, each with an optional `title` and a list of `chapters`. |

A chapter has an `id` (unique in the file), a `title`, and `blocks`.

## Blocks

| `type` | Fields | Use |
|---|---|---|
| `text` | `markdown` | Ordinary prose. `###` headings are fine inside it. |
| `entry` | `id`, `file`, `lines`, `markdown`, optional `anchor` | Prose about a range of source lines. The heart of the format. |
| `note` | `title`, `markdown`, optional `kind`: `note` or `rule` | A boxed aside. |
| `lanes` | none | Prints the legend of the top-level `lanes`. |
| `timeline` | `title`, `events`: `[{ "lane", "markdown" }]`, optional `markdown` | Threads colliding, in time order. |
| `steps` | optional `title` and `states`, `tracks`: `[{ "name", optional "intro", "steps" }]` | A walk the reader steps through. Each step has `markdown`, and optionally `state` (an index into `states`) and `facts` (label to Markdown). |
| `question` | `question`, `markdown` | A question whose answer starts hidden. |

A reader that meets an unknown block type shows its `markdown`, if it has any, and goes on.

## Links inside Markdown

- `[text](code:PQ:61-70)` or `[text](code:PQ:61)` shows those lines.
- `[text](#waiting)` goes to a chapter or an entry by `id`.
- `http` and `https` links open in a browser. Raw HTML is shown as text, never run.

## Anchors: surviving edits

Source moves after a commentary is written. An entry can carry

```json
"anchor": { "first": "fun enqueue(document: Document) {", "last": "}" }
```

the first and last source lines of its range, trimmed. `bin/commentary stamp` fills these
in from the source; do not write them by hand. A reader places an entry like this:

1. Both lines still match at `lines`: the entry is **ok**.
2. Otherwise, take the nearest place where `first` matches and `last` matches the same
   distance below. The entry has **moved**.
3. Otherwise, the entry is **stale**: show the original lines, with a warning.
4. If the file does not exist, the entry is **missing**.

An entry with no anchor is taken as **ok** when its lines exist, and **stale** otherwise.

## Talking to a running editor

An editor that shows commentaries serves MCP (Model Context Protocol) over Streamable HTTP
at `http://127.0.0.1:<port>/mcp`. The IntelliJ plugin uses port 41977, and the VS Code extension
41979. Every request needs
`Authorization: Bearer <token>`, where the token is the content of `~/.commentary/token`.
The first editor to start makes that file, readable only by the user, and others reuse it.

The server speaks revision 2026-07-28, and 2025-11-25, 2025-06-18 and 2025-03-26 for older
clients. An editor should offer these three tools under these names:

| Tool | Arguments | Does |
|---|---|---|
| `open` | `path`, optional `at` | Shows a commentary, starting at the chapter or entry `at`. Reports how many entries are ok, moved, stale or missing, and names the last two kinds. |
| `goto` | `id`, optional `path` | Moves the book and the editor to a chapter or entry. |
| `where` | none | Says what each open project is showing, the one used last first. |

`where` answers with a JSON list as text:

```json
[
  {
    "project": "/Users/me/src/app",
    "commentary": "/Users/me/src/app/review/x.commentary.json",
    "title": "A Commentary on the Print Queue",
    "chapter": { "id": "waiting", "title": "1. Waiting your turn" },
    "entry": { "id": "enqueue", "path": "src/print/PrintQueue.kt", "lines": [45, 51], "status": "moved" },
    "editor": {
      "path": "src/print/PrintQueue.kt", "line": 66,
      "selection": { "lines": [64, 73], "text": "…" }
    }
  }
]
```

`entry.lines` is where the entry is now, not where the file says it was. `chapter`, `entry`,
`editor` and `selection` are `null` when there is none. `editor` is the file the user is
looking at, which need not be the one the entry is about.
