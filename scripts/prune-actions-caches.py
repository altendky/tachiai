#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Delete GitHub Actions cache entries that no run can use any more.

Runs after each successful CI push run on the default branch (see
.github/workflows/cache-cleanup.yml) and locally with `--dry-run`. Talks to
GitHub only through `gh api`. Three kinds of entry are deleted:

- entries on a pull request ref (refs/pull/N/merge or refs/pull/N/head) whose
  pull request is closed or merged, such as a Renovate bump or a Mergify
  merge-queue batch draft;
- entries on any other branch than the default one when that branch no longer
  exists, such as a finished mergify/merge-queue/* branch;
- default-branch entries that the latest successful CI run superseded: the
  entry was not used since that run was created, and a newer entry of the same
  family on the default branch was. A family is the key without its last
  hexadecimal hash segment, plus the cache version (which encodes the cached
  paths), so a configuration change replaces the old entry while a variant
  that only some runs use (another mise install_args hash, a job that runs
  only on some pushes, another workflow) keeps its newest entry.

Anything the rules cannot decide, such as a pull request or branch lookup
that fails, is kept. Cache keys and sizes are printed; keys hold no secrets.
"""

import argparse
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from datetime import datetime
import json
import os
import re
import subprocess
import sys
from urllib.parse import quote


PULL_REF = re.compile(r"^refs/pull/(\d+)/(?:merge|head)$")
BRANCH_PREFIX = "refs/heads/"
HASH_SEGMENT = re.compile(r"-[0-9a-f]{8,}$")


@dataclass(frozen=True)
class Cache:
    id: int
    key: str
    ref: str
    version: str
    size: int
    created: datetime
    accessed: datetime

    @classmethod
    def from_api(cls, entry: dict) -> "Cache":
        return cls(
            id=entry["id"],
            key=entry["key"],
            ref=entry["ref"],
            version=entry.get("version", ""),
            size=entry["size_in_bytes"],
            created=parse_time(entry["created_at"]),
            accessed=parse_time(entry["last_accessed_at"]),
        )


@dataclass(frozen=True)
class Deletion:
    cache: Cache
    reason: str


def parse_time(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def family(cache: Cache) -> tuple[str, str]:
    """The key without its last hash segment, and the cache version."""
    return HASH_SEGMENT.sub("", cache.key), cache.version


def plan(
    caches: Iterable[Cache],
    *,
    default_branch: str,
    since: datetime,
    pull_state: Callable[[int], str | None],
    branch_exists: Callable[[str], bool | None],
) -> list[Deletion]:
    """Choose the entries to delete.

    `since` is when the latest successful CI run on the default branch was
    created. `pull_state` returns "open", "closed" or None when unknown;
    `branch_exists` returns None when unknown. Unknown means keep.
    """
    caches = list(caches)
    default_ref = BRANCH_PREFIX + default_branch
    pulls: dict[int, str | None] = {}
    branches: dict[str, bool | None] = {}
    deletions = []

    for cache in caches:
        if match := PULL_REF.match(cache.ref):
            number = int(match.group(1))
            if number not in pulls:
                pulls[number] = pull_state(number)
            if pulls[number] == "closed":
                deletions.append(Deletion(cache, f"pull request #{number} is closed"))
        elif cache.ref == default_ref:
            if cache.accessed >= since:
                continue
            for newer in caches:
                if (newer.ref == default_ref and newer.id != cache.id
                        and family(newer) == family(cache)
                        and newer.created > cache.created and newer.accessed >= since):
                    deletions.append(Deletion(cache, f"superseded by {newer.key}"))
                    break
        elif cache.ref.startswith(BRANCH_PREFIX):
            branch = cache.ref.removeprefix(BRANCH_PREFIX)
            if branch not in branches:
                branches[branch] = branch_exists(branch)
            if branches[branch] is False:
                deletions.append(Deletion(cache, f"branch {branch} no longer exists"))
    return deletions


class GitHub:
    def __init__(self, repo: str):
        self.repo = repo

    def api(self, path: str, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run(
            ["gh", "api", *args, f"repos/{self.repo}{path}"],
            capture_output=True, text=True, check=False)

    def json(self, path: str, *args: str):
        result = self.api(path, *args)
        if result.returncode != 0:
            raise RuntimeError(f"gh api {path} failed: {result.stderr.strip()}")
        return json.loads(result.stdout)

    def caches(self) -> list[Cache]:
        result = self.api("/actions/caches?per_page=100", "--paginate",
                          "--jq", ".actions_caches[] | @json")
        if result.returncode != 0:
            raise RuntimeError(f"listing caches failed: {result.stderr.strip()}")
        return [Cache.from_api(json.loads(line)) for line in result.stdout.splitlines() if line]

    def default_branch(self) -> str:
        return self.json("")["default_branch"]

    def latest_success(self, workflow: str, branch: str) -> datetime:
        runs = self.json(f"/actions/workflows/{workflow}/runs"
                         f"?branch={branch}&event=push&status=success&per_page=1")["workflow_runs"]
        if not runs:
            raise RuntimeError(f"no successful {workflow} push run on {branch}")
        return parse_time(runs[0]["created_at"])

    def pull_state(self, number: int) -> str | None:
        result = self.api(f"/pulls/{number}", "--jq", ".state")
        if result.returncode != 0:
            print(f"::warning::keeping caches of pull request #{number}: "
                  f"lookup failed: {result.stderr.strip()}")
            return None
        return result.stdout.strip()

    def branch_exists(self, branch: str) -> bool | None:
        result = self.api(f"/git/ref/heads/{quote(branch, safe='/')}")
        if result.returncode == 0:
            return True
        if "HTTP 404" in result.stderr:
            return False
        print(f"::warning::keeping caches of branch {branch}: lookup failed: {result.stderr.strip()}")
        return None

    def delete(self, cache: Cache) -> bool:
        result = self.api(f"/actions/caches/{cache.id}", "--method", "DELETE")
        if result.returncode == 0:
            return True
        if "HTTP 404" in result.stderr:
            print(f"Cache {cache.id} was already gone.")
            return True
        print(f"::warning::deleting cache {cache.id} failed: {result.stderr.strip()}")
        return False


def megabytes(size: int) -> str:
    return f"{size / 1e6:,.1f} MB"


def report(caches: list[Cache], deletions: list[Deletion], dry_run: bool) -> str:
    verb = "Would delete" if dry_run else "Deleting"
    freed = sum(d.cache.size for d in deletions)
    total = sum(c.size for c in caches)
    lines = [f"{verb} {len(deletions)} of {len(caches)} cache entries, "
             f"{megabytes(freed)} of {megabytes(total)}."]
    for deletion in sorted(deletions, key=lambda d: (d.cache.ref, d.cache.key)):
        cache = deletion.cache
        lines.append(f"- {cache.ref} {megabytes(cache.size)} {cache.key} ({deletion.reason})")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY"),
                        help="owner/name; defaults to GITHUB_REPOSITORY")
    parser.add_argument("--since", type=parse_time,
                        help="creation time of the latest successful CI run on the default "
                             "branch; looked up when omitted")
    parser.add_argument("--workflow", default="ci.yml",
                        help="the CI workflow file whose runs refresh the caches")
    parser.add_argument("--dry-run", action="store_true", help="only print what would be deleted")
    args = parser.parse_args(argv)
    if not args.repo:
        parser.error("--repo is required outside GitHub Actions")

    github = GitHub(args.repo)
    default_branch = github.default_branch()
    since = args.since or github.latest_success(args.workflow, default_branch)
    print(f"Superseding run on {default_branch} created at {since.isoformat()}.")
    caches = github.caches()
    deletions = plan(caches, default_branch=default_branch, since=since,
                     pull_state=github.pull_state, branch_exists=github.branch_exists)
    text = report(caches, deletions, args.dry_run)
    print(text)
    if summary := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(summary, "a") as stream:
            stream.write(text + "\n")
    if args.dry_run:
        return 0
    failed = [d for d in deletions if not github.delete(d.cache)]
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
