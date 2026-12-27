#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.12"
# dependencies = [
#     "cairosvg==2.9.1",
#     "pillow==13.0.0",
# ]
# ///
"""Generate Tachiai's icon drafts and the Android icon resources from one geometry.

The mark is a sumo ring seen from above: a clay platform, a straw ring (tawara)
and the two white starting lines (shikiri-sen). Every line shares one shape:
the tawara width with slightly rounded corners.

Outputs:
- design/icon/drafts.html: the variant comparison page.
- design/icon/mark-{a,b,c}.svg: each variant as a standalone rounded square.
- Android adaptive icon (variant A) and the TV banner under apps/android.
- apps/desktop/packaging/icon.png: the desktop icon (variant A), 1024 px, and
  apps/desktop/packaging/linux-icons/: the same at the Linux icon theme's sizes.
- The iPhone and iPad app icon (variant A), 1024 px, in the asset catalog under
  apps/apple/Phone.

The TV banner's text is rendered with the locally installed "Noto Sans"; the
committed PNG is the reference.
"""

import io
import math
from pathlib import Path

import cairosvg
from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
HERE = ROOT / "design" / "icon"
RES = ROOT / "apps" / "android" / "app" / "src" / "main" / "res"

# Geometry on Android's 108-unit adaptive-icon canvas, centred.
CX = CY = 54
CLAY, STRAW, WHITE, INK = "#A9744A", "#E6D395", "#F7F3EA", "#2B1B0F"
W = 4.5  # tawara width, and the width of every line
R = 26  # ring centre radius
RB = R + W  # tokudawara sit fully outside the ring, by one tawara width
LINE = 11.4  # starting-line length; tokudawara match it along their centre line
OFF = 6.75  # starting-line centre offset from the middle
CORNER_R = 1.1  # corner rounding shared by every line
HALF = math.degrees(LINE / 2 / RB)  # tokudawara half-angle; the ring breaks over the same span
HS = RB + W / 2 + W  # platform half-size: one tawara width of clay outside the tokudawara
VIEW = f"{CX - HS} {CY - HS} {2 * HS} {2 * HS}"  # the icon's frame is the platform itself
CORNER = 0.11  # platform corner radius as a fraction of its side

VARIANTS = [
    ("a", "A · Straw ring", "Clay platform, straw ring (tawara), white starting lines.", STRAW, False),
    ("b", "B · White ring", "The same with a white ring, for comparison.", WHITE, False),
    (
        "c",
        "C · Straw ring with tokudawara",
        "Straw ring breaking at the four sides, with a curved bale set fully outside each break, by one tawara width.",
        STRAW,
        True,
    ),
]
CHOSEN = "a"


def pt(r: float, deg: float) -> tuple[float, float]:
    a = math.radians(deg)
    return CX + r * math.cos(a), CY + r * math.sin(a)


def rounded_rect_path(x: float, y: float, w: float, h: float, r: float) -> str:
    return (
        f"M {x + r:.2f},{y:.2f} H {x + w - r:.2f} A {r},{r} 0 0 1 {x + w:.2f},{y + r:.2f} "
        f"V {y + h - r:.2f} A {r},{r} 0 0 1 {x + w - r:.2f},{y + h:.2f} H {x + r:.2f} "
        f"A {r},{r} 0 0 1 {x:.2f},{y + h - r:.2f} V {y + r:.2f} A {r},{r} 0 0 1 {x + r:.2f},{y:.2f} Z"
    )


def line_paths() -> list[str]:
    return [rounded_rect_path(CX + s * OFF - W / 2, CY - LINE / 2, W, LINE, CORNER_R) for s in (-1, 1)]


def ring_path() -> str:
    return f"M {CX},{CY - R} A {R},{R} 0 1,1 {CX},{CY + R} A {R},{R} 0 1,1 {CX},{CY - R} Z"


def sector_path(r_mid: float, a0: float, a1: float) -> str:
    """An annular sector whose corners are rounded like the lines: the path is
    inset by the corner radius, then stroked with round joins at twice that."""
    rc = CORNER_R
    r_in, r_out = r_mid - W / 2 + rc, r_mid + W / 2 - rc

    def ends(r: float):
        inset = math.degrees(math.asin(rc / r))
        return pt(r, a0 + inset), pt(r, a1 - inset)

    (o0, o1), (i0, i1) = ends(r_out), ends(r_in)
    return (
        f"M {o0[0]:.2f},{o0[1]:.2f} A {r_out:.2f},{r_out:.2f} 0 0 1 {o1[0]:.2f},{o1[1]:.2f} "
        f"L {i1[0]:.2f},{i1[1]:.2f} A {r_in:.2f},{r_in:.2f} 0 0 0 {i0[0]:.2f},{i0[1]:.2f} Z"
    )


def svg_mark(ring_color: str, tokudawara: bool, line_color: str = WHITE, background: str | None = CLAY) -> str:
    parts = []
    if background:
        parts.append(f'<rect x="{CX - HS}" y="{CY - HS}" width="{2 * HS}" height="{2 * HS}" fill="{background}"/>')
    if tokudawara:
        sectors = [sector_path(R, c + HALF, c + 90 - HALF) for c in (-90, 0, 90, 180)]
        sectors += [sector_path(RB, c - HALF, c + HALF) for c in (-90, 0, 90, 180)]
        parts += [
            f'<path d="{d}" fill="{ring_color}" stroke="{ring_color}" stroke-width="{2 * CORNER_R}" stroke-linejoin="round"/>'
            for d in sectors
        ]
    else:
        parts.append(f'<path d="{ring_path()}" fill="none" stroke="{ring_color}" stroke-width="{W}"/>')
    parts += [f'<path d="{d}" fill="{line_color}"/>' for d in line_paths()]
    return "".join(parts)


def standalone_svg(ring_color: str, tokudawara: bool) -> str:
    side = 2 * HS
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{VIEW}" width="128" height="128">'
        f'<rect x="{CX - HS}" y="{CY - HS}" width="{side}" height="{side}" rx="{CORNER * side:.2f}" fill="{CLAY}"/>'
        f"{svg_mark(ring_color, tokudawara, background=None)}</svg>\n"
    )


def banner_svg(ring_color: str, tokudawara: bool) -> str:
    """The 320 × 180 Android TV banner: the mark beside the app name."""
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180">'
        f'<rect width="320" height="180" fill="{CLAY}"/>'
        f'<svg x="18" y="18" width="144" height="144" viewBox="{VIEW}">{svg_mark(ring_color, tokudawara, background=None)}</svg>'
        f'<text x="164" y="102" fill="{INK}" font-family="Noto Sans" font-size="36" font-weight="600">Tachiai</text>'
        "</svg>\n"
    )


def drafts_page() -> str:
    symbols = "\n".join(
        f'<symbol id="{v}" viewBox="{VIEW}">{svg_mark(color, tok)}</symbol>' for v, _, _, color, tok in VARIANTS
    )
    symbols += f'\n<symbol id="mono" viewBox="{VIEW}">{svg_mark("currentColor", False, "currentColor", None)}</symbol>'
    symbols += f'\n<symbol id="mono-c" viewBox="{VIEW}">{svg_mark("currentColor", True, "currentColor", None)}</symbol>'

    def launcher(use: str) -> str:
        return "".join(
            f'<svg class="icon {shape}" width="{n}" height="{n}"><use href="#{use}"/></svg>'
            for n in (48, 96)
            for shape in ("circle", "squircle")
        )

    sections = ""
    for v, title, text, color, tok in VARIANTS:
        chosen = " (chosen)" if v == CHOSEN else ""
        sections += f"""
<section class="variant"><h2>{title}{chosen}</h2><p>{text}</p><div class="row">
  <div class="cell"><svg class="icon" width="216" height="216" style="border-radius:{CORNER * 100:g}%"><use href="#{v}"/></svg>Rounded square</div>
  <div class="cell"><div class="wall dark">{launcher(v)}</div>Launcher, dark wallpaper (48 and 96 px; circle and squircle masks)</div>
  <div class="cell"><div class="wall light">{launcher(v)}</div>Launcher, light wallpaper</div>
  <div class="cell"><div class="banner">{banner_svg(color, tok)}</div>TV banner (320 × 180)</div>
</div></section>"""

    mono = "".join(
        f'<div class="circle" style="background:{bg};color:{fg};width:{n}px;height:{n}px">'
        f'<svg class="icon" width="{n}" height="{n}"><use href="#{use}"/></svg></div>'
        for use in ("mono", "mono-c")
        for bg, fg, n in (("#2b3a2f", "#cfe8d2", 96), ("#3b2f45", "#ead7f5", 48))
    )
    mono_light = (
        mono.replace("#2b3a2f", "#d4e8d6").replace("#cfe8d2", "#1f3a24").replace("#3b2f45", "#eadcf3").replace("#ead7f5", "#3b2450")
    )
    return f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tachiai icon drafts</title>
<style>
  :root {{ --bg: #f3f1ec; --fg: #1c1a17; --muted: #6b655c; --card: #ffffff; --line: #dcd6cc; }}
  @media (prefers-color-scheme: dark) {{ :root {{ --bg: #121110; --fg: #ece8e1; --muted: #a39c91; --card: #1c1a18; --line: #34302b; }} }}
  body {{ margin: 0; padding: 24px 16px 48px; background: var(--bg); color: var(--fg); font: 15px/1.45 system-ui, sans-serif; }}
  main {{ max-width: 1100px; margin: 0 auto; }}
  h1 {{ font-size: 22px; margin: 0 0 4px; }} h2 {{ font-size: 17px; margin: 0 0 2px; }}
  p {{ margin: 0 0 16px; color: var(--muted); }}
  .variant {{ background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 18px; margin: 18px 0; }}
  .row {{ display: flex; flex-wrap: wrap; gap: 20px; align-items: flex-end; margin-top: 14px; }}
  .cell {{ display: flex; flex-direction: column; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); }}
  .wall {{ display: flex; gap: 18px; padding: 16px; border-radius: 12px; align-items: center; }}
  .wall.dark {{ background: linear-gradient(135deg, #1d2b3a, #0d1218); }}
  .wall.light {{ background: linear-gradient(135deg, #e9eef5, #cfd9e6); }}
  svg.icon {{ display: block; overflow: hidden; }}
  .circle {{ border-radius: 50%; overflow: hidden; }}
  .squircle {{ border-radius: 28%; overflow: hidden; }}
  .banner {{ width: 320px; height: 180px; border-radius: 10px; overflow: hidden; }}
</style></head>
<body><main>
<h1>Tachiai icon drafts</h1>
<p>A sumo ring seen from above: a clay platform, with one tawara width of clay outside the outermost straw, the ring and the two white starting lines (shikiri-sen). Every line shares one shape. Generated by <code>design/icon/build.py</code>.</p>
<svg width="0" height="0" style="position:absolute"><defs>
{symbols}
</defs></svg>
{sections}
<section class="variant"><h2>Monochrome themed icon</h2>
<p>The mark in one colour, as Android 13+ shows it with "Themed icons" turned on. Left pair: A and B; right pair: C.</p>
<div class="row"><div class="wall dark">{mono}</div><div class="wall light">{mono_light}</div></div></section>
</main></body></html>
"""


def vector(paths: list[str]) -> str:
    body = "\n".join(f"    {p}" for p in paths)
    return f"""<?xml version="1.0" encoding="utf-8"?>
<!-- Generated by design/icon/build.py; edit the generator, not this file. -->
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
{body}
</vector>
"""


def android_resources(ring_color: str) -> dict[Path, str]:
    """Variant A as an adaptive icon: clay background, ring and lines in front,
    and a one-colour layer for themed icons. The mark fits the 66-unit safe zone."""

    def mark_paths(ring: str, lines: str) -> list[str]:
        return [
            f'<path android:pathData="{ring_path()}" android:strokeColor="{ring}" android:strokeWidth="{W}" />',
            *[f'<path android:pathData="{d}" android:fillColor="{lines}" />' for d in line_paths()],
        ]

    drawable = RES / "drawable"
    return {
        drawable / "ic_launcher_background.xml": vector([f'<path android:pathData="M 0,0 H 108 V 108 H 0 Z" android:fillColor="{CLAY}" />']),
        drawable / "ic_launcher_foreground.xml": vector(mark_paths(ring_color, WHITE)),
        drawable / "ic_launcher_monochrome.xml": vector(mark_paths("#FFFFFF", "#FFFFFF")),
        drawable / "ic_launcher.xml": """<?xml version="1.0" encoding="utf-8"?>
<!-- Generated by design/icon/build.py; edit the generator, not this file. -->
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@drawable/ic_launcher_background" />
    <foreground android:drawable="@drawable/ic_launcher_foreground" />
    <monochrome android:drawable="@drawable/ic_launcher_monochrome" />
</adaptive-icon>
""",
    }


LINUX_ICON_SIZES = (16, 24, 32, 48, 64, 128, 256, 512)  # hicolor theme sizes


def desktop_svg(ring_color: str, tokudawara: bool) -> str:
    """The rounded-square mark on macOS's icon grid: 824 px of a 1024 px canvas,
    with the rest transparent. electron-builder makes the macOS, Windows and
    Linux icons from it, so the mark is the same size on every desktop."""
    side = 2 * HS
    margin = side * 100 / 824
    view = f"{CX - HS - margin} {CY - HS - margin} {side + 2 * margin} {side + 2 * margin}"
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{view}" width="1024" height="1024">'
        f'<rect x="{CX - HS}" y="{CY - HS}" width="{side}" height="{side}" rx="{CORNER * side:.2f}" fill="{CLAY}"/>'
        f"{svg_mark(ring_color, tokudawara, background=None)}</svg>\n"
    )


def ios_svg(ring_color: str, tokudawara: bool) -> str:
    """The mark on a full square of clay: iOS rounds the corners itself and
    takes no transparency in an app icon."""
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{VIEW}" width="1024" height="1024">'
        f"{svg_mark(ring_color, tokudawara)}</svg>\n"
    )


def main() -> None:
    (HERE / "drafts.html").write_text(drafts_page())
    for v, _, _, color, tok in VARIANTS:
        (HERE / f"mark-{v}.svg").write_text(standalone_svg(color, tok))
    chosen = next(variant for variant in VARIANTS if variant[0] == CHOSEN)
    for path, text in android_resources(chosen[3]).items():
        path.write_text(text)
    cairosvg.svg2png(
        bytestring=banner_svg(chosen[3], chosen[4]).encode(),
        write_to=str(RES / "drawable-xhdpi" / "tv_banner.png"),
        output_width=320,
        output_height=180,
    )
    cairosvg.svg2png(
        bytestring=desktop_svg(chosen[3], chosen[4]).encode(),
        write_to=str(ROOT / "apps" / "desktop" / "packaging" / "icon.png"),
        output_width=1024,
        output_height=1024,
    )
    # Linux takes the icon theme's sizes from a set: given only the 1024 px
    # file, electron-builder installs that one size, which the hicolor theme
    # has no directory for.
    linux = ROOT / "apps" / "desktop" / "packaging" / "linux-icons"
    linux.mkdir(exist_ok=True)
    for size in LINUX_ICON_SIZES:
        cairosvg.svg2png(
            bytestring=desktop_svg(chosen[3], chosen[4]).encode(),
            write_to=str(linux / f"{size}x{size}.png"),
            output_width=size,
            output_height=size,
        )
    # Xcode makes every size iOS needs from the one 1024 px image, which must
    # have no alpha channel.
    rendered = cairosvg.svg2png(
        bytestring=ios_svg(chosen[3], chosen[4]).encode(), output_width=1024, output_height=1024
    )
    Image.open(io.BytesIO(rendered)).convert("RGB").save(
        ROOT / "apps" / "apple" / "Phone" / "Assets.xcassets" / "AppIcon.appiconset" / "AppIcon.png"
    )


if __name__ == "__main__":
    main()
