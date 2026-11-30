#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Module mapping tests on tiny synthetic chunks; no provider file is read or fetched."""

import contextlib
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest


sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location(
    "abema_bundle_refresh", Path(__file__).resolve().parents[1] / "abema-bundle-refresh.py")
refresh = importlib.util.module_from_spec(spec)
spec.loader.exec_module(refresh)

PREFIX = refresh.PREFIX
OLD_FILES = {"application": "0123456789abcdef.1111.js", "legacy": "1111111111111111.8204.bundle.js",
             "support": "aaaaaaaaaaaaaaaa.framework.js"}
NEW_FILES = {"application": "fedcba9876543210.2222.js", "legacy": "2222222222222222.8204.bundle.js",
             "support": "aaaaaaaaaaaaaaaa.framework.js"}

ORIGINS = '(e,t,n){n.d(t,{kt:()=>r,FH:()=>a});var r={api:"https://api.example",license:"https://license.example"},' \
          'a=function(e){return r[e]+"/v1/"+e.length}}'
FLAGS = '(e,t,n){n.d(t,{sD:()=>i});var r=n(11);function i(){return{stringVariation:(e,t)=>t,' \
        'origin:r.kt.api,names:["alpha","beta","gamma"],limit:3}}}'
# The same factory after the minifier picked other local names.
FLAGS_RENAMED = '(o,u,c){c.d(u,{sD:()=>f});var s=c(11);function f(){return{stringVariation:(o,u)=>u,' \
                'origin:s.kt.api,names:["alpha","beta","gamma"],limit:3}}}'
HASH = '(e){e.exports=function(e){for(var t=0,n=0;n<e.length;n++)t=(t<<5)-t+e.charCodeAt(n)|0;return t/2}}'
HELPER = '(e,t,n){"use strict";Object.defineProperty(t,"__esModule",{value:!0});t.helper=void 0;' \
         't.helper=function(e){return/^a\\/b[/]$/.test(e)?`${e}-${"}"}`:e.split("/").length/2}}'
CONFIG = '(e,t,n){n.d(t,{},{c9:{APP_VERSION:"BUILD",mode:"production"}})}'
LICENSE = ':function(e,t,n){n.d(t,{rC:()=>r});var r=function(e){return{playready:e+"/playready",' \
          'widevine:e+"/widevine"}}}'
FRAMEWORK = '(e,t){t.render=function(){return"framework"}}'


def chunk(identifier, modules, strict=False):
    body = ",".join(key + source for key, source in modules.items())
    return (('"use strict";' if strict else "") +
            f"(globalThis.__LOADABLE_LOADED_CHUNKS__||=[]).push([[{identifier}],{{{body}}}]);").encode()


def old_build():
    return {"application": chunk(1111, {"11": ORIGINS, "22": FLAGS, "33": HASH, "44": HELPER,
                                        "99": CONFIG.replace("BUILD", "v1.0.0")}),
            "legacy": chunk(8204, {"66": LICENSE}, strict=True),
            "support": chunk(26, {"5": FRAMEWORK})}


def new_build(**application):
    modules = {"11": ORIGINS, "22": FLAGS_RENAMED, "33": HASH, "44": HELPER, "99": CONFIG.replace("BUILD", "v1.1.0")}
    modules.update(application)
    return {"application": chunk(2222, {key: value for key, value in modules.items() if value is not None}),
            "legacy": chunk(8204, {"66": LICENSE.replace("e+", "n+").replace("function(e)", "function(n)")}, strict=True),
            "support": chunk(26, {"5": FRAMEWORK})}


def manifest_for(build):
    bundles = []
    for role, name, modules in (("application", "application.js", {"11": ["kt", "FH"], "22": ["sD"], "33": ["default"],
                                                                   "44": []}),
                                ("support", "support.js", {}),
                                ("legacy", "legacy.js", {"66": ["rC"]})):
        data = build[role]
        bundles.append({"role": role, "name": name, "web": "core", "android": role.upper(), "url": PREFIX + OLD_FILES[role],
                        "chunk": {"application": 1111, "support": 26, "legacy": 8204}[role], "size": len(data),
                        "sha256": hashlib.sha256(data).hexdigest(), "modules": modules})
    return {"schema": 1, "appVersion": "v1.0.0", "bundles": bundles, "episodeRefusedModules": [33, 44]}


class Workspace:
    def __init__(self, test, new, old=None):
        self.directory = tempfile.TemporaryDirectory()
        test.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        old = old or old_build()
        for name, files, build in (("old", OLD_FILES, old), ("new", NEW_FILES, new)):
            (self.root / name).mkdir()
            for role, data in build.items():
                (self.root / name / files[role]).write_bytes(data)
        self.manifest = self.root / "bundles.json"
        self.manifest.write_text(json.dumps(manifest_for(old)), encoding="utf-8")

    def run(self, *extra):
        output, errors = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
            code = refresh.main(["--manifest", str(self.manifest), "--old", str(self.root / "old"),
                                 "--new", str(self.root / "new"), *extra])
        return code, output.getvalue() + errors.getvalue()


class TokenizerTests(unittest.TestCase):
    def test_regular_expressions_templates_and_optional_chaining(self):
        source = 'a=b/c/d;e=/[/]x\\//g.test(f);g=`${h+`${"}"}`}`;i=j?.5:k?.l;m=n(o)/2;/*}*/p={}/q/.source'
        tokens = refresh.tokenize(source)
        kinds = [(token.kind, token.value) for token in tokens]
        self.assertEqual([value for kind, value in kinds if kind == "re"], ["/[/]x\\//g", "/q/"])
        self.assertIn(("p", "?."), kinds)
        self.assertIn(("num", ".5"), kinds)
        self.assertEqual([value for kind, value in kinds if kind == "tpl"], ["`${", "`${", "}`", "}`"])
        self.assertEqual(kinds.count(("p", "/")), 3)

    def test_unbalanced_source_is_unreadable(self):
        for source in ("a={", "a=}", "a='x", "a=`x${b"):
            with self.assertRaises(refresh.Unreadable):
                refresh.tokenize(source)


class ParseTests(unittest.TestCase):
    def test_registration_and_exports(self):
        bundle = refresh.parse_bundle("x.js", old_build()["application"])
        self.assertEqual(bundle.chunks, [1111])
        self.assertEqual(sorted(bundle.modules), ["11", "22", "33", "44", "99"])
        self.assertEqual(bundle.app_version, ["v1.0.0"])
        modules = bundle.modules
        self.assertEqual(modules["11"].exports, {"kt", "FH"})
        self.assertEqual(modules["22"].requires, ["11"])
        self.assertEqual(modules["33"].exports, {"default"})
        self.assertTrue(modules["33"].opaque)
        self.assertEqual(modules["44"].exports, {"helper"})
        self.assertEqual(modules["99"].exports, {"c9"})
        legacy = refresh.parse_bundle("y.js", old_build()["legacy"])
        self.assertEqual(legacy.modules["66"].exports, {"rC"})

    def test_renamed_locals_keep_the_exact_fingerprint(self):
        old = refresh.parse_bundle("x.js", old_build()["application"]).modules["22"]
        new = refresh.parse_bundle("y.js", new_build()["application"]).modules["22"]
        self.assertNotEqual([token.value for token in old.tokens], [token.value for token in new.tokens])
        self.assertEqual(old.exact, new.exact)

    def test_unrecognised_shapes_are_refused(self):
        for data in (b"window.x=1;", chunk(1, {"1": FRAMEWORK}) + b"run();",
                     b"(globalThis.__LOADABLE_LOADED_CHUNKS__||=[]).push([[1],{1(e){},1(e){}}]);",
                     b"(globalThis.__LOADABLE_LOADED_CHUNKS__||=[]).push([[1],{a(e){}}]);",
                     b"(globalThis.__LOADABLE_LOADED_CHUNKS__||=[]).push([[1],{1:"):
            with self.assertRaises(refresh.Unreadable, msg=data):
                refresh.parse_bundle("x.js", data)


class MappingTests(unittest.TestCase):
    def test_same_build_shape_is_unchanged(self):
        code, report = Workspace(self, new_build()).run()
        self.assertEqual(code, 0, report)
        self.assertIn("result: 5 unchanged", report)

    def test_moved_module_is_found_by_shape_and_proposed(self):
        workspace = Workspace(self, new_build(**{"22": None, "77": FLAGS_RENAMED}))
        proposal = workspace.root / "proposal.json"
        code, report = workspace.run("--propose", str(proposal))
        self.assertEqual(code, 0, report)
        self.assertIn("MOVED 22 -> 77", report)
        proposed = json.loads(proposal.read_text(encoding="utf-8"))
        application = proposed["bundles"][0]
        self.assertEqual(proposed["appVersion"], "v1.1.0")
        self.assertEqual(application["url"], PREFIX + NEW_FILES["application"])
        self.assertEqual(application["chunk"], 2222)
        self.assertEqual(application["sha256"], hashlib.sha256(new_build(**{"22": None, "77": FLAGS_RENAMED})
                                                               ["application"]).hexdigest())
        self.assertEqual(application["modules"], {"11": ["kt", "FH"], "33": ["default"], "44": [], "77": ["sD"]})
        self.assertEqual(proposed["episodeRefusedModules"], [33, 44])
        self.assertIn('"77": ["sD"]', proposal.read_text(encoding="utf-8"))

    def test_moved_episode_refusal_is_remapped(self):
        workspace = Workspace(self, new_build(**{"44": None, "88": HELPER}))
        proposal = workspace.root / "proposal.json"
        code, report = workspace.run("--propose", str(proposal))
        self.assertEqual(code, 0, report)
        self.assertEqual(json.loads(proposal.read_text(encoding="utf-8"))["episodeRefusedModules"], [33, 88])

    def test_removed_export_fails_clearly(self):
        workspace = Workspace(self, new_build(**{"22": FLAGS_RENAMED.replace("sD:", "sE:")}))
        proposal = workspace.root / "proposal.json"
        code, report = workspace.run("--propose", str(proposal))
        self.assertEqual(code, 1)
        self.assertIn("22 [sD]: MISSING EXPORT sD in the closest module 22", report)
        self.assertIn("refusing to propose a manifest", report)
        self.assertFalse(proposal.exists())

    def test_removed_export_of_moved_module_fails_clearly(self):
        code, report = Workspace(self, new_build(**{"22": None, "77": FLAGS.replace("sD:", "sE:")})).run()
        self.assertEqual(code, 1)
        self.assertIn("MISSING EXPORT sD in the closest module 77", report)

    def test_duplicate_candidates_are_ambiguous(self):
        code, report = Workspace(self, new_build(**{"22": None, "77": FLAGS, "78": FLAGS_RENAMED})).run()
        self.assertEqual(code, 1)
        self.assertIn("AMBIGUOUS, refusing to choose between 77 (1.0), 78 (1.0)", report)

    def test_two_modules_matching_one_successor_conflict(self):
        old = old_build()
        old["application"] = chunk(1111, {"11": ORIGINS, "22": FLAGS, "23": FLAGS, "33": HASH, "44": HELPER,
                                          "99": CONFIG.replace("BUILD", "v1.0.0")})
        workspace = Workspace(self, new_build(**{"22": None, "77": FLAGS_RENAMED}), old=old)
        manifest = json.loads(workspace.manifest.read_text(encoding="utf-8"))
        manifest["bundles"][0]["modules"]["23"] = ["sD"]
        workspace.manifest.write_text(json.dumps(manifest), encoding="utf-8")
        code, report = workspace.run()
        self.assertEqual(code, 1)
        self.assertIn("22 [sD]: CONFLICT, 77 also matches 23", report)
        self.assertIn("23 [sD]: CONFLICT, 77 also matches 22", report)

    def test_same_id_loses_to_a_much_closer_module(self):
        rewritten = '(e,t,n){n.d(t,{sD:()=>i});var r=n(11);function i(){return{stringVariation:(e,t)=>t,' \
                    'origin:r.kt.license,names:["delta"],limit:9,retry:!0}}}'
        linked = lambda data: refresh.link({"application": refresh.parse_bundle("x.js", data)})
        score = refresh.similarity(linked(old_build()["application"])["22"],
                                   linked(chunk(1, {"11": ORIGINS, "22": rewritten}))["22"])
        self.assertTrue(refresh.SIMILAR <= score < 1 - refresh.MARGIN, score)
        code, report = Workspace(self, new_build(**{"22": rewritten, "77": FLAGS_RENAMED})).run()
        self.assertEqual(code, 1)
        self.assertIn("22 [sD]: AMBIGUOUS, refusing to choose between 22", report)
        self.assertIn("77 (1.0)", report)

    def test_unrelated_replacement_is_not_found(self):
        code, report = Workspace(self, new_build(**{"22": '(e,t,n){n.d(t,{sD:()=>r});var r=42}'})).run()
        self.assertEqual(code, 1)
        self.assertIn("22 [sD]: NOT FOUND", report)


class InputTests(unittest.TestCase):
    def test_old_directory_must_match_the_manifest(self):
        old = old_build()
        workspace = Workspace(self, new_build(), old=old)
        (workspace.root / "old" / OLD_FILES["legacy"]).write_bytes(old["legacy"] + b"\n")
        code, report = workspace.run()
        self.assertEqual(code, 1)
        self.assertIn("does not match the legacy pin", report)

    def test_unassignable_new_files_are_refused(self):
        workspace = Workspace(self, new_build())
        (workspace.root / "new" / "3333333333333333.3333.js").write_bytes(chunk(3333, {"1": FRAMEWORK}))
        code, report = workspace.run()
        self.assertEqual(code, 1)
        self.assertIn("cannot assign new files to roles without guessing", report)

    def test_proposal_never_overwrites(self):
        workspace = Workspace(self, new_build())
        code, report = workspace.run("--propose", str(workspace.manifest))
        self.assertEqual(code, 1)
        self.assertIn("already exists", report)
        self.assertEqual(json.loads(workspace.manifest.read_text(encoding="utf-8"))["appVersion"], "v1.0.0")


if __name__ == "__main__":
    unittest.main()
