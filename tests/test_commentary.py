import contextlib
import copy
import importlib.machinery
import importlib.util
import io
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

TOOL = Path(__file__).parent.parent / "bin" / "commentary"
loader = importlib.machinery.SourceFileLoader("commentary", str(TOOL))
commentary = importlib.util.module_from_spec(importlib.util.spec_from_loader("commentary", loader))
loader.exec_module(commentary)

SOURCE = "fun one() {\n   first()\n}\n\nfun two() {\n   second()\n}\n"


class WithRepository(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        (self.root / "a.kt").write_text(SOURCE)
        self.git("init", "-q")
        self.git("add", ".")
        self.git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x")
        self.file = self.root / "x.commentary.json"
        self.doc = {
            "format": "commentary/1", "title": "T", "commit": self.git("rev-parse", "--short=10", "HEAD"),
            "files": {"A": "a.kt"},
            "lanes": [{"id": "ui", "name": "UI"}],
            "parts": [{"chapters": [{"id": "c1", "title": "One", "blocks": [
                {"type": "text", "markdown": "See [two](code:A:5-7) and [e](#e1)."},
                {"type": "entry", "id": "e1", "file": "A", "lines": [5, 7], "markdown": "Two."},
                {"type": "timeline", "title": "t", "events": [{"lane": "ui", "markdown": "x"}]},
                {"type": "steps", "states": ["s"], "tracks": [{"name": "n", "steps": [{"state": 0, "markdown": "m"}]}]},
            ]}]}],
        }

    def git(self, *args):
        return subprocess.run(["git", "-C", self.root, *args], check=True, capture_output=True, text=True).stdout.strip()

    def run_tool(self, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = commentary.main([str(a) for a in args])
        return code, out.getvalue()

    def write(self, doc=None):
        self.file.write_text(json.dumps(doc or self.doc, ensure_ascii=False))

    def errors(self, change):
        doc = copy.deepcopy(self.doc)
        commentary.stamp(doc, commentary.Sources(doc, self.root))
        change(doc)
        return commentary.check(doc, commentary.Sources(doc, self.root))[0]

    @staticmethod
    def blocks(doc):
        return doc["parts"][0]["chapters"][0]["blocks"]


class Checking(WithRepository):
    def test_stamp_then_check_is_clean_and_stamp_is_stable(self):
        self.write()
        self.assertEqual((0, "stamped 1 of 1 entries\n"), self.run_tool("stamp", self.file))
        once = self.file.read_bytes()
        self.assertEqual((0, "1 entries, 0 errors, 0 warnings\n"), self.run_tool("check", self.file))
        self.run_tool("stamp", self.file)
        self.assertEqual(once, self.file.read_bytes())
        self.assertEqual({"first": "fun two() {", "last": "}"}, self.blocks(json.loads(once))[1]["anchor"])
        self.assertEqual([], list(self.root.glob(".commentary-*")))

    def test_the_commit_counts_not_the_working_tree(self):
        (self.root / "a.kt").write_text("changed\n")
        self.assertEqual([], self.errors(lambda d: None))
        self.assertTrue(self.errors(lambda d: d.pop("commit")))

    def test_each_mistake_is_reported(self):
        cases = {
            "format must be": lambda d: d.update(format="commentary/2"),
            "is not in": lambda d: d.update(commit="0123456789"),
            "does not exist": lambda d: d["files"].update(B="b.kt"),
            "relative to the repository": lambda d: d["files"].update(B="../b.kt"),
            "not listed in files": lambda d: self.blocks(d)[1].update(file="Z"),
            "has only": lambda d: self.blocks(d)[1].update(lines=[5, 99]),
            "lines must be": lambda d: self.blocks(d)[1].update(lines=[7, 5]),
            "anchor does not match": lambda d: self.blocks(d)[1].update(lines=[1, 3]),
            "already used": lambda d: self.blocks(d)[1].update(id="c1"),
            "no chapter or entry": lambda d: self.blocks(d)[0].update(markdown="[x](#nope)"),
            "write it as code:": lambda d: self.blocks(d)[0].update(markdown="[x](code:A)"),
            "link code:A:50": lambda d: self.blocks(d)[0].update(markdown="[x](code:A:50)"),
            "lane is not listed": lambda d: self.blocks(d)[2]["events"][0].update(lane="db"),
            "not an index": lambda d: self.blocks(d)[3]["tracks"][0]["steps"][0].update(state=1),
            "missing markdown": lambda d: self.blocks(d)[0].pop("markdown"),
        }
        for expected, change in cases.items():
            with self.subTest(expected):
                found = self.errors(change)
                self.assertTrue(any(expected in e for e in found), found)

    def test_an_unknown_block_is_only_a_warning(self):
        doc = copy.deepcopy(self.doc)
        self.blocks(doc).append({"type": "hologram"})
        errors, warnings = commentary.check(doc, commentary.Sources(doc, self.root))
        self.assertEqual([], errors)
        self.assertTrue(any("hologram" in w for w in warnings))

    def test_broken_json_names_the_line(self):
        self.file.write_text('{\n "a": ,\n}')
        with self.assertRaisesRegex(commentary.Failure, ":2: not valid JSON"):
            commentary.load(self.file)


if __name__ == "__main__":
    unittest.main()
