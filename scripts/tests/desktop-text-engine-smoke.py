"""Runs the desktop text engine (#950) through its framed protocol
(packages/text-engine): a translation before any model is loaded is answered
NotLoaded, a missing model's load is answered ModelLoad, a malformed request
is answered Malformed with its id, a picture before the text recognizer is
loaded is answered NotLoaded, the recognizer's load with missing models is
answered ModelLoad (not Unsupported: ONNX Runtime's shared library beside the
engine loaded), and the process ends cleanly once its input closes. That
exercises its runtime linking and loading on the platform it runs on.

With a second argument, a directory holding Mozilla's Japanese-to-English
model files (model.jaen.intgemm.alphas.bin, lex.50.50.jaen.s2t.bin,
vocab.jaen.spm), it also loads them, translates and unloads.

    python3 scripts/tests/desktop-text-engine-smoke.py <engine> [<model directory>]
"""

import os
import struct
import subprocess
import sys

OK, MODEL_LOAD, NOT_LOADED, MALFORMED, UNSUPPORTED = 0, 1, 3, 4, 6


def string(text):
    data = text.encode("utf-8")
    return struct.pack("<I", len(data)) + data


def frame(body):
    return struct.pack("<I", len(body)) + body


def read_exact(stream, size):
    data = b""
    while len(data) < size:
        chunk = stream.read(size - len(data))
        if not chunk:
            raise SystemExit("the engine ended before answering")
        data += chunk
    return data


def ask(engine, body):
    engine.stdin.write(frame(body))
    engine.stdin.flush()
    (size,) = struct.unpack("<I", read_exact(engine.stdout, 4))
    answer = read_exact(engine.stdout, size)
    identity, status = struct.unpack("<IB", answer[:5])
    texts, offset = [], 5
    if len(answer) > 5:
        (count,) = struct.unpack("<I", answer[5:9])
        offset = 9
        for _ in range(count):
            (length,) = struct.unpack("<I", answer[offset:offset + 4])
            texts.append(answer[offset + 4:offset + 4 + length].decode("utf-8"))
            offset += 4 + length
    return identity, status, texts


def translate(identity, key, texts):
    return struct.pack("<IB", identity, 2) + string(key) + struct.pack("<I", len(texts)) + b"".join(map(string, texts))


def load(identity, key, directory):
    path = lambda name: string(os.path.join(directory, name))
    return (struct.pack("<IB", identity, 1) + string(key) + path("model.jaen.intgemm.alphas.bin")
            + path("lex.50.50.jaen.s2t.bin") + path("vocab.jaen.spm") + path("vocab.jaen.spm"))


def recognizer(identity, directory):
    path = lambda name: string(os.path.join(directory, name))
    return (struct.pack("<IB", identity, 4) + path("ch_PP-OCRv5_mobile_det.onnx")
            + path("ch_PP-OCRv5_rec_mobile_infer.onnx") + struct.pack("<IB", 2, 1))


def recognize(identity, width, height, pixels):
    return struct.pack("<IBIIIB", identity, 5, width, height, width * 4, 0) + struct.pack("<I", len(pixels)) + pixels


def check(got, expected):
    if got != expected:
        raise SystemExit(f"expected {expected}, got {got}")


engine = subprocess.Popen([sys.argv[1]], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
check(ask(engine, translate(7, "ja-en", ["相撲"])), (7, NOT_LOADED, []))
check(ask(engine, load(8, "ja-en", os.path.join(os.path.dirname(os.path.abspath(sys.argv[1])), "no-such-model"))), (8, MODEL_LOAD, []))
check(ask(engine, struct.pack("<IB", 9, 99)), (9, MALFORMED, []))
check(ask(engine, recognize(14, 2, 2, bytes(16))), (14, NOT_LOADED, []))
missing = os.path.join(os.path.dirname(os.path.abspath(sys.argv[1])), "no-such-model")
check(ask(engine, recognizer(15, missing)), (15, MODEL_LOAD, []))
if len(sys.argv) > 2:
    check(ask(engine, load(10, "ja-en", sys.argv[2])), (10, OK, []))
    identity, status, texts = ask(engine, translate(11, "ja-en", ["大相撲チャンネル", ""]))
    check((identity, status, len(texts), texts[1]), (11, OK, 2, ""))
    if "Sumo" not in texts[0]:
        raise SystemExit(f"unexpected translation {texts[0]!r}")
    check(ask(engine, struct.pack("<IB", 12, 3) + string("ja-en")), (12, OK, []))
    check(ask(engine, translate(13, "ja-en", ["相撲"])), (13, NOT_LOADED, []))
engine.stdin.close()
check(engine.wait(timeout=30), 0)
print("desktop text engine smoke test passed")
