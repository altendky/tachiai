/// <reference lib="dom" />
// The chips over a provider's sign-in page (#1936, sign-in-page-translation.ts):
// Tachiai's own static data: page in a view above the provider's view, never
// the provider's page. It runs sandboxed, in its own world, and exposes
// nothing to any page. It draws the chips main sends: it measures each
// chip's text for main, which places them by the core's rules, then shows
// them where main placed them. Chips are hidden from accessibility, as text
// in the video's are. The view takes the pointer, so its mouse and wheel
// input is reported to main, which hands it to the provider's view as
// input there: a click on a chip is a click on the page beneath it. Chip
// text (translations of the page, which can include the email being typed)
// is held only in this page's memory and never logged.
import { ipcRenderer } from 'electron';

if (window.top === window && location.protocol === 'data:') {
  type Style = { background: string; text: string; radius: number; paddingX: number; paddingY: number; maxLines: number };
  type Chip = { id: number; text: string; fontPx: number };
  type Place = { id: number; left: number; top: number; width: number; height: number };
  const finite = (value: unknown, low: number, high: number): value is number => typeof value === 'number' && Number.isFinite(value) && value >= low && value <= high;
  const shown = new Map<number, HTMLDivElement>();
  let generation = -1;

  const styled = (value: unknown): value is Style => {
    const style = value as Style;
    return !!style && typeof style.background === 'string' && /^rgba\([0-9., ]+\)$/.test(style.background) &&
      typeof style.text === 'string' && /^rgba\([0-9., ]+\)$/.test(style.text) && finite(style.radius, 0, 64) &&
      finite(style.paddingX, 0, 64) && finite(style.paddingY, 0, 64) && finite(style.maxLines, 1, 16);
  };
  const chipped = (value: unknown): value is Chip => {
    const chip = value as Chip;
    return !!chip && Number.isSafeInteger(chip.id) && typeof chip.text === 'string' && chip.text.length <= 8_000 && finite(chip.fontPx, 1, 256);
  };

  // Measures each chip's text at its size, at most `maxWidth` wide, with
  // a hidden element of its own, and reports the sizes; the chips shown
  // stay as they are until main places the new ones.
  let measured: { chips: Chip[]; style: Style } | undefined;
  const look = (element: HTMLDivElement, chip: Chip, style: Style) => {
    element.textContent = chip.text;
    Object.assign(element.style, {
      fontSize: `${chip.fontPx}px`, padding: `${style.paddingY}px ${style.paddingX}px`, borderRadius: `${style.radius}px`,
      background: style.background, color: style.text, webkitLineClamp: String(style.maxLines),
    });
  };
  ipcRenderer.on('tachiai:sign-in-chips:measure', (_event, request: unknown) => {
    const { seq, style, chips, maxWidth } = (request ?? {}) as { seq: unknown; style: unknown; chips: unknown; maxWidth: unknown };
    if (!Number.isSafeInteger(seq) || !styled(style) || !Array.isArray(chips) || chips.length > 256 || !chips.every(chipped) ||
      !finite(maxWidth, 0, 100_000)) return;
    generation = seq as number;
    measured = { chips, style };
    const root = document.getElementById('chips');
    if (!root) return;
    if (!chips.length) { for (const element of shown.values()) element.remove(); shown.clear(); return; }
    const probe = document.createElement('div');
    root.append(probe);
    // As wide as its text needs, up to the clear width.
    Object.assign(probe.style, { visibility: 'hidden', left: '0px', top: '0px', width: 'max-content', height: 'auto', maxWidth: `${maxWidth}px` });
    const sizes = chips.map(chip => {
      look(probe, chip, style);
      const box = probe.getBoundingClientRect();
      return { id: chip.id, width: Math.ceil(box.width), height: Math.ceil(box.height) };
    });
    probe.remove();
    ipcRenderer.send('tachiai:sign-in-chips:measured', seq, sizes);
  });

  // Shows the measured chips where main placed them; a chip without a place
  // is removed.
  ipcRenderer.on('tachiai:sign-in-chips:place', (_event, seq: unknown, places: unknown) => {
    const root = document.getElementById('chips');
    if (seq !== generation || !measured || !root || !Array.isArray(places) || places.length > 256) return;
    const placed = new Map<number, Place>();
    for (const place of places as Place[]) {
      if (place && Number.isSafeInteger(place.id) && finite(place.left, -100_000, 100_000) && finite(place.top, -100_000, 100_000) &&
        finite(place.width, 0, 100_000) && finite(place.height, 0, 100_000)) placed.set(place.id, place);
    }
    const { chips, style } = measured;
    for (const [id, element] of shown) if (!placed.has(id)) { element.remove(); shown.delete(id); }
    for (const chip of chips) {
      const place = placed.get(chip.id);
      if (!place) continue;
      let element = shown.get(chip.id);
      if (!element) { element = document.createElement('div'); root.append(element); shown.set(chip.id, element); }
      look(element, chip, style);
      Object.assign(element.style, { left: `${place.left}px`, top: `${place.top}px`, width: `${place.width}px`, height: `${place.height}px` });
    }
  });

  // The page's own pointer, so the pointer over a chip looks as it does over the page.
  const CURSORS = new Set(['default', 'crosshair', 'pointer', 'text', 'wait', 'help', 'move', 'progress', 'not-allowed', 'grab', 'grabbing',
    'vertical-text', 'cell', 'copy', 'alias', 'zoom-in', 'zoom-out', 'col-resize', 'row-resize', 'ew-resize', 'ns-resize']);
  ipcRenderer.on('tachiai:sign-in-chips:cursor', (_event, cursor: unknown) => {
    document.documentElement.style.cursor = typeof cursor === 'string' && CURSORS.has(cursor) ? cursor : 'default';
  });

  // The pointer's input, for the page beneath.
  const BUTTONS = ['left', 'middle', 'right'] as const;
  const modifiers = (event: MouseEvent) => [
    ...(event.shiftKey ? ['shift'] : []), ...(event.ctrlKey ? ['control'] : []), ...(event.altKey ? ['alt'] : []), ...(event.metaKey ? ['meta'] : []),
    ...(event.buttons & 1 ? ['leftButtonDown'] : []), ...(event.buttons & 4 ? ['middleButtonDown'] : []),
    ...(event.buttons & 2 ? ['rightButtonDown'] : []),
  ];
  const report = (type: string, event: MouseEvent, extra: Record<string, number> = {}) => ipcRenderer.send('tachiai:sign-in-chips:input', {
    type, x: Math.round(event.clientX), y: Math.round(event.clientY), button: BUTTONS[event.button] ?? 'left',
    clickCount: Math.min(3, Math.max(1, event.detail || 1)), modifiers: modifiers(event), ...extra,
  });
  const options = { capture: true, passive: false } as const;
  window.addEventListener('mousedown', event => { event.preventDefault(); report('mouseDown', event); }, options);
  window.addEventListener('mouseup', event => { event.preventDefault(); report('mouseUp', event); }, options);
  window.addEventListener('mousemove', event => report('mouseMove', event), options);
  window.addEventListener('mouseleave', event => report('mouseLeave', event), options);
  window.addEventListener('contextmenu', event => event.preventDefault(), options);
  window.addEventListener('wheel', event => {
    event.preventDefault();
    // Lines and pages as pixels, as the page would scroll them.
    const scale = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? window.innerHeight : 1;
    report('mouseWheel', event, { deltaX: -event.deltaX * scale, deltaY: -event.deltaY * scale });
  }, options);
}
