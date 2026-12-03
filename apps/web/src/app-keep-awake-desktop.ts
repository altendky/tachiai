// The desktop app's keep-awake bridge (apps/desktop/src/preload.cts). The
// viewer keeps the display awake while it is open, also while every feed
// waits, as Android's viewer sets FLAG_KEEP_SCREEN_ON (#975). The desktop holds
// a display sleep blocker in its main process; without this bridge, a browser
// has only its Screen Wake Lock. A hidden page retires the viewer, which lets
// it go, as Android's flag ends with its window.
interface DesktopKeepAwakeBridge { set(wanted: boolean): Promise<unknown> }

let sent = false;

// Whether the desktop keeps the display awake; false in a browser.
export function desktopKeepAwake(wanted: boolean): boolean {
  const bridge = (globalThis as { tachiaiDesktop?: { keepAwake?: DesktopKeepAwakeBridge } }).tachiaiDesktop?.keepAwake;
  if (!bridge || typeof bridge.set !== 'function') return false;
  if (wanted !== sent) { sent = wanted; void bridge.set(wanted).catch(() => {}); }
  return true;
}
