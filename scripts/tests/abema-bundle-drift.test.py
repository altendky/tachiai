#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""ABEMA bundle drift check tests with tiny synthetic pages; never contact ABEMA or GitHub."""

import hashlib
import importlib.util
import io
import json
from pathlib import Path
import sys
import unittest


sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location(
    "abema_bundle_drift", Path(__file__).resolve().parents[1] / "abema-bundle-drift.py")
drift = importlib.util.module_from_spec(spec)
spec.loader.exec_module(drift)

REPO = "example/repo"


def chunk(ids, body="", strict=False):
    registration = ",".join(map(str, ids))
    return (('"use strict";' if strict else "") +
            f"(globalThis.__LOADABLE_LOADED_CHUNKS__||=[]).push([[{registration}],{{1(e){{{body}}}}}]);").encode()


class Site:
    """A synthetic build: entry scripts in the page, async chunks in the runtime."""

    def __init__(self, version="v1.2.3", application=900, digests=None):
        digests = {"app": "a" * 16, "framework": "b" * 16, "9328": "c" * 16, str(application): "d" * 16,
                   "8204.bundle": "e" * 16, "youboralib": "f" * 16, **(digests or {})}
        self.version, self.application = version, application
        self.contents = {
            f"{digests['framework']}.framework.js": chunk([26], "framework", strict=True),
            f"{digests['9328']}.9328.js": chunk([9328], "utilities"),
            f"{digests[str(application)]}.{application}.js":
                chunk([application], f'x={{RELEASE_CHANNEL:"production",APP_VERSION:"{version}",BUNDLE_NAME:"compat"}}'),
            f"{digests['youboralib']}.youboralib.js": chunk([5504], "youbora"),
            f"{digests['8204.bundle']}.8204.bundle.js": chunk([8204], "legacy", strict=True),
        }
        entry = ["26", "5504", "9328", str(application)]
        self.runtime = (
            '(()=>{"use strict";n.u=e=>""+({8204:"' + digests["8204.bundle"] + '",2586:"' + "0" * 16 + '"})[e]+"."+'
            '(({2586:"recorder"})[e]||e)+".bundle.js",n.p="/assets/compat/",'
            'n.O(void 0,[' + ",".join(f'"{value}"' for value in entry) + '],()=>n(9540));})();')
        scripts = [name for name in self.contents if not name.endswith(".bundle.js")] + [f"{digests['app']}.app.js"]
        self.page = "<html><head>" + "".join(
            f'<script data-rh="true" data-chunk="app" src="/assets/compat/{name}" defer=""></script>' for name in scripts
        ) + "<script>window.__X__ = 1;</script></head></html>"
        self.urls = {drift.PAGE: self.page.encode(), drift.PREFIX + f"{digests['app']}.app.js": self.runtime.encode(),
                     **{drift.PREFIX + name: data for name, data in self.contents.items()}}
        self.fetched = []

    def fetch(self, url, limit):
        self.fetched.append(url)
        if url not in self.urls:
            raise drift.FetchFailed(url + ": HTTP 404")
        return self.urls[url]

    def manifest(self):
        """A manifest pinning exactly this build."""
        roles = {"application": str(self.application), "support": "framework", "legacy": "8204.bundle",
                 "utilities": "9328", "csai-support": "youboralib"}
        bundles = []
        for role, label in roles.items():
            name = next(name for name in self.contents if drift.label(name) == label)
            data = self.contents[name]
            bundles.append({"role": role, "url": drift.PREFIX + name, "chunk": drift.identity(name, data)["chunks"][0],
                            "size": len(data), "sha256": hashlib.sha256(data).hexdigest()})
        return {"appVersion": self.version, "bundles": bundles}


class FakeGitHub:
    """Records gh calls against in-memory open issues."""

    def __init__(self):
        self.issues, self.calls, self.next = {}, [], 100

    def __call__(self, args, stdin=None):
        self.calls.append(args[:2])
        if args[:2] == ["issue", "list"]:
            return json.dumps([{"number": number, "title": issue["title"], "body": issue["body"]}
                               for number, issue in self.issues.items()])
        if args[:2] == ["issue", "create"]:
            number, self.next = self.next, self.next + 1
            labels = [args[index + 1] for index, value in enumerate(args) if value == "--label"]
            self.issues[number] = {"title": args[args.index("--title") + 1], "body": stdin, "labels": labels,
                                   "comments": []}
            return f"https://github.com/{REPO}/issues/{number}\n"
        number = int(args[2])
        if args[:2] == ["issue", "edit"]:
            self.issues[number]["body"] = stdin
        elif args[:2] == ["issue", "comment"]:
            self.issues[number]["comments"].append(stdin)
        else:
            raise AssertionError(args)
        return ""

    def writes(self):
        return [call for call in self.calls if call != ["issue", "list"]]


class ComparisonTests(unittest.TestCase):
    def test_no_drift_when_the_build_matches(self):
        site = Site()
        result = drift.check(site.manifest(), site.fetch)
        self.assertEqual(result["status"], "match", result)
        self.assertFalse(any(role["changed"] for role in result["roles"]))
        self.assertEqual(result["appVersion"], {"pinned": "v1.2.3", "current": "v1.2.3"})
        # Only the page, runtime and the five chunks are read.
        self.assertEqual(len(site.fetched), 7)

    def test_drift_reports_old_and_new_identities(self):
        manifest = Site().manifest()
        site = Site(version="v1.3.0", application=901, digests={"framework": "1" * 16, "8204.bundle": "2" * 16})
        result = drift.check(manifest, site.fetch)
        self.assertEqual(result["status"], "drift")
        roles = {role["role"]: role for role in result["roles"]}
        self.assertEqual(roles["application"]["current"]["file"], "d" * 16 + ".901.js")
        self.assertEqual(roles["application"]["current"]["chunks"], [901])
        self.assertEqual(roles["support"]["current"]["file"], "1" * 16 + ".framework.js")
        self.assertEqual(roles["legacy"]["current"]["file"], "2" * 16 + ".8204.bundle.js")
        self.assertFalse(roles["utilities"]["changed"])
        text = drift.render(result, "2026-01-01 00:00 UTC")
        self.assertIn("`v1.2.3` → `v1.3.0`", text)
        self.assertIn("900 → 901", text)
        self.assertIn(drift.PREFIX + "1" * 16 + ".framework.js", text)

    def test_same_name_with_different_bytes_is_drift(self):
        site = Site()
        manifest = site.manifest()
        manifest["bundles"][1]["sha256"] = "0" * 64
        self.assertEqual(drift.check(manifest, site.fetch)["status"], "drift")

    def test_missing_role_is_drift(self):
        site = Site()
        manifest = site.manifest()
        site.page = site.page.replace(".youboralib.js", ".npaw.js")
        site.urls[drift.PAGE] = site.page.encode()
        result = drift.check(manifest, site.fetch)
        self.assertEqual(result["status"], "drift")
        self.assertIsNone(result["roles"][-1]["current"])
        self.assertIn("not referenced by the page or runtime", drift.render(result, "now"))

    def test_unrecognised_shapes_are_unreadable(self):
        manifest = Site().manifest()
        cases = {
            "no runtime": lambda site: setattr(site, "page", site.page.replace(".app.js", ".main.js")),
            "no async map": lambda site: setattr(site, "runtime", site.runtime.replace("n.u=", "n.v=")),
            "no entry list": lambda site: setattr(site, "runtime", site.runtime.replace("n.O(void 0,", "n.O(null,")),
            "other public path": lambda site: setattr(site, "runtime", site.runtime.replace("/assets/compat/", "/a/")),
            "no build config": lambda site: site.contents.update(
                {name: chunk([900]) for name in site.contents if name.endswith(".900.js")}),
            "two build configs": lambda site: site.contents.update(
                {name: chunk([9328], 'APP_VERSION:"v9.9.9"') for name in site.contents if name.endswith(".9328.js")}),
            "unregistered chunk": lambda site: site.contents.update(
                {name: b"console.log(1)" for name in site.contents if "framework" in name}),
        }
        for case, mutate in cases.items():
            with self.subTest(case):
                site = Site()
                mutate(site)
                site.urls.update({drift.PAGE: site.page.encode(),
                                  drift.PREFIX + "a" * 16 + ".app.js": site.runtime.encode(),
                                  **{drift.PREFIX + name: data for name, data in site.contents.items()}})
                result = drift.check(manifest, site.fetch)
                self.assertEqual(result["status"], "unreadable", result)
                self.assertTrue(result["reason"])

    def test_missing_runtime_reason_describes_the_page(self):
        manifest = Site().manifest()
        variant = Site()
        variant.urls[drift.PAGE] = variant.page.replace(".app.js", ".app-mobile.js").replace(
            "<head>", '<head><title>ABEMA `x`</title><script src="https://cdn.example/a/b.js?token=secret"></script>'
                      '<script src="javascript:void 0"></script>').encode()
        reason = drift.check(manifest, variant.fetch)["reason"]
        self.assertIn("page title `ABEMA x`", reason)
        self.assertIn("/assets/compat/ scripts: 900, 9328, app-mobile, framework, youboralib;", reason)
        self.assertIn("other script directories: (unrecognised), https://cdn.example/a/)", reason)
        self.assertNotIn("token", reason)
        self.assertNotIn("b.js", reason)

        error = Site()
        error.urls[drift.PAGE] = b"<html>maintenance</html>"
        self.assertEqual(drift.check(manifest, error.fetch)["reason"],
                         "the page has no /assets/compat/<hash>.app.js runtime script "
                         "(no page title; /assets/compat/ scripts: none; other script directories: none)")

    def test_fetch_failure_is_not_a_result(self):
        site = Site()
        del site.urls[drift.PREFIX + "c" * 16 + ".9328.js"]
        with self.assertRaises(drift.FetchFailed):
            drift.check(site.manifest(), site.fetch)

    def test_live_manifest_pins_have_labels(self):
        manifest = json.loads((drift.ROOT / drift.MANIFEST).read_text(encoding="utf-8"))
        roles = {bundle["role"] for bundle in manifest["bundles"]}
        self.assertIn("application", roles)
        for bundle in manifest["bundles"]:
            self.assertTrue(bundle["url"].startswith(drift.PREFIX))
            drift.label(bundle["url"][len(drift.PREFIX):])


class FetchTests(unittest.TestCase):
    class Response(io.BytesIO):
        def __init__(self, data, status=200, url=drift.PAGE):
            super().__init__(data)
            self.status, self.url = status, url

        def geturl(self):
            return self.url

    def test_fetch_is_anonymous_and_bounded(self):
        seen = []

        def opener(request, timeout):
            seen.append((request, timeout))
            return self.Response(b"x" * 10)

        self.assertEqual(drift.fetch(drift.PAGE, 10, opener), b"x" * 10)
        request, timeout = seen[0]
        self.assertEqual(request.get_header("User-agent"), drift.USER_AGENT)
        self.assertIsNone(request.get_header("Cookie"))
        self.assertEqual(timeout, drift.TIMEOUT_SECONDS)
        with self.assertRaises(drift.Unreadable):
            drift.fetch(drift.PAGE, 9, opener)

    def test_fetch_refuses_other_origins_and_redirects(self):
        with self.assertRaises(drift.FetchFailed):
            drift.fetch("https://example.com/", 10, lambda request, timeout: self.Response(b""))
        with self.assertRaises(drift.FetchFailed):
            drift.fetch(drift.PAGE, 10, lambda request, timeout: self.Response(b"", url="https://example.com/"))


class IssueTests(unittest.TestCase):
    def setUp(self):
        self.manifest = Site().manifest()
        self.github = FakeGitHub()

    def sync(self, site, checked="2026-01-01 00:00 UTC"):
        return drift.sync(drift.check(self.manifest, site.fetch), self.github, REPO, checked)

    def test_match_without_issue_does_nothing(self):
        self.assertEqual(self.sync(Site()), [])
        self.assertEqual(self.github.writes(), [])

    def test_drift_opens_then_updates_exactly_one_issue(self):
        self.sync(Site(version="v1.3.0", application=901))
        self.assertEqual(list(self.github.issues), [100])
        issue = self.github.issues[100]
        self.assertEqual(issue["title"], drift.TITLES[drift.DRIFT])
        self.assertEqual(issue["labels"], ["agent", "enhancement"])
        self.assertIn("state=drift", issue["body"])

        # The same drift the next day changes nothing.
        before = len(self.github.writes())
        self.sync(Site(version="v1.3.0", application=901))
        self.assertEqual(len(self.github.writes()), before)

        # A further rebuild updates the same issue once, with a note.
        self.sync(Site(version="v1.4.0", application=902))
        self.assertEqual(list(self.github.issues), [100])
        self.assertIn("v1.4.0", issue["body"])
        self.assertEqual(len(issue["comments"]), 1)

        # Pins matching again add one short note and keep the issue open.
        self.sync(Site())
        self.sync(Site())
        self.assertEqual(len(issue["comments"]), 2)
        self.assertIn("match the pins again", issue["comments"][-1])
        self.assertIn("state=match", issue["body"])
        self.assertEqual(list(self.github.issues), [100])

        # Drift returning reuses it.
        self.sync(Site(version="v1.3.0", application=901))
        self.assertEqual(list(self.github.issues), [100])
        self.assertIn("state=drift", issue["body"])

    def test_unreadable_raises_a_distinct_issue(self):
        self.sync(Site(version="v1.3.0", application=901))
        broken = Site()
        broken.urls[drift.PAGE] = b"<html>maintenance</html>"
        self.sync(broken)
        self.assertEqual(sorted(self.github.issues), [100, 101])
        check = self.github.issues[101]
        self.assertEqual(check["title"], drift.TITLES[drift.CHECK])
        self.assertEqual(check["labels"], ["agent", "bug"])
        self.assertIn("could not read the bundle map", check["body"])
        self.assertEqual(self.github.issues[100]["comments"], [])

        self.sync(broken)
        self.assertEqual(sorted(self.github.issues), [100, 101])
        self.assertEqual(check["comments"], [])

        # Readable again: one note on the check issue, then the drift issue is handled normally.
        self.sync(Site())
        self.sync(Site())
        self.assertEqual(len(check["comments"]), 1)
        self.assertIn("read the bundle map again", check["comments"][0])
        self.assertEqual(len(self.github.issues[100]["comments"]), 1)

    def test_unrelated_open_issues_are_ignored(self):
        self.github.issues[7] = {"title": drift.TITLES[drift.DRIFT], "body": "no marker", "labels": [], "comments": []}
        self.sync(Site(version="v1.3.0", application=901))
        self.assertEqual(sorted(self.github.issues), [7, 100])
        self.assertEqual(self.github.issues[7]["body"], "no marker")

    def test_dry_run_never_calls_github(self):
        site = Site()

        def forbidden(args, stdin=None):
            raise AssertionError("dry run called gh")

        output = io.StringIO()
        stdout, sys.stdout = sys.stdout, output
        try:
            # The real manifest does not pin this synthetic build, so this is drift; still no GitHub call.
            self.assertEqual(drift.main(["--dry-run"], fetcher=site.fetch, gh=forbidden, environ={}), 0)
        finally:
            sys.stdout = stdout
        self.assertIn("status: drift", output.getvalue())


if __name__ == "__main__":
    unittest.main()
