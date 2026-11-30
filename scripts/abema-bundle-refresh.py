#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Map the ABEMA modules providers/abema/bundles.json lists onto a new verified build.

Given the directory of the currently pinned bundles and a directory of
downloaded new bundles, this reads every chunk registration
`(globalThis.__LOADABLE_LOADED_CHUNKS__ ||= []).push([[chunk], {id: factory, ...}])`
with a small JavaScript tokenizer. Nothing is executed. For each module ID the
manifest lists, it finds the module in the new build by its export names and a
structural fingerprint (identifier-renamed token shape, literals and the shape
of the modules it requires). It reports unchanged IDs, moved IDs, missing
exports, ambiguous matches and modules it cannot find, and refuses rather than
guesses when a match is not unique.

With --propose it also writes a proposed manifest for review. It never edits
the manifest or code: a moved ID still has to be changed in the consumers by a
reviewed edit, which scripts/abema-bundle-manifest.py --check enforces.
"""

import argparse
from collections import Counter
from dataclasses import dataclass, field
import hashlib
import json
from pathlib import Path
import re
import sys
from typing import NamedTuple

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = "providers/abema/bundles.json"
PREFIX = "https://abema.tv/assets/compat/"
MAXIMUM_BYTES = 2 * 1024 * 1024  # AbemaPublicBundleIdentity.maximumBytes
FILE = re.compile(r"([0-9a-f]{16})\.([\w.-]+)\.js")
BUILD = re.compile(rb'APP_VERSION:"(v\d+\.\d+\.\d+)"')

# Similarity is the Jaccard index of normalized token 4-grams, export names and
# required-module fingerprints; identical normalized factories score 1. A module
# keeps its ID when the same ID still has every used export, at least SIMILAR
# similarity and no candidate MARGIN closer. A moved module needs SIMILAR
# similarity and a lead of MARGIN over every other candidate with the used
# exports; anything closer is ambiguous. The minifier alone can restructure a
# small module to about 0.55 (an inlined getter map), so SIMILAR stays low and
# uniqueness rests on MARGIN.
SIMILAR, MARGIN = 0.5, 0.15
SHINGLE = 4

KEYWORDS = frozenset("""
    break case catch class const continue debugger default delete do else export extends false finally for function
    if import in instanceof let new null of return static super switch this throw true try typeof var void while with
    yield async await get set NaN undefined Infinity
""".split())
# Tokens after which a slash starts a regular expression rather than a division.
REGEX_AFTER_WORDS = frozenset("return typeof instanceof in of new delete void throw case do else yield await".split())
PUNCTUATORS = sorted("""
    >>>= ... === !== **= <<= >>= >>> &&= ||= ??= => == != <= >= && || ?? ++ -- += -= *= %= &= |= ^= ** << >>
    { } ( ) [ ] ; , < > + - * % & | ^ ! ~ ? : = . @ #
""".split(), key=len, reverse=True)
SPACE = r"[\s\ufeff]"
NAME_PART = r"(?:[\w$\\]|(?!" + SPACE + r")[^\x00-\x7f])"
TOKEN = re.compile(
    r"(?P<space>" + SPACE + r"+)"
    r"|(?P<comment>//[^\n\r\u2028\u2029]*|/\*[\s\S]*?\*/)"
    r"|(?P<id>(?:[A-Za-z_$\\]|(?!" + SPACE + r")[^\x00-\x7f])" + NAME_PART + r"*)"
    r"|(?P<num>(?:0[xX][\da-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d+)?)n?)"
    r"|(?P<str>\"(?:[^\"\\\n]|\\[\s\S])*\"|'(?:[^'\\\n]|\\[\s\S])*')"
    r"|(?P<p>\?\.(?!\d)|" + "|".join(re.escape(value) for value in PUNCTUATORS) + r")")
TEMPLATE = re.compile(r"(?:[^`\\$]|\\[\s\S]|\$(?!\{))*(?:`|\$\{)")
REGEX = re.compile(r"/(?:[^/\\\[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])+/[\w$]*")


class Unreadable(Exception):
    """A file does not have a recognised chunk-registration shape."""


class Token(NamedTuple):
    kind: str  # id, num, str, tpl, re, p
    value: str
    start: int


def tokenize(text):
    """Return JavaScript tokens. Comments and whitespace are dropped; nothing is evaluated."""
    tokens, i, n = [], 0, len(text)
    braces = []  # per open "{": True when it opened a template substitution
    while i < n:
        c = text[i]
        if c == "/" and not text.startswith(("//", "/*"), i):
            if regex_allowed(tokens):
                match = REGEX.match(text, i)
                if not match:
                    raise Unreadable(f"unterminated regular expression at {i}")
                tokens.append(Token("re", match.group(), i))
            else:
                match = re.compile(r"/=?").match(text, i)
                tokens.append(Token("p", match.group(), i))
            i = match.end()
            continue
        if c == "`" or (c == "}" and braces and braces[-1]):
            if c == "}":
                braces.pop()
            match = TEMPLATE.match(text, i + 1)
            if not match:
                raise Unreadable(f"unterminated template at {i}")
            if match.group().endswith("${"):
                braces.append(True)
            tokens.append(Token("tpl", text[i:match.end()], i))
            i = match.end()
            continue
        match = TOKEN.match(text, i)
        if not match:
            raise Unreadable(f"unexpected text at {i}: {text[i:i + 20]!r}")
        kind = match.lastgroup
        if kind == "p":
            if c == "{":
                braces.append(False)
            elif c == "}":
                if not braces:
                    raise Unreadable(f"unbalanced '}}' at {i}")
                braces.pop()
            tokens.append(Token("p", match.group(), i))
        elif kind == "str":
            tokens.append(Token("str", match.group()[1:-1], i))
        elif kind in {"id", "num"}:
            tokens.append(Token(kind, match.group(), i))
        i = match.end()
    if braces:
        raise Unreadable("unbalanced '{' at end of file")
    return tokens


def regex_allowed(tokens):
    if not tokens:
        return True
    last = tokens[-1]
    if last.kind == "id":
        return last.value in REGEX_AFTER_WORDS
    if last.kind in {"num", "str", "re"}:
        return False
    if last.kind == "tpl":
        return not last.value.endswith("`")
    return last.value not in {")", "]"}


def matching(tokens, index):
    """Index of the bracket closing tokens[index]."""
    pairs = {"(": ")", "[": "]", "{": "}"}
    stack = []
    for position in range(index, len(tokens)):
        token = tokens[position]
        if token.kind == "tpl":
            # A template opening a substitution behaves like "{", one closing it like "}".
            if token.value.endswith("${"):
                stack.append("}")
            if token.value.startswith("}"):
                if not stack or stack.pop() != "}":
                    raise Unreadable(f"unbalanced template at {token.start}")
            if not stack:
                return position
            continue
        if token.kind != "p":
            continue
        if token.value in pairs:
            stack.append(pairs[token.value])
        elif token.value in pairs.values():
            if not stack or stack.pop() != token.value:
                raise Unreadable(f"unbalanced {token.value!r} at {token.start}")
            if not stack:
                return position
    raise Unreadable(f"unclosed {tokens[index].value!r} at {tokens[index].start}")


@dataclass
class Module:
    id: str
    params: list
    tokens: list  # factory body
    exports: set = field(default_factory=set)
    opaque: bool = False  # module.exports is assigned something other than an object literal
    properties: set = field(default_factory=set)
    requires: list = field(default_factory=list)
    exact: str = ""
    shingles: frozenset = frozenset()


@dataclass
class Bundle:
    file: str
    chunks: list
    size: int
    sha256: str
    modules: dict
    app_version: list


def expect(tokens, index, *values):
    for offset, value in enumerate(values):
        token = tokens[index + offset] if index + offset < len(tokens) else None
        if token is None or token.value != value or token.kind not in {"p", "id"}:
            raise Unreadable(f"expected {value!r} at token {index + offset}")
    return index + len(values)


def parse_bundle(name, data):
    """Parse one chunk file into its registered module factories without running them."""
    try:
        return parse_tokens(name, data, tokenize(data.decode("utf-8")))
    except UnicodeDecodeError as error:
        raise Unreadable(f"{name} is not UTF-8") from error
    except IndexError as error:
        raise Unreadable(f"{name} ends inside the chunk registration") from error
    except Unreadable as error:
        raise Unreadable(f"{name}: {error}") from error


def parse_tokens(name, data, tokens):
    i = 0
    if tokens and tokens[0].kind == "str" and tokens[0].value == "use strict":
        i = expect(tokens, 1, ";")
    i = expect(tokens, i, "(", "globalThis", ".", "__LOADABLE_LOADED_CHUNKS__", "||=", "[", "]", ")", ".", "push",
               "(", "[", "[")
    chunks = []
    while True:
        token = tokens[i]
        if token.kind == "num":
            chunks.append(int(token.value))
        elif token.kind == "str" and token.value.isdigit():
            chunks.append(int(token.value))
        else:
            raise Unreadable(f"{name}: unexpected chunk id")
        i += 1
        if tokens[i].value == "]":
            break
        i = expect(tokens, i, ",")
    i = expect(tokens, i + 1, ",")
    if tokens[i].value != "{":
        raise Unreadable(f"{name}: expected the module object")
    end = matching(tokens, i)
    modules, i = {}, i + 1
    while i < end:
        key = tokens[i]
        if key.kind not in {"num", "str"} or not key.value.isdigit():
            raise Unreadable(f"{name}: unexpected module key at {key.start}")
        i += 1
        if tokens[i].value == ":":
            i += 1
            if tokens[i].value == "function":
                i += 1
            if tokens[i].value != "(":
                raise Unreadable(f"{name}: module {key.value} is not a function factory")
        params_end = matching(tokens, i)
        params = [token.value for token in tokens[i + 1:params_end] if token.kind == "id"]
        i = params_end + 1
        if tokens[i].value == "=>":
            i += 1
        if tokens[i].value != "{":
            raise Unreadable(f"{name}: module {key.value} has no factory body")
        body_end = matching(tokens, i)
        if key.value in modules:
            raise Unreadable(f"{name}: module {key.value} is registered twice")
        modules[key.value] = Module(key.value, params, tokens[i + 1:body_end])
        i = body_end + 1
        if i < end:
            i = expect(tokens, i, ",")
    tail = [token.value for token in tokens[end + 1:]]
    if tail not in (["]", ")"], ["]", ")", ";"]):
        raise Unreadable(f"{name}: unexpected text after the module object")
    for module in modules.values():
        analyse(module)
    versions = sorted({value.decode() for value in BUILD.findall(data)})
    return Bundle(name, chunks, len(data), hashlib.sha256(data).hexdigest(), modules, versions)


def object_keys(tokens, index):
    """Top-level keys of the object literal opening at tokens[index]."""
    keys, end, depth, previous = [], matching(tokens, index), 0, "{"
    for position in range(index + 1, end):
        token = tokens[position]
        if token.kind == "p" and token.value in "([{":
            depth += 1
        elif token.kind == "p" and token.value in ")]}":
            depth -= 1
        elif depth == 0 and previous in {"{", ","} and token.kind in {"id", "str", "num"}:
            following = tokens[position + 1].value
            if following in {":", ",", "}", "("}:
                keys.append(token.value)
        if depth == 0 and token.kind == "p":
            previous = token.value
        elif depth == 0:
            previous = None
    return keys, end


def analyse(module):
    """Record exported names, required module IDs and the exact fingerprint from the factory's token shape.

    Getter maps passed to require.d(exports, ...) are authoritative. Without them, names assigned to exports
    (exports.X =, Object.defineProperty(exports, "X", ...), module.exports = {X}) are used.
    """
    tokens, params = module.tokens, module.params
    own, exported, required = (params + [None, None, None])[:3]
    count, esm, declared, assigned = len(tokens), False, set(), set()
    value = lambda index: tokens[index].value if 0 <= index < count else None
    kind = lambda index: tokens[index].kind if 0 <= index < count else None
    for index, token in enumerate(tokens):
        if token.kind != "id":
            continue
        if value(index - 1) in {".", "?."}:
            module.properties.add(token.value)
            continue
        if value(index + 1) == ":" and value(index - 1) in {"{", ","}:
            module.properties.add(token.value)
        if token.value == required and value(index + 1) == "(" and kind(index + 2) == "num" and value(index + 3) == ")":
            module.requires.append(tokens[index + 2].value)
        elif token.value == required and value(index + 1) == "." and value(index + 2) in {"d", "r"} and value(index + 3) == "(":
            esm = True
            if value(index + 2) == "d" and value(index + 4) == exported and value(index + 5) == ",":
                position = index + 6
                while value(position) == "{":
                    keys, position = object_keys(tokens, position)
                    declared.update(keys)
                    if value(position + 1) != ",":
                        break
                    position += 2
        elif token.value == exported and value(index + 1) == "." and value(index + 3) == "=" and kind(index + 2) == "id":
            assigned.add(tokens[index + 2].value)
        elif (token.value == "Object" and value(index + 1) == "." and value(index + 2) == "defineProperty"
              and value(index + 3) == "(" and value(index + 4) == exported and value(index + 5) == ","
              and kind(index + 6) == "str"):
            assigned.add(tokens[index + 6].value)
        elif token.value == own and value(index + 1) == "." and value(index + 2) == "exports" and value(index + 3) == "=":
            if value(index + 4) == "{":
                assigned.update(object_keys(tokens, index + 4)[0])
            else:
                module.opaque = True
    module.exports = set(declared or assigned)
    if not esm and "__esModule" not in module.exports:
        # A CommonJS module: interop hands its module.exports over as the default export. Names it
        # sets through computed or reassigned module.exports cannot be listed without running it.
        module.exports.add("default")
        module.opaque = module.opaque or not module.exports - {"default"}
    module.exports.discard("__esModule")
    module.exact = hashlib.sha256("\0".join(normalized(module, exact=True)).encode()).hexdigest()


def normalized(module, exact):
    """Token values with minified local names replaced and required module IDs blanked.

    Property names, including object keys such as export getter names, are kept.
    exact renames each other short identifier by order of first use, so any
    renaming by the minifier gives the same sequence. Otherwise every short
    identifier becomes "_", which keeps shingles comparable when the order
    changes too.
    """
    tokens, required = module.tokens, (module.params + [None] * 3)[2]
    names, out, last = {}, [], len(tokens) - 1
    for index, token in enumerate(tokens):
        previous = tokens[index - 1].value if index else None
        key = previous in {"{", ","} and index < last and tokens[index + 1].value == ":"
        if token.kind == "num" and previous == "(" and index >= 2 and tokens[index - 2].value == required:
            out.append("#module")
        elif (token.kind == "id" and previous not in {".", "?."} and not key and len(token.value) <= 3
              and token.value not in KEYWORDS):
            out.append(names.setdefault(token.value, f"${len(names)}") if exact else "_")
        else:
            out.append(token.kind[0] + token.value)
    return out


def shingles(module, modules):
    sequence = normalized(module, exact=False)
    grams = {"\0".join(sequence[index:index + SHINGLE]) for index in range(max(1, len(sequence) - SHINGLE + 1))}
    grams |= {"export\0" + name for name in module.exports}
    # Nearby structure: what the modules it requires look like, independent of their IDs.
    grams |= {"requires\0" + (modules[dependency].exact if dependency in modules else "?") for dependency in module.requires}
    return frozenset(grams)


def link(bundles):
    """Fingerprint every module of one build once all its chunks are known; return them by ID."""
    modules = {}
    for bundle in bundles.values():
        for identifier, module in bundle.modules.items():
            if modules.setdefault(identifier, module) is not module:
                raise Unreadable(f"module {identifier} is registered by more than one chunk")
    for module in modules.values():
        module.shingles = shingles(module, modules)
    return modules


def similarity(left, right):
    if left.exact == right.exact:
        return 1.0
    shared = len(left.shingles & right.shingles)
    union = len(left.shingles) + len(right.shingles) - shared
    return shared / union if union else 0.0


def missing_exports(module, exports):
    """The used exports the module does not define."""
    missing = [name for name in exports if name not in module.exports]
    if module.opaque:
        # module.exports is computed; accept a name only when it is a property the factory assigns or reads.
        missing = [name for name in missing if name not in module.properties]
    return missing


def match(old, exports, candidates):
    """Classify one manifest module against every module of the new build."""
    scored = sorted(((similarity(old, module), module.id) for module in candidates.values()),
                    key=lambda item: (-item[0], int(item[1])))
    providing = [(score, identifier) for score, identifier in scored if not missing_exports(candidates[identifier], exports)]
    rounded = lambda pairs: {"candidates": [identifier for _, identifier in pairs],
                             "scores": [round(score, 3) for score, _ in pairs]}
    same = candidates.get(old.id)
    same_score = similarity(old, same) if same is not None else 0.0
    if same is not None and not missing_exports(same, exports) and same_score >= SIMILAR:
        # Deterministic IDs follow the module's path, so the same ID with the same exports and a similar shape is
        # the same module, unless another module is clearly closer to the old one.
        better = [(score, identifier) for score, identifier in providing
                  if identifier != old.id and score >= same_score + MARGIN]
        if not better:
            return {"status": "unchanged", "new": old.id, "score": round(same_score, 3)}
        return {"status": "ambiguous", **rounded([(same_score, old.id)] + better[:7])}
    if providing and providing[0][0] >= SIMILAR:
        close = [(score, identifier) for score, identifier in providing if score > providing[0][0] - MARGIN]
        if len(close) == 1:
            following = providing[1][0] if len(providing) > 1 else 0.0
            return {"status": "moved", "new": providing[0][1], "score": round(providing[0][0], 3),
                    "next": round(following, 3)}
        return {"status": "ambiguous", **rounded(close[:8])}
    if same is not None and same_score >= SIMILAR:
        return {"status": "missing-export", "new": old.id, "missing": missing_exports(same, exports),
                "score": round(same_score, 3)}
    if scored and scored[0][0] >= SIMILAR:
        score, identifier = scored[0]
        return {"status": "missing-export", "new": identifier, "missing": missing_exports(candidates[identifier], exports),
                "score": round(score, 3)}
    return {"status": "not-found", "best": scored[0][1] if scored else None,
            "score": round(scored[0][0], 3) if scored else 0.0}


def load_old(manifest, directory):
    """Read and verify each pinned bundle by its public file name or manifest name.

    A bundle without listed modules may be absent: nothing is compared in it.
    """
    bundles = {}
    for bundle in manifest["bundles"]:
        public = bundle["url"][len(PREFIX):]
        paths = [directory / public] + ([directory / bundle["name"]] if bundle["name"] else [])
        path = next((path for path in paths if path.is_file()), None)
        if path is None and not bundle["modules"]:
            continue
        if path is None:
            raise Unreadable(f"old directory has no {public}" + (f" or {bundle['name']}" if bundle["name"] else ""))
        data = path.read_bytes()
        if len(data) != bundle["size"] or hashlib.sha256(data).hexdigest() != bundle["sha256"]:
            raise Unreadable(f"{path} does not match the {bundle['role']} pin in the manifest")
        bundles[bundle["role"]] = parse_bundle(public, data)
    link(bundles)
    return bundles


def label(name):
    found = FILE.fullmatch(name)
    if not found:
        raise Unreadable(f"{name!r} is not a content-hashed /assets/compat/ file name")
    return found.group(2)


def assign_new(manifest, directory):
    """Assign each new file to a role by its file label; one leftover file may take the one renumbered role."""
    files = sorted(path.name for path in directory.iterdir() if path.is_file())
    roles, left = {}, set(files)
    for bundle in manifest["bundles"]:
        wanted = label(bundle["url"][len(PREFIX):])
        found = [name for name in files if label(name) == wanted]
        if len(found) > 1:
            raise Unreadable(f"new directory has more than one file labelled {wanted!r}: {', '.join(found)}")
        if found:
            roles[bundle["role"]] = found[0]
            left.discard(found[0])
    unassigned = [bundle["role"] for bundle in manifest["bundles"] if bundle["role"] not in roles]
    if len(unassigned) == 1 and len(left) == 1:
        roles[unassigned[0]] = left.pop()
    elif unassigned or left:
        raise Unreadable("cannot assign new files to roles without guessing: roles " +
                         (", ".join(unassigned) or "none") + " are unmatched and files " +
                         (", ".join(sorted(left)) or "none") + " are left over")
    bundles = {role: parse_bundle(name, (directory / name).read_bytes()) for role, name in roles.items()}
    link(bundles)
    return bundles


def compare(manifest, old, new):
    """One report row per manifest module, matched against every module of the linked new build."""
    everything = {identifier: module for bundle in new.values() for identifier, module in bundle.modules.items()}
    rows = []
    for bundle in manifest["bundles"]:
        for identifier, exports in bundle["modules"].items():
            row = {"role": bundle["role"], "old": identifier, "exports": exports}
            module = old[bundle["role"]].modules.get(identifier)
            if module is None:
                row.update(status="not-in-old-build")
            else:
                missing = missing_exports(module, exports)
                if missing:
                    row.update(status="old-build-lacks-export", missing=missing)
                else:
                    row.update(match(module, exports, everything))
                    owner = [role for role, value in new.items() if row.get("new") in value.modules]
                    row["newRole"] = owner[0] if owner else None
            rows.append(row)
    claimed = Counter(row["new"] for row in rows if row["status"] in {"unchanged", "moved"})
    for row in rows:
        if row["status"] in {"unchanged", "moved"} and claimed[row["new"]] > 1:
            row.update(status="conflict", others=[other["old"] for other in rows
                                                  if other is not row and other.get("new") == row["new"]])
    return rows


def describe(row):
    exports = ", ".join(row["exports"]) or "(no export used)"
    head = f"{row['role']:<12} {row['old']:>6} [{exports}]"
    status = row["status"]
    if status == "unchanged":
        return f"{head}: unchanged (similarity {row['score']})"
    if status == "moved":
        where = "" if row["newRole"] == row["role"] else f" in {row['newRole']}"
        return (f"{head}: MOVED {row['old']} -> {row['new']}{where} "
                f"(similarity {row['score']}, next candidate {row['next']})")
    if status == "ambiguous":
        pairs = ", ".join(f"{identifier} ({score})" for identifier, score in zip(row["candidates"], row["scores"]))
        return f"{head}: AMBIGUOUS, refusing to choose between {pairs}"
    if status == "missing-export":
        return (f"{head}: MISSING EXPORT {', '.join(row['missing'])} in the closest module {row['new']} "
                f"(similarity {row['score']})")
    if status == "conflict":
        return f"{head}: CONFLICT, {row['new']} also matches {', '.join(row['others'])}"
    if status == "not-found":
        return f"{head}: NOT FOUND (best structural match {row['best']}, similarity {row['score']})"
    if status == "old-build-lacks-export":
        return f"{head}: the old build does not define {', '.join(row['missing'])}; fix the manifest first"
    return f"{head}: not registered in the old {row['role']} bundle; fix the manifest first"


def propose(manifest, new, rows):
    """A manifest for the new build, for review. Only built when every module resolved."""
    moved = {row["old"]: row["new"] for row in rows}
    proposal = json.loads(json.dumps(manifest))
    versions = new["application"].app_version if "application" in new else []
    if len(versions) != 1:
        raise Unreadable(f"expected one APP_VERSION in the new application chunk, found {versions or 'none'}")
    proposal["appVersion"] = versions[0]
    for bundle in proposal["bundles"]:
        current = new[bundle["role"]]
        if len(current.chunks) != 1 or current.size > MAXIMUM_BYTES:
            raise Unreadable(f"{current.file}: expected one chunk id and at most {MAXIMUM_BYTES} bytes")
        bundle.update(url=PREFIX + current.file, chunk=current.chunks[0], size=current.size, sha256=current.sha256)
        bundle["modules"] = {}
    for row in rows:
        target = next(bundle for bundle in proposal["bundles"] if bundle["role"] == row["newRole"])
        target["modules"][moved[row["old"]]] = row["exports"]
    for bundle in proposal["bundles"]:
        bundle["modules"] = dict(sorted(bundle["modules"].items(), key=lambda item: int(item[0])))
    proposal["episodeRefusedModules"] = [int(moved[str(value)]) for value in manifest["episodeRefusedModules"]]
    return proposal


def render(manifest):
    """JSON in the manifest's layout: two-space indentation with lists of names or IDs on one line."""
    text = json.dumps(manifest, indent=2, ensure_ascii=False)
    return re.sub(r"\[\n\s*([^\[\]{}]*?)\n\s*\]",
                  lambda match: "[" + ", ".join(item.strip() for item in match.group(1).split(",\n")) + "]", text) + "\n"


def run(manifest, old_directory, new_directory, out=print):
    """Print the mapping report; return (ok, rows, new bundles)."""
    old = load_old(manifest, old_directory)
    new = assign_new(manifest, new_directory)
    rows = compare(manifest, old, new)
    out(f"ABEMA bundle module mapping: {manifest['appVersion']} -> "
        f"{', '.join(new['application'].app_version) if 'application' in new else 'unknown'}")
    for bundle in manifest["bundles"]:
        after = new[bundle["role"]]
        change = "unchanged" if bundle["sha256"] == after.sha256 else f"{bundle['url'][len(PREFIX):]} -> {after.file}"
        out(f"  {bundle['role']:<12} {change} (chunk {','.join(map(str, after.chunks))}, {after.size:,} bytes, "
            f"{len(after.modules)} modules)")
    for row in rows:
        out("  " + describe(row))
    resolved = all(row["status"] in {"unchanged", "moved"} for row in rows)
    counts = Counter(row["status"] for row in rows)
    out("result: " + ", ".join(f"{count} {status}" for status, count in sorted(counts.items())) +
        ("" if resolved else "; refusing to propose a manifest"))
    return resolved, rows, new


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--old", type=Path, required=True,
                        help="directory with the currently pinned bundles (public or manifest file names)")
    parser.add_argument("--new", type=Path, required=True,
                        help="directory with only the new bundles, saved under their public file names")
    parser.add_argument("--manifest", type=Path, default=ROOT / MANIFEST, help="manifest describing the old build")
    parser.add_argument("--propose", type=Path, metavar="FILE",
                        help="write a proposed manifest to this new file when every module resolves")
    arguments = parser.parse_args(argv)
    manifest = json.loads(arguments.manifest.read_text(encoding="utf-8"))
    try:
        resolved, rows, new = run(manifest, arguments.old, arguments.new)
        if not resolved:
            return 1
        if arguments.propose:
            text = render(propose(manifest, new, rows))
            with arguments.propose.open("x", encoding="utf-8") as handle:
                handle.write(text)
            print(f"wrote a proposed manifest to {arguments.propose}; review it, copy it to {MANIFEST}, "
                  "edit moved module IDs in the consumers and run scripts/abema-bundle-manifest.py --write")
    except Unreadable as error:
        print(f"refused: {error}", file=sys.stderr)
        return 1
    except FileExistsError:
        print(f"refused: {arguments.propose} already exists", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
