#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.12"
# dependencies = ["pillow==12.1.0"]
# ///
"""Render the synthetic frames of the iPhone's text recognizer speed check (#1751).

Sumo-style captions over drawn backgrounds (gradients and blurred blobs, no
photographs or video): a lower-third bout bar, shikona under small kana
readings, a vertical name plate with a small bout line, and an outlined
headline. Each is drawn at 1920x1080 and scaled to the app's 960x540 sample
size, then saved as JPEG in apps/apple/TestMedia as frame-text-<name>.jpg,
with frame-text.json listing every image's known text lines.

The fonts are Noto Sans and Serif CJK JP (SIL Open Font License); pass their
paths if they are elsewhere than Debian's fonts-noto-cjk.
"""

import argparse
import json
import random
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parents[1]
WIDTH, HEIGHT = 1920, 1080
SAMPLE = (960, 540)


def background(rng: random.Random) -> Image.Image:
    """A vertical gradient with blurred coloured blobs, like an arena shot."""
    top = [rng.randint(20, 120) for _ in range(3)]
    bottom = [rng.randint(60, 200) for _ in range(3)]
    picture = Image.new("RGB", (WIDTH, HEIGHT))
    draw = ImageDraw.Draw(picture)
    for y in range(HEIGHT):
        t = y / (HEIGHT - 1)
        draw.line([(0, y), (WIDTH, y)], fill=tuple(int(a + (b - a) * t) for a, b in zip(top, bottom)))
    blobs = Image.new("RGB", (WIDTH, HEIGHT))
    blob_draw = ImageDraw.Draw(blobs)
    for _ in range(14):
        x, y, r = rng.randint(0, WIDTH), rng.randint(0, HEIGHT), rng.randint(80, 320)
        blob_draw.ellipse([x - r, y - r, x + r, y + r], fill=tuple(rng.randint(40, 255) for _ in range(3)))
    blobs = blobs.filter(ImageFilter.GaussianBlur(60))
    return Image.blend(picture, blobs, 0.45)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sans", default="/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc")
    parser.add_argument("--sans-regular", default="/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc")
    parser.add_argument("--serif", default="/usr/share/fonts/opentype/noto/NotoSerifCJK-Bold.ttc")
    parser.add_argument("--output", type=Path, default=ROOT / "apps/apple/TestMedia")
    arguments = parser.parse_args()

    def font(path: str, size: int) -> ImageFont.FreeTypeFont:
        loaded = ImageFont.truetype(path, size, index=0)
        if "JP" not in loaded.getname()[0]:
            raise SystemExit(f"{path}: the first face is not the JP one")
        return loaded

    rng = random.Random(1751)
    frames = []

    # 1. A lower-third bout bar and a small corner label.
    picture = background(rng)
    draw = ImageDraw.Draw(picture)
    draw.rectangle([100, 870, 1300, 970], fill=(12, 24, 70))
    draw.text((130, 885), "豊昇龍（横綱）vs 大の里（横綱）", font=font(arguments.sans, 56), fill="white")
    draw.text((1560, 60), "十一月場所 十四日目", font=font(arguments.sans_regular, 30), fill="white",
              stroke_width=2, stroke_fill="black")
    frames.append(("bout-bar", picture, ["豊昇龍（横綱）vs大の里（横綱）", "十一月場所十四日目"]))

    # 2. Shikona under their small kana readings, as name captions print them.
    picture = background(rng)
    draw = ImageDraw.Draw(picture)
    for x, kana, name in [(200, "ほうしょうりゅう", "豊昇龍"), (1150, "おおのさと", "大の里")]:
        draw.rectangle([x - 30, 700, x + 560, 930], fill=(250, 250, 245))
        draw.text((x, 715), kana, font=font(arguments.sans_regular, 34), fill=(30, 30, 30))
        draw.text((x, 770), name, font=font(arguments.serif, 120), fill=(10, 10, 10))
    frames.append(("readings", picture, ["ほうしょうりゅう", "豊昇龍", "おおのさと", "大の里"]))

    # 3. A vertical name plate and a small bout line.
    picture = background(rng)
    draw = ImageDraw.Draw(picture)
    plate = font(arguments.serif, 96)
    draw.rectangle([1600, 120, 1760, 760], fill=(245, 240, 225))
    for index, character in enumerate("横綱"):
        draw.text((1632, 150 + index * 110), character, font=font(arguments.serif, 72), fill=(120, 0, 0))
    for index, character in enumerate("大の里"):
        draw.text((1632, 400 + index * 112), character, font=plate if index != 1 else font(arguments.serif, 80),
                  fill=(10, 10, 10))
    draw.rectangle([100, 960, 1100, 1020], fill=(0, 0, 0))
    draw.text((120, 968), "前頭七枚目 若元春 8勝5敗", font=font(arguments.sans, 36), fill="white")
    # The plate is one column, which reads as one vertical line.
    frames.append(("name-plate", picture, ["横綱大の里", "前頭七枚目若元春8勝5敗"]))

    # 4. An outlined headline with a shadowed line under it.
    picture = background(rng)
    draw = ImageDraw.Draw(picture)
    draw.text((180, 140), "大相撲十一月場所 千秋楽", font=font(arguments.sans, 88), fill=(255, 230, 0),
              stroke_width=5, stroke_fill="black")
    shadow = font(arguments.sans, 48)
    draw.text((186, 306), "琴櫻が王鵬を寄り切り", font=shadow, fill=(0, 0, 0))
    draw.text((180, 300), "琴櫻が王鵬を寄り切り", font=shadow, fill="white")
    frames.append(("headline", picture, ["大相撲十一月場所千秋楽", "琴櫻が王鵬を寄り切り"]))

    arguments.output.mkdir(parents=True, exist_ok=True)
    listing = []
    for name, picture, lines in frames:
        file = f"frame-text-{name}.jpg"
        picture.resize(SAMPLE, Image.Resampling.LANCZOS).save(arguments.output / file, quality=85)
        listing.append({"image": file, "lines": lines})
    (arguments.output / "frame-text.json").write_text(json.dumps({
        "comment": "Synthetic frames for the text recognizer speed check (#1751), from scripts/frame-text-speed-images.py: each image's known text lines, white space removed.",
        "frames": listing,
    }, ensure_ascii=False, indent=2) + "\n")
    print(f"Wrote {len(listing)} frames to {arguments.output}")


if __name__ == "__main__":
    main()
