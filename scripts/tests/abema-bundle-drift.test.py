#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""ABEMA bundle drift check tests with tiny synthetic pages, local sockets and a fake route sidecar;
never contact ABEMA or GitHub."""

import hashlib
import importlib.util
import contextlib
import io
import json
from pathlib import Path
import socket
import sys
import tempfile
import textwrap
import threading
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

    def test_the_async_map_is_read_with_and_without_a_leading_empty_string(self):
        site = Site()
        shorter = site.runtime.replace('n.u=e=>""+({', "n.u=e=>({")
        self.assertNotEqual(shorter, site.runtime)
        self.assertEqual(drift.located(site.page, shorter), drift.located(site.page, site.runtime))
        self.assertIn("8204.bundle", drift.located(site.page, shorter)[0])
        others = {
            "another prefix": ('n.u=e=>""+({', 'n.u=e=>"x"+({'),
            "another key": ("})[e]+", "})[t]+"),
            "another separator": ('})[e]+"."+', '})[e]+"-"+'),
            "another ending": ('+".bundle.js"', '+".js"'),
            "an unknown digest": (':"' + "0" * 16 + '"', ":t"),
        }
        for case, (old, new) in others.items():
            with self.subTest(case):
                runtime = site.runtime.replace(old, new, 1)
                self.assertNotEqual(runtime, site.runtime)
                with self.assertRaises(drift.Unreadable):
                    drift.located(site.page, runtime)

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


class RouteTests(unittest.TestCase):
    def test_routes_parse_without_echoing_credentials(self):
        via = drift.route("socks5h://user%40x:p%40ss@127.0.0.1:1080")
        self.assertEqual((via.scheme, via.host, via.port, via.username, via.password),
                         ("socks5h", "127.0.0.1", 1080, "user@x", "p@ss"))
        self.assertEqual(via.display, "socks5h://127.0.0.1:1080 (with credentials)")
        self.assertNotIn("p@ss", repr(via))
        self.assertEqual(via.redact("failed for user@x with p%40ss"), "failed for <redacted> with <redacted>")
        self.assertEqual(drift.route("http://[::1]:8080/").display, "http://[::1]:8080")

    def test_unsupported_routes_are_refused_without_echoing_them(self):
        for value in ("socks5://u:secret@h:1080", "https://u:secret@h:443", "http://u:secret@h",
                      "http://u:secret@h:8080/path", "http://u:secret@h:8080?x", "http://u:secret@h:x",
                      "http://u@h:8080", "http://u:%ff@h:8080", "h:8080"):
            with self.subTest(value):
                with self.assertRaises(ValueError) as caught:
                    drift.route(value)
                self.assertNotIn("secret", str(caught.exception))

    def socks(self, server, username=None, password=None):
        client, peer = socket.socketpair()
        client.settimeout(5)
        peer.settimeout(5)
        received = []

        def serve():
            try:
                received.append(server(peer))
            finally:
                peer.shutdown(socket.SHUT_RDWR)

        thread = threading.Thread(target=serve)
        thread.start()
        try:
            drift.socks5(client, "abema.tv", 443, username, password)
        finally:
            client.close()
            thread.join(5)
            peer.close()
        return received

    @staticmethod
    def read(peer, size):
        return drift.exactly(peer, size)

    def test_socks5_connects_by_name_with_credentials(self):
        def server(peer):
            seen = [self.read(peer, 3)]
            peer.sendall(b"\x05\x02")
            seen.append(self.read(peer, 2 + 4 + 1 + 6))
            peer.sendall(b"\x01\x00")
            seen.append(self.read(peer, 5 + len("abema.tv") + 2))
            peer.sendall(b"\x05\x00\x00\x03\x04host\x01\xbb")
            return seen

        [seen] = self.socks(server, "user", "secret")
        self.assertEqual(seen, [b"\x05\x01\x02", b"\x01\x04user\x06secret",
                                b"\x05\x01\x00\x03\x08abema.tv\x01\xbb"])

    def test_socks5_failures_are_route_failures(self):
        def refused_method(peer):
            self.read(peer, 3)
            peer.sendall(b"\x05\xff")

        def refused_connect(peer):
            self.read(peer, 3)
            peer.sendall(b"\x05\x00")
            self.read(peer, 15)
            peer.sendall(b"\x05\x04\x00\x01" + bytes(6))

        def closed(peer):
            self.read(peer, 3)

        for server in (refused_method, refused_connect, closed):
            with self.subTest(server.__name__):
                with self.assertRaises(drift.RouteFailed):
                    self.socks(server)

    def test_http_route_sends_credentials_only_in_the_tunnel(self):
        handler = drift.RoutedHTTPS(drift.route("http://user:secret@127.0.0.1:8080"))
        made = []
        handler.do_open = lambda connection, request: made.append(connection("abema.tv"))
        handler.https_open(drift.urllib.request.Request(drift.PAGE))
        [connection] = made
        self.assertEqual((connection.host, connection.port), ("127.0.0.1", 8080))
        self.assertEqual((connection._tunnel_host, connection._tunnel_port), ("abema.tv", 443))
        self.assertEqual(connection._tunnel_headers["Proxy-Authorization"], "Basic dXNlcjpzZWNyZXQ=")

    def test_routed_opener_ignores_proxy_environment_and_refuses_plain_http(self):
        opener = drift.routed_opener(drift.route("socks5h://127.0.0.1:9"))
        # The empty ProxyHandler replaces the default, environment-reading one and registers no proxy.
        director = opener.__self__
        self.assertFalse(any(isinstance(handler, drift.urllib.request.ProxyHandler) for handler in director.handlers))
        with self.assertRaises(drift.RouteFailed):
            opener(drift.urllib.request.Request("http://abema.tv/"), timeout=1)


class MainTests(unittest.TestCase):
    @staticmethod
    def forbidden(args, stdin=None):
        raise AssertionError("a local run called gh")

    def main(self, argv, fetcher, environ=None, gh=None):
        output, errors = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
            code = drift.main(argv, fetcher=fetcher, gh=gh or self.forbidden, environ=environ or {})
        return code, output.getvalue(), errors.getvalue()

    def test_repo_reports_through_issues_and_exits_zero(self):
        github = FakeGitHub()
        environ = {"GITHUB_RUN_ID": "7", "GITHUB_SERVER_URL": "https://github.com"}
        code, output, _ = self.main(["--repo", REPO], Site().fetch, environ, github)
        self.assertEqual(code, 0)
        self.assertIn("opened abema-bundle-drift issue", output)
        [issue] = github.issues.values()
        self.assertIn(f"by [this workflow run](https://github.com/{REPO}/actions/runs/7).", issue["body"])

    def test_exit_codes_follow_the_result(self):
        manifest = json.loads((drift.ROOT / drift.MANIFEST).read_text(encoding="utf-8"))
        # The real manifest does not pin this synthetic build, so this is drift.
        code, output, _ = self.main([], Site().fetch)
        self.assertEqual((code, output.splitlines()[0]), (1, "status: drift"))
        self.assertIn("through the system network.", output)

        broken = Site()
        broken.urls[drift.PAGE] = "<html><title>エラー | ABEMA</title></html>".encode()
        code, output, _ = self.main([], broken.fetch)
        self.assertEqual((code, output.splitlines()[0]), (3, "status: unreadable"))
        self.assertIn("page title `エラー | ABEMA`", output)
        self.assertIn("--proxy", output)

        original = drift.check
        drift.check = lambda manifest, fetch: {"status": "match", "appVersion": {"pinned": "v1", "current": "v1"},
                                               "roles": []}
        try:
            self.assertEqual(self.main([], Site().fetch)[0], 0)
        finally:
            drift.check = original
        self.assertTrue(manifest["bundles"])

    def test_fetch_failure_names_the_route_without_credentials(self):
        def failing(url, limit):
            raise drift.FetchFailed(f"{url}: refused for user with secret")

        environ = {drift.PROXY_VARIABLE: "socks5h://user:secret@127.0.0.1:1080"}
        code, output, errors = self.main([], failing, environ)
        self.assertEqual((code, output), (drift.FETCH_FAILED, ""))
        self.assertIn("through socks5h://127.0.0.1:1080 (with credentials)", errors)
        self.assertNotIn("secret", errors)
        self.assertNotIn("user", errors)

    def test_bad_route_is_a_usage_error_without_echoing_it(self):
        with self.assertRaises(SystemExit) as caught:
            self.main(["--proxy", "socks5://user:secret@127.0.0.1:1080"], Site().fetch)
        self.assertEqual(caught.exception.code, 2)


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


FAKE_SIDECAR = textwrap.dedent("""
    import json, os, sys
    config = json.loads(sys.stdin.readline())
    mode = os.path.basename(sys.argv[1])
    with open(sys.argv[1], "w") as log:
        json.dump({"config": config, "environment": sorted(os.environ)}, log)
    print(json.dumps({"phase": "starting"}), flush=True)
    if mode == "fails":
        print(json.dumps({"phase": "closed", "reason": "STARTUP_FAILED", "cleanup": "CONFIRMED"}), flush=True)
        sys.exit(1)
    print(json.dumps({"phase": "ready", "port": 4321}), flush=True)
    line = sys.stdin.readline()
    print(json.dumps({"phase": "closed", "reason": "STOP" if line == "stop\\n" else "EOF", "cleanup": "CONFIRMED"}),
          flush=True)
""")


# Stands in for node running route-transport.cjs: it reads the configuration
# on stdin and prints the model's values, or fails without output.
FAKE_NODE = textwrap.dedent("""\
    #!/bin/sh
    case "$(cat)" in
      *private-key-material*) printf '%s' '{"privateKey":"transport-key-material","endpointPort":51820}' ;;
      *) exit 1 ;;
    esac
""")


class SidecarTests(unittest.TestCase):
    PROFILE = "[Interface]\nPrivateKey = private-key-material\n"
    TRANSPORT = {"privateKey": "transport-key-material", "endpointPort": 51820}

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        (self.directory / "sidecar.py").write_text(FAKE_SIDECAR)
        self.node = self.directory / "node"
        self.node.write_text(FAKE_NODE)
        self.node.chmod(0o700)

    def command(self, mode):
        return [sys.executable, "-I", str(self.directory / "sidecar.py"), str(self.directory / mode)]

    def test_sidecar_gets_the_transport_and_fresh_credentials_only_on_stdin(self):
        errors = io.StringIO()
        with contextlib.redirect_stderr(errors), drift.sidecar(self.command("ready"), self.TRANSPORT) as via:
            self.assertEqual((via.scheme, via.host, via.port), ("http", "127.0.0.1", 4321))
        logged = json.loads((self.directory / "ready").read_text())
        config = logged["config"]
        self.assertEqual({key: config[key] for key in ("kind", "transport", "allowedHosts")},
                         {"kind": "wireguard", "transport": self.TRANSPORT, "allowedHosts": "abema.tv"})
        self.assertEqual((config["username"], config["password"]), (via.username, via.password))
        for key in ("username", "password", "realm"):
            self.assertRegex(config[key], r"^[A-Za-z0-9_-]{16,128}$")
        self.assertNotIn("transport-key-material", " ".join(self.command("ready")))
        self.assertFalse(set(logged["environment"]) - {"SYSTEMROOT", "WINDIR", "LC_CTYPE"})
        self.assertEqual(errors.getvalue(), "")

    def test_sidecar_that_closes_is_a_route_failure(self):
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaisesRegex(drift.RouteFailed, r"closed before it was ready \(STARTUP_FAILED\)"):
                with drift.sidecar(self.command("fails"), self.TRANSPORT):
                    self.fail("yielded a failed route")

    def test_main_through_the_sidecar_never_prints_the_profile(self):
        conf = self.directory / "route.conf"
        conf.write_text(self.PROFILE)
        seen = []

        def failing(url, limit):
            seen.append(url)
            raise drift.FetchFailed(url + ": Tunnel connection failed: 502 Bad Gateway")

        output, errors = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
            code = drift.main(["--wireguard-file", str(conf)], fetcher=failing, environ={},
                              sidecar_command=self.command("ready"), node=str(self.node))
        self.assertEqual(code, drift.FETCH_FAILED)
        self.assertEqual(seen, [drift.PAGE])
        self.assertIn("through the WireGuard route; nothing concluded", errors.getvalue())
        self.assertNotIn("private-key-material", output.getvalue() + errors.getvalue())
        self.assertNotIn("transport-key-material", output.getvalue() + errors.getvalue())
        logged = json.loads((self.directory / "ready").read_text())
        self.assertEqual(logged["config"]["transport"], self.TRANSPORT)

    def test_wireguard_file_errors_never_echo_it(self):
        conf = self.directory / "route.conf"
        conf.write_bytes(b"\xffprivate-key-material")
        with self.assertRaises(ValueError) as caught:
            drift.wireguard_transport(conf, str(self.node))
        self.assertNotIn("private", str(caught.exception))
        conf.write_text("x" * (drift.WIREGUARD_BYTES + 1))
        with self.assertRaises(ValueError):
            drift.wireguard_transport(conf, str(self.node))
        # A configuration the model refuses fails without echoing it.
        conf.write_text("[Interface]\nPrivateKey = refused-key-material\n")
        with self.assertRaises(ValueError) as caught:
            drift.wireguard_transport(conf, str(self.node))
        self.assertNotIn("refused-key-material", str(caught.exception))
        conf.write_text(self.PROFILE)
        self.assertEqual(drift.wireguard_transport(conf, str(self.node)), self.TRANSPORT)


if __name__ == "__main__":
    unittest.main()
