# Icon

Tachiai's mark is a sumo ring seen from above: a clay platform, the straw
ring (tawara) and the two white starting lines (shikiri-sen) where the
wrestlers face off before the *tachi-ai*. It also stands for the app's job:
two feeds lined up.

Variant A, the plain straw ring, is the app icon. [`drafts.html`](drafts.html)
compares it with the other drafts at launcher sizes, as a TV banner and as a
one-colour themed icon:

- **A:** straw ring (chosen);
- **B:** white ring;
- **C:** straw ring with the four tokudawara bales set outside it.

## Geometry

Everything is drawn on Android's 108-unit adaptive-icon canvas:

- **One line shape:** every line, straw or white, is one tawara width (4.5) with
  corners rounded at 1.1. The tokudawara curve with the ring and match the
  starting lines' length along their centre line.
- **Platform:** a rounded square with one tawara width of clay outside the
  outermost straw, with corners at 11% of its side.
- **Safe zone:** the mark stays inside the 66-unit area that every launcher
  mask keeps.

## Regenerating

[`build.py`](build.py) writes the drafts page, the standalone SVGs, the Android
adaptive icon (background, foreground and monochrome layers), the TV banner,
the desktop icon and the iPhone and iPad app icon:

```sh
./design/icon/build.py
```

The desktop icon, `apps/desktop/packaging/icon.png`, is the rounded square on
macOS's icon grid: 824 px of a 1024 px canvas. electron-builder makes the
macOS and Windows icons from it. Linux uses `apps/desktop/packaging/linux-icons/`,
the same image rendered at the icon theme's sizes (16 to 512 px).

The iPhone and iPad app icon,
`apps/apple/Phone/Assets.xcassets/AppIcon.appiconset/AppIcon.png`, is the
platform as a full square of clay, 1024 px and without transparency: iOS
rounds its corners and Xcode makes the smaller sizes from it. The Apple TV app
has no icon yet.

The banner's text uses the locally installed Noto Sans, so its pixels can
differ between machines; the committed PNG is the reference.
