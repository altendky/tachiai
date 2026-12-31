#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.12"
# dependencies = []
# ///
"""Package a static ONNX Runtime library as scripts/fetch-onnxruntime.py reads it (#2052).

Writes ARCHIVE as pyke's archives are made: a tar holding only
libonnxruntime.a, compressed as a raw LZMA2 stream with a 64 MiB dictionary.
The tar entry carries no time, owner or permissions of the build, so the same
library always gives the same archive. The archive is then unpacked with
fetch-onnxruntime.py's own reader and compared with LIBRARY before its SHA-256
is printed.
"""

import argparse
import hashlib
import importlib.util
import io
import lzma
import sys
import tarfile
import tempfile
from pathlib import Path

FETCH = Path(__file__).resolve().parent / "fetch-onnxruntime.py"


def load_fetch():
    # Loaded from its file; no bytecode is left beside it.
    sys.dont_write_bytecode = True
    spec = importlib.util.spec_from_file_location("fetch_onnxruntime", FETCH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def package(library: bytes, dictionary: int) -> bytes:
    entry = tarfile.TarInfo("libonnxruntime.a")
    entry.size = len(library)
    entry.mode = 0o644
    entry.mtime = 0
    tar = io.BytesIO()
    with tarfile.open(fileobj=tar, mode="w", format=tarfile.USTAR_FORMAT) as output:
        output.addfile(entry, io.BytesIO(library))
    compressor = lzma.LZMACompressor(
        format=lzma.FORMAT_RAW, filters=[{"id": lzma.FILTER_LZMA2, "preset": 9, "dict_size": dictionary}]
    )
    return compressor.compress(tar.getvalue()) + compressor.flush()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("library", type=Path, help="the combined static library, libonnxruntime.a")
    parser.add_argument("archive", type=Path, help="the archive to write, <target>.tar.lzma2")
    arguments = parser.parse_args()
    fetch = load_fetch()
    library = arguments.library.read_bytes()
    if not library.startswith(b"!<arch>\n"):
        raise SystemExit(f"{arguments.library}: not a static library")
    arguments.archive.parent.mkdir(parents=True, exist_ok=True)
    arguments.archive.write_bytes(package(library, fetch.DICTIONARY))
    with tempfile.TemporaryDirectory() as scratch:
        fetch.unpack_library(arguments.archive, Path(scratch))
        if (Path(scratch) / "libonnxruntime.a").read_bytes() != library:
            raise SystemExit(f"{arguments.archive}: does not unpack to {arguments.library}")
    digest = hashlib.sha256(arguments.archive.read_bytes()).hexdigest()
    print(f"{digest}  {arguments.archive.name}")


if __name__ == "__main__":
    main()
