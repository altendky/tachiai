#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Keep every copy of ABEMA's pinned public bundle identity equal to one manifest.

providers/abema/bundles.json is the only place a pin is edited. Code that can
read it does so directly. Copies that cannot (classic worker text, Android
assets, Kotlin constants and fixtures) are rewritten here with --write and
compared with --check. The module scan is check-only: a changed module ID or
export is a code change that needs review, not a regenerated value.
"""

import argparse
import difflib
import json
from pathlib import Path
import re
import subprocess
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = "providers/abema/bundles.json"
PREFIX = "https://abema.tv/assets/compat/"
BEGIN, END = "abema-bundles:begin", "abema-bundles:end"
MAXIMUM_BYTES = 2 * 1024 * 1024  # AbemaPublicBundleIdentity.maximumBytes

ANDROID = "apps/android/app/src"
ASSETS = ANDROID + "/main/assets/abema/"
KOTLIN = "/kotlin/net/fstab/tachiai/provider/abema/"

# Files that read the manifest at build, test or run time.
READERS = (
    "apps/web/src/abema-bundles.ts",
    "apps/web/scripts/prepare-abema-app-runtime.mjs",
    "apps/web/scripts/abema-browser-episode-eme.mjs",
    "apps/web/scripts/abema-backend-bootstrap.py",
    "apps/web/tests/abema-provider-frame.spec.ts",
    "apps/desktop/tests/policy.test.mjs",
    "scripts/tests/web-abema-backend-bootstrap.test.py",
    "scripts/tests/web-abema-episode-eme.test.py",
)

# Code that executes factories from the pinned bundles. The debug opaque broker
# runs inside ABEMA's live page and scripts/abema-helper-runtime.cjs pins an
# older helper asset, so neither is bound to this manifest.
CONSUMERS = (
    ASSETS + "native-bootstrap.js",
    ASSETS + "metadata-runtime.js",
    ASSETS + "isolate-loader.js",
    ANDROID + "/debug/assets/abema/cached-helper.js",
    "apps/web/src/abema-app-worker.ts",
    "apps/web/src/abema-app-opaque.ts",
    "apps/web/scripts/abema-browser-episode-eme.mjs",
    "apps/web/scripts/abema-episode-source-helper.cjs",
    "apps/web/scripts/abema-guest-helper.cjs",
    "apps/web/scripts/abema-source-helper.cjs",
    "apps/web/scripts/abema-region-helper.cjs",
)
LOAD = re.compile(r"\b(?:__load|load|require)\((\d+)\)")
ACCESS = re.compile(r"\b(?:__load|load|require)\((\d+)\)\s*\??\.\s*([A-Za-z_$][\w$]*)")
# A refused module that the worker's live selection loads as an inert stand-in
# (#1221). It must stay one of the manifest's refusals when IDs move.
INERT = re.compile(r"\bNumber\(name\) === (\d+)")


def bundles(manifest, key, value):
    return [bundle for bundle in manifest["bundles"] if bundle[key] == value]


def android(manifest):
    return [bundle for bundle in manifest["bundles"] if bundle["android"]]


def kotlin_int(value):
    return f"{value:_}"


def render_android_enum(manifest):
    lines = ["internal enum class AbemaPublicBundleAsset(val uri: URI, val sha256: String, val expectedBytes: Int) {"]
    for bundle in android(manifest):
        lines += [f'    {bundle["android"]}(URI("{bundle["url"]}"),',
                  f'        "{bundle["sha256"]}", {kotlin_int(bundle["size"])}),']
    return lines + ["}"]


def render_android_test_pins(manifest):
    lines = ["    private val pinned = mapOf("]
    for bundle in android(manifest):
        lines += [f'        AbemaPublicBundleAsset.{bundle["android"]} to Triple("{bundle["url"]}",',
                  f'            "{bundle["sha256"]}", {kotlin_int(bundle["size"])}),']
    return lines + ["    )"]


def render_web_worker_pins(manifest):
    lines = ["  const pins = {"]
    lines += [f"    '{bundle['name']}': [{bundle['size']}, '{bundle['sha256']}']," for bundle in bundles(manifest, "web", "core")]
    return lines + ["  };"]


# The desktop app fetches the web runtime's files itself, in the prepare
# script's order (core, then eme), and cannot read the manifest once packaged.
def render_desktop_runtime_pins(manifest):
    lines = []
    for bundle in bundles(manifest, "web", "core") + bundles(manifest, "web", "eme"):
        lines += [f"  {{ name: '{bundle['name']}', size: {bundle['size']}, sha256: '{bundle['sha256']}',",
                  f"    url: '{bundle['url']}' }},"]
    return lines


REGIONS = {
    ANDROID + "/main" + KOTLIN + "AbemaPublicBundleCache.kt": {"android-enum": render_android_enum},
    "apps/desktop/src/abema-runtime.ts": {"desktop-runtime-pins": render_desktop_runtime_pins},
    ANDROID + "/test" + KOTLIN + "AbemaPublicBundleCacheTest.kt": {"android-test-pins": render_android_test_pins},
    "apps/web/src/abema-app-worker.ts": {"web-worker-pins": render_web_worker_pins},
}


def version(manifest):
    return manifest["appVersion"]


# The version as a regex escapes it: once inside a JavaScript regex literal,
# twice inside a Kotlin string that becomes a regex.
def version_regex(manifest):
    return manifest["appVersion"].replace(".", "\\.")


def version_kotlin_regex(manifest):
    return manifest["appVersion"].replace(".", "\\\\.")


def refused(manifest):
    return ", ".join(str(value) for value in manifest["episodeRefusedModules"])


APP_VERSION = re.compile(r"\bappVersion: '([^']*)'")
CLIENT_VERSION = re.compile(r"\bversion: '([^']*)', environment: 'production'")
MEDIA_TOKEN_VERSION = re.compile(r"&appVersion=(v\d+\.\d+\.\d+)(?=[\"&#])")
# (pattern with one value group, expected match count, value)
PATTERNS = {
    ASSETS + "native-bootstrap.js": ((APP_VERSION, 1, version), (CLIENT_VERSION, 1, version)),
    ASSETS + "metadata-runtime.js": ((APP_VERSION, 1, version),),
    "apps/web/src/abema-app-worker.ts": ((CLIENT_VERSION, 1, version),
                                         (re.compile(r"\[([\d, ]*)\]\.includes\(Number\(name\)\)"), 1, refused)),
    "apps/web/scripts/abema-episode-source-helper.cjs": ((CLIENT_VERSION, 1, version),),
    "apps/web/scripts/abema-guest-helper.cjs": ((re.compile(r"\[([\d, ]*)\]\.includes\(Number\(id\)\)"), 1, refused),),
    ANDROID + "/test" + KOTLIN + "AbemaReplayLengthTest.kt": ((re.compile(r"&appVersion=([^\"&]*)\""), 1, version),),
    ANDROID + "/main" + KOTLIN + "AbemaMetadataRuntimePolicy.kt":
        ((re.compile(r"&appVersion=(v[0-9\\.]+)\"\)"), 1, version_kotlin_regex),),
    "scripts/tests/abema-metadata-runtime.test.cjs": ((re.compile(r"&appVersion=(v[0-9\\.]+)\$/"), 1, version_regex),),
    ANDROID + "/androidTest" + KOTLIN + "AbemaModernChannelContextDeviceTest.kt":
        ((re.compile(r"get\('appVersion'\) !== '([^']*)'"), 1, version),),
    # The core's media-token request (#1373) and its vectors.
    "packages/core/src/provider/abema/request.rs": ((re.compile(r'const APP_VERSION: &str = "([^"]*)";'), 1, version),),
    "conformance/provider/abema/request-url.json": ((MEDIA_TOKEN_VERSION, 5, version),),
    "conformance/provider/abema/request-operation.json": ((MEDIA_TOKEN_VERSION, 8, version),),
    "conformance/provider/abema/request-url-valid.json": ((MEDIA_TOKEN_VERSION, 8, version),),
}


def validate(manifest):
    errors = []
    expect = lambda condition, message: condition or errors.append(MANIFEST + ": " + message)
    if not expect(isinstance(manifest, dict) and set(manifest) == {"schema", "appVersion", "bundles", "episodeRefusedModules"},
                  "unexpected top-level keys"):
        return errors
    expect(manifest["schema"] == 1, "schema must be 1")
    expect(isinstance(manifest["appVersion"], str) and re.fullmatch(r"v\d+\.\d+\.\d+", manifest["appVersion"]),
           "appVersion must look like vYY.MMDD.N")
    keys = {"role", "name", "web", "android", "url", "chunk", "size", "sha256", "modules"}
    modules = {}
    for index, bundle in enumerate(manifest["bundles"] if isinstance(manifest["bundles"], list) else []):
        where = f"bundles[{index}]"
        if not expect(isinstance(bundle, dict) and set(bundle) == keys, where + " has unexpected keys"):
            continue
        name = bundle["url"][len(PREFIX):] if isinstance(bundle["url"], str) and bundle["url"].startswith(PREFIX) else ""
        expect(re.fullmatch(r"[0-9a-f]{16}\.[\w.-]+\.js", name), where + ".url must be one file under " + PREFIX)
        expect(bundle["name"] is None or re.fullmatch(r"[a-z]+\.js", str(bundle["name"])), where + ".name")
        expect(bundle["web"] in {None, "core", "eme"} and (bundle["web"] is None) == (bundle["name"] is None), where + ".web")
        expect(bundle["android"] is None or re.fullmatch(r"[A-Z][A-Z_]*", str(bundle["android"])), where + ".android")
        expect(bundle["web"] or bundle["android"], where + " is used by neither web nor Android")
        expect(type(bundle["chunk"]) is int, where + ".chunk")
        expect(type(bundle["size"]) is int and 0 < bundle["size"] <= MAXIMUM_BYTES, where + ".size")
        expect(isinstance(bundle["sha256"], str) and re.fullmatch(r"[0-9a-f]{64}", bundle["sha256"]), where + ".sha256")
        if expect(isinstance(bundle["modules"], dict), where + ".modules"):
            for module, exports in bundle["modules"].items():
                expect(re.fullmatch(r"[1-9]\d*", module) and module not in modules, f"{where}.modules[{module}] id")
                expect(isinstance(exports, list) and len(set(exports)) == len(exports) and
                       all(isinstance(value, str) and re.fullmatch(r"[A-Za-z_$][\w$]*", value) for value in exports),
                       f"{where}.modules[{module}] exports")
                modules[module] = exports
    for key in ("role", "name", "android", "url", "sha256"):
        values = [bundle[key] for bundle in manifest["bundles"] if isinstance(bundle, dict) and bundle.get(key) is not None]
        expect(len(values) == len(set(values)), f"duplicate bundle {key}")
    refusals = manifest["episodeRefusedModules"]
    expect(isinstance(refusals, list) and all(str(value) in modules for value in refusals) and len(set(refusals)) == len(refusals),
           "episodeRefusedModules must name distinct manifest modules")
    return errors


def module_errors(manifest, read):
    errors, modules, loaded, texts = [], {}, {}, {}
    for bundle in manifest["bundles"]:
        modules.update(bundle["modules"])
    refusals = {str(value) for value in manifest["episodeRefusedModules"]}
    for path in CONSUMERS:
        text = texts[path] = read(path)
        for module in INERT.findall(text):
            if module not in refusals:
                errors.append(f"{path}: gives module {module} an inert stand-in, which {MANIFEST} does not list as a refusal")
        for module in LOAD.findall(text):
            loaded.setdefault(module, set()).add(path)
            if module not in modules:
                errors.append(f"{path}: loads module {module}, which {MANIFEST} does not list")
        for module, export in ACCESS.findall(text):
            if module in modules and export not in modules[module]:
                errors.append(f"{path}: uses {module}.{export}, which {MANIFEST} does not list")
    for module, exports in modules.items():
        if not exports:
            if module not in refusals:
                errors.append(f"{MANIFEST}: module {module} lists no export and is not an episode refusal")
            continue
        if module not in loaded:
            errors.append(f"{MANIFEST}: module {module} is not loaded by any consumer")
            continue
        for export in exports:
            if not any(re.search(r"\.\s*" + re.escape(export) + r"\b", texts[path]) for path in loaded[module]):
                errors.append(f"{MANIFEST}: export {module}.{export} is not used by any consumer that loads it")
    return errors


def regenerate(manifest, path, text):
    """Return text with every registered region and pattern set from manifest, plus errors."""
    errors = []
    for region, render in REGIONS.get(path, {}).items():
        lines = text.split("\n")
        begins = [index for index, line in enumerate(lines) if line.strip().split(" ")[1:3] == [BEGIN, region]]
        ends = [index for index, line in enumerate(lines) if line.strip().split(" ")[1:3] == [END, region]]
        if len(begins) != 1 or len(ends) != 1 or ends[0] < begins[0]:
            errors.append(f"{path}: expected one '{BEGIN} {region}' ... '{END} {region}' block")
            continue
        lines[begins[0] + 1:ends[0]] = render(manifest)
        text = "\n".join(lines)
    for pattern, count, value in PATTERNS.get(path, ()):
        found = len(pattern.findall(text))
        if found != count:
            errors.append(f"{path}: expected {count} match(es) of {pattern.pattern!r}, found {found}")
            continue
        text = pattern.sub(lambda match: match.group(0)[:match.start(1) - match.start(0)] + value(manifest) +
                           match.group(0)[match.end(1) - match.start(0):], text)
    return text, errors


def sweep_errors(manifest, paths, read_bytes):
    """Current values may appear only in registered copies, the manifest and historical docs."""
    registered = set(READERS) | set(REGIONS) | set(PATTERNS) | {MANIFEST}
    needles = {manifest["appVersion"], version_regex(manifest), version_kotlin_regex(manifest)} | \
              {bundle["sha256"] for bundle in manifest["bundles"]} | \
              {bundle["url"][len(PREFIX):] for bundle in manifest["bundles"]}
    errors = []
    for path in paths:
        if path in registered or path.startswith("docs/"):
            continue
        try:
            data = read_bytes(path)
        except (FileNotFoundError, IsADirectoryError):
            continue
        for needle in sorted(needles):
            if needle.encode() in data:
                errors.append(f"{path}: contains pinned value {needle}; read {MANIFEST} or register the copy in "
                              "scripts/abema-bundle-manifest.py")
    return errors


def reader_errors(read):
    return [f"{path}: expected to read {MANIFEST}" for path in READERS if MANIFEST.split("/", 1)[1] not in read(path)]


def run(root, write=False, paths=None):
    manifest_text = (root / MANIFEST).read_text(encoding="utf-8")
    manifest = json.loads(manifest_text)
    errors = validate(manifest)
    if errors:
        return errors
    read = lambda path: (root / path).read_text(encoding="utf-8")
    for path in sorted(set(REGIONS) | set(PATTERNS)):
        current = read(path)
        expected, problems = regenerate(manifest, path, current)
        errors += problems
        if expected != current:
            if write:
                (root / path).write_text(expected, encoding="utf-8")
                print(f"rewrote {path}")
            else:
                changed = [line for line in difflib.unified_diff(current.split("\n"), expected.split("\n"), lineterm="", n=0)
                           if line[:1] in "+-" and line[:3] not in {"+++", "---"}]
                errors.append(f"{path}: differs from {MANIFEST}; run scripts/abema-bundle-manifest.py --write\n  " +
                              "\n  ".join(changed[:8]))
    errors += reader_errors(read)
    errors += module_errors(manifest, read)
    if paths is None:
        listed = subprocess.run(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
                                cwd=root, check=True, capture_output=True).stdout
        paths = [path for path in listed.decode().split("\0") if path]
    errors += sweep_errors(manifest, paths, lambda path: (root / path).read_bytes())
    return errors


class SelfTest(unittest.TestCase):
    """Mutate in-memory copies of the real files; nothing is written."""

    @classmethod
    def setUpClass(cls):
        cls.manifest = json.loads((ROOT / MANIFEST).read_text(encoding="utf-8"))
        cls.files = {path: (ROOT / path).read_text(encoding="utf-8")
                     for path in set(REGIONS) | set(PATTERNS) | set(CONSUMERS) | set(READERS)}
        # Start from regenerated copies so a working-tree mismatch is left to --check.
        for path in set(REGIONS) | set(PATTERNS):
            cls.files[path] = regenerate(cls.manifest, path, cls.files[path])[0]

    def check(self, files, manifest=None):
        manifest = manifest or self.manifest
        errors = validate(manifest)
        for path in sorted(set(REGIONS) | set(PATTERNS)):
            expected, problems = regenerate(manifest, path, files[path])
            errors += problems + ([path + ": differs"] if expected != files[path] else [])
        return errors + reader_errors(files.__getitem__) + module_errors(manifest, files.__getitem__)

    def mutated(self, path, old, new):
        files = dict(self.files)
        self.assertIn(old, files[path])
        files[path] = files[path].replace(old, new, 1)
        return files

    def test_regenerated_copies_agree(self):
        self.assertEqual(self.check(self.files), [])

    def test_mismatched_region_copy_fails(self):
        sha = self.manifest["bundles"][0]["sha256"]
        for path in REGIONS:
            errors = self.check(self.mutated(path, sha, "0" * 64))
            self.assertIn(path + ": differs", errors)

    def test_mismatched_version_copy_fails(self):
        for path, patterns in PATTERNS.items():
            if any(value is version for _, _, value in patterns):
                errors = self.check(self.mutated(path, self.manifest["appVersion"], "v1.2.3"))
                self.assertIn(path + ": differs", errors)

    def test_missing_or_duplicated_marker_fails(self):
        path = "apps/web/src/abema-app-worker.ts"
        self.assertTrue(any("expected one" in error for error in self.check(self.mutated(path, END, "removed"))))
        self.assertTrue(any("expected 1 match" in error for error in
                            self.check(self.mutated(path, "version: '", "version: 'v0.0.0', environment: 'production' }; x = { version: '"))))

    def test_regenerate_restores_a_refreshed_pin(self):
        manifest = json.loads(json.dumps(self.manifest))
        manifest["appVersion"], manifest["bundles"][0]["sha256"], manifest["bundles"][0]["size"] = "v27.1.1", "f" * 64, 1234567
        files = dict(self.files)
        self.assertTrue(self.check(files, manifest))
        for path in set(REGIONS) | set(PATTERNS):
            files[path], problems = regenerate(manifest, path, files[path])
            self.assertEqual(problems, [])
        self.assertEqual(self.check(files, manifest), [])
        self.assertIn("1_234_567", files[ANDROID + "/main" + KOTLIN + "AbemaPublicBundleCache.kt"])
        self.assertIn("[1234567, '" + "f" * 64 + "']", files["apps/web/src/abema-app-worker.ts"])

    def test_unlisted_module_or_export_fails(self):
        path = ASSETS + "native-bootstrap.js"
        errors = self.check(self.mutated(path, "load(60506).N", "load(12345).N"))
        self.assertTrue(any("loads module 12345" in error for error in errors))
        errors = self.check(self.mutated(path, "load(60506).N", "load(60506).Q"))
        self.assertTrue(any("uses 60506.Q" in error for error in errors))

    def test_inert_module_must_stay_a_refusal(self):
        path = "apps/web/src/abema-app-worker.ts"
        errors = self.check(self.mutated(path, "Number(name) === 2833", "Number(name) === 60506"))
        self.assertTrue(any("gives module 60506 an inert stand-in" in error for error in errors))

    def test_manifest_module_without_consumer_fails(self):
        manifest = json.loads(json.dumps(self.manifest))
        manifest["bundles"][0]["modules"]["99999"] = ["X"]
        self.assertTrue(any("module 99999 is not loaded" in error for error in self.check(self.files, manifest)))

    def test_unregistered_copy_and_inlined_reader_fail(self):
        sha = self.manifest["bundles"][0]["sha256"]
        files = {"apps/web/src/new.ts": ("const pin = '" + sha + "';").encode(), "docs/history.md": sha.encode()}
        errors = sweep_errors(self.manifest, list(files), files.__getitem__)
        self.assertEqual(len(errors), 1)
        self.assertTrue(errors[0].startswith("apps/web/src/new.ts: contains pinned value"))
        path = "apps/web/scripts/prepare-abema-app-runtime.mjs"
        files = self.mutated(path, "providers/abema/bundles.json", "inline")
        self.assertIn(path + ": expected to read " + MANIFEST, self.check(files))

    def test_invalid_manifest_fails(self):
        manifest = json.loads(json.dumps(self.manifest))
        manifest["bundles"][1]["sha256"] = manifest["bundles"][0]["sha256"]
        manifest["bundles"][2]["url"] = "https://example.com/x.js"
        errors = validate(manifest)
        self.assertTrue(any("duplicate bundle sha256" in error for error in errors))
        self.assertTrue(any("bundles[2].url" in error for error in errors))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="fail when any copy disagrees (default)")
    mode.add_argument("--write", action="store_true", help="rewrite generated copies from the manifest, then check")
    parser.add_argument("--self-test", action="store_true", help="run the checker's own tests first")
    arguments = parser.parse_args(argv)
    if arguments.self_test:
        result = unittest.TextTestRunner(verbosity=1).run(unittest.defaultTestLoader.loadTestsFromTestCase(SelfTest))
        if not result.wasSuccessful():
            return 1
    errors = run(ROOT, write=arguments.write)
    for error in errors:
        print(error, file=sys.stderr)
    if errors:
        print(f"{len(errors)} ABEMA bundle pin problem(s); edit {MANIFEST} and run scripts/abema-bundle-manifest.py --write",
              file=sys.stderr)
        return 1
    print(f"ABEMA bundle copies agree with {MANIFEST}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
