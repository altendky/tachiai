#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""The playlist names that the iPhone's Debug build logs for ABEMA (#1710) are
in no Release build, for no other provider and in no other app.

Reads the Swift sources as a Release build compiles them: without what stands
in `#if DEBUG`."""

from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[2]
APPLE = ROOT / "apps/apple"
PROJECT = APPLE / "Tachiai.xcodeproj/project.pbxproj"
HOST = APPLE / "TachiaiHost/Sources/TachiaiHost"
# The core's functions that name them, what logs them and the lines' names;
# and the channel probe of #1733, which names a channel's stream.
MARKS = re.compile(
    r"(?i)hls_?key_?hosts|hls_?unused_?tags|AbemaPlaylistNotes|KEY_HOST|TAG_LEFT_OUT|TAG_REFUSED|AbemaChannelProbe|CHANNEL_PROBE")
SOURCES = {".swift", ".kt", ".kts", ".java", ".ts", ".tsx", ".js", ".mjs", ".cjs", ".go", ".rs", ".html"}
SKIPPED = {"build", ".build", "node_modules", "dist", "dist-electron", "target", ".gradle"}


def compiled(text, defined=frozenset()):
    """The lines a build compiles with these conditions defined. A condition
    other than DEBUG may hold or not, so all its branches count as compiled."""
    lines, open_blocks = [], []

    def verdict(condition):
        """True, False, or None when it depends on more than DEBUG."""
        parts = [part.strip() for part in condition.split("//")[0].split("&&")]
        if "||" in condition:
            return None
        values = {"DEBUG": "DEBUG" in defined, "!DEBUG": "DEBUG" not in defined}
        known = [values.get(part) for part in parts]
        return False if False in known else None if None in known else True

    for line in text.splitlines():
        word = line.strip()
        if match := re.match(r"#if\s+(.*)", word):
            now = verdict(match[1])
            open_blocks.append([now is not False, now is True])
        elif match := re.match(r"#elseif\s+(.*)", word):
            block, now = open_blocks[-1], verdict(match[1])
            block[0] = not block[1] and now is not False
            block[1] = block[1] or now is True
        elif re.match(r"#else\b", word):
            block = open_blocks[-1]
            block[0] = not block[1]
        elif re.match(r"#endif\b", word):
            open_blocks.pop()
        elif all(block[0] for block in open_blocks):
            lines.append(line)
    if open_blocks:
        raise ValueError("an #if is not closed")
    return "\n".join(lines)


def code(text):
    """Without comments of their own line."""
    return "\n".join(line for line in text.splitlines() if not line.strip().startswith("//"))


def swift():
    return [path for path in APPLE.rglob("*.swift") if not SKIPPED & set(path.parts) and "Tests" not in path.parts]


def marked(text):
    return sorted(set(MARKS.findall(code(text))))


class Conditions(unittest.TestCase):
    def test_debug_code_is_not_compiled_for_release(self):
        text = "a\n#if DEBUG\nb\n#else\nc\n#endif\n#if DEBUG && canImport(Network)\nd\n#endif\n#if !DEBUG\ne\n#endif"
        self.assertEqual(compiled(text), "a\nc\ne")
        self.assertEqual(compiled(text, {"DEBUG"}), "a\nb\nd")

    def test_any_other_condition_counts_as_compiled(self):
        self.assertEqual(compiled("#if os(iOS) || DEBUG\na\n#elseif X\nb\n#else\nc\n#endif"), "a\nb\nc")

    def test_nested(self):
        self.assertEqual(compiled("#if canImport(os)\n#if DEBUG\na\n#endif\nb\n#endif"), "b")


class Isolation(unittest.TestCase):
    def test_release_has_none_of_it(self):
        found = {str(path.relative_to(ROOT)): marks for path in swift() if (marks := marked(compiled(path.read_text())))}
        self.assertEqual(found, {})

    def test_only_abema_playback_uses_it_in_debug(self):
        """So this check finds what it looks for, and Twitch has none."""
        found = {
            str(path.relative_to(HOST)) if path.is_relative_to(HOST) else str(path)
            for path in swift() if marked(compiled(path.read_text(), {"DEBUG"}))
        }
        self.assertEqual(
            found, {"Abema/AbemaPlaylistNotes.swift", "Abema/AbemaChannelProbe.swift", "Playback/AbemaPlayback.swift"})

    def test_release_does_not_define_debug(self):
        """Neither the project nor a package turns DEBUG on for every build."""
        blocks = re.findall(
            r"isa = XCBuildConfiguration;.*?name = (\w+);", PROJECT.read_text(), re.S)
        self.assertEqual(set(blocks), {"Debug", "Release"})
        for body, name in re.findall(
                r"isa = XCBuildConfiguration;(.*?)name = (\w+);", PROJECT.read_text(), re.S):
            if name == "Release":
                self.assertNotRegex(body, r"\bDEBUG\b")
        for package in APPLE.rglob("Package.swift"):
            if not SKIPPED & set(package.parts):
                self.assertNotIn("DEBUG", package.read_text(), package)

    def test_no_other_app_uses_it(self):
        found = []
        for app in (path for path in (ROOT / "apps").iterdir() if path != APPLE):
            for folder, folders, files in app.walk():
                folders[:] = [name for name in folders if name not in SKIPPED]
                found += [
                    str((folder / name).relative_to(ROOT)) for name in files
                    if Path(name).suffix in SOURCES and marked((folder / name).read_text(errors="replace"))
                ]
        self.assertEqual(found, [])


if __name__ == "__main__":
    unittest.main()
