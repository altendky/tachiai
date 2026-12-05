#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Actions cache pruning rule tests with synthetic cache lists; never contact GitHub."""

from datetime import datetime, timedelta, timezone
import importlib.util
from itertools import count
from pathlib import Path
import sys
import unittest


sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location(
    "prune_actions_caches", Path(__file__).resolve().parents[1] / "prune-actions-caches.py")
prune = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prune)

RUN = datetime(2026, 12, 4, 11, 0, tzinfo=timezone.utc)
MAIN = "refs/heads/main"
OLD_CONFIG = "a" * 64
NEW_CONFIG = "b" * 64
ids = count(1)


def cache(key, *, ref=MAIN, created=-48, accessed=None, version="v1"):
    """An entry created and last used the given number of hours from RUN."""
    created_at = RUN + timedelta(hours=created)
    accessed_at = created_at if accessed is None else RUN + timedelta(hours=accessed)
    return prune.Cache(id=next(ids), key=key, ref=ref, version=version, size=1_000_000,
                       created=created_at, accessed=accessed_at)


def mise(install, config):
    return f"mise-v1-linux-x64-ubuntu26-{install}-p693-{config}"


def deleted(caches, pulls=None, branches=None):
    deletions = prune.plan(
        caches, default_branch="main", since=RUN,
        pull_state=lambda number: (pulls or {}).get(number),
        branch_exists=lambda branch: (branches or {}).get(branch))
    return {deletion.cache.id for deletion in deletions}


class MainRuleTests(unittest.TestCase):
    def test_deletes_entry_superseded_by_one_the_run_used(self):
        old = cache(mise("1" * 64, OLD_CONFIG), accessed=-2)
        new = cache(mise("1" * 64, NEW_CONFIG), created=0.1)
        self.assertEqual(deleted([old, new]), {old.id})

    def test_keeps_entry_the_run_used(self):
        old = cache(mise("1" * 64, OLD_CONFIG), accessed=0.2)
        new = cache(mise("1" * 64, NEW_CONFIG), created=0.1)
        self.assertEqual(deleted([old, new]), set())

    def test_keeps_sole_entry_of_a_variant_the_run_skipped(self):
        # A job that runs only on some pushes, or another workflow, uses its
        # own install_args hash; its entry has no newer replacement.
        skipped = cache(mise("2" * 64, NEW_CONFIG), accessed=-1)
        used = cache(mise("1" * 64, NEW_CONFIG), created=0.1)
        self.assertEqual(deleted([skipped, used]), set())

    def test_keeps_old_entry_when_the_replacement_went_unused(self):
        old = cache(mise("2" * 64, OLD_CONFIG), accessed=-30)
        new = cache(mise("2" * 64, NEW_CONFIG), created=-20, accessed=-1)
        self.assertEqual(deleted([old, new]), set())

    def test_keeps_newer_unused_entry_over_older_used_one(self):
        older = cache("routebridge-go-Linux-" + "1" * 64, created=-20, accessed=0.1)
        newer = cache("routebridge-go-Linux-" + "2" * 64, created=-1)
        self.assertEqual(deleted([older, newer]), set())

    def test_family_includes_version(self):
        old = cache("desktop-native-linux-" + "1" * 64, version="paths-a")
        new = cache("desktop-native-linux-" + "2" * 64, created=0.1, version="paths-b")
        self.assertEqual(deleted([old, new]), set())

    def test_family_keeps_earlier_hash_segments(self):
        old = cache("v0-rust-web-Linux-x64-58ad0af6-9bc1592e")
        other_toolchain = cache("v0-rust-web-Linux-x64-11111111-22222222", created=0.1)
        same_toolchain = cache("v0-rust-core-Linux-x64-58ad0af6-33333333", created=0.1)
        self.assertEqual(deleted([old, other_toolchain, same_toolchain]), set())
        newer = cache("v0-rust-web-Linux-x64-58ad0af6-44444444", created=0.1)
        self.assertEqual(deleted([old, newer]), {old.id})

    def test_key_without_hash_suffix_is_its_own_family(self):
        old = cache("tools-v1")
        new = cache("tools-v2", created=0.1)
        self.assertEqual(deleted([old, new]), set())

    def test_ignores_replacements_on_other_refs(self):
        old = cache(mise("1" * 64, OLD_CONFIG), accessed=-2)
        new = cache(mise("1" * 64, NEW_CONFIG), ref="refs/pull/7/merge", created=0.1)
        self.assertEqual(deleted([old, new], pulls={7: "open"}), set())


class OtherRefTests(unittest.TestCase):
    def test_deletes_closed_pull_request_entries(self):
        merge = cache("pre-commit-Linux-" + "1" * 64, ref="refs/pull/5/merge", created=0.5)
        head = cache("pre-commit-Linux-" + "1" * 64, ref="refs/pull/5/head", created=0.5)
        open_pr = cache("pre-commit-Linux-" + "1" * 64, ref="refs/pull/6/merge", created=0.5)
        unknown = cache("pre-commit-Linux-" + "1" * 64, ref="refs/pull/8/merge", created=0.5)
        self.assertEqual(deleted([merge, head, open_pr, unknown], pulls={5: "closed", 6: "open"}),
                         {merge.id, head.id})

    def test_deletes_entries_of_deleted_branches(self):
        gone = cache("x-" + "1" * 64, ref="refs/heads/mergify/merge-queue/abc")
        live = cache("x-" + "1" * 64, ref="refs/heads/feature")
        unknown = cache("x-" + "1" * 64, ref="refs/heads/other")
        self.assertEqual(
            deleted([gone, live, unknown],
                    branches={"mergify/merge-queue/abc": False, "feature": True}),
            {gone.id})

    def test_keeps_tags(self):
        self.assertEqual(deleted([cache("x-" + "1" * 64, ref="refs/tags/v1")]), set())

    def test_looks_up_each_pull_request_once(self):
        calls = []

        def pull_state(number):
            calls.append(number)
            return "closed"

        caches = [cache("k-" + str(n) * 8, ref="refs/pull/9/merge") for n in range(3)]
        prune.plan(caches, default_branch="main", since=RUN, pull_state=pull_state,
                   branch_exists=lambda branch: None)
        self.assertEqual(calls, [9])


if __name__ == "__main__":
    unittest.main()
