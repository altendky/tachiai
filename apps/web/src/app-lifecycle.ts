// The app's foreground (#1249): Android's resumed activity. The app is in the
// background while its page is hidden (a hidden browser tab) or, in the
// desktop app, while its window is minimized or hidden, which main reports
// (window-lifecycle.ts) because Chromium does not report it as a hidden page
// everywhere. Features that Android pauses and resumes with its activity
// (account checks, playback) follow this one signal.
type Listener = (foreground: boolean) => void;
interface DesktopWindowBridge {
  shown(): Promise<unknown>;
  subscribe(listener: (shown: boolean) => void): () => void;
}
const listeners = new Set<Listener>();
let current: boolean | undefined;
// The desktop window's state, shown until main says otherwise.
let windowShown = true;
const compute = () => document.visibilityState !== 'hidden' && windowShown;
function changed() {
  const value = compute();
  if (value === current) return;
  current = value;
  for (const listener of [...listeners]) { try { listener(value); } catch {} }
}
function start() {
  if (current !== undefined) return;
  current = compute();
  document.addEventListener('visibilitychange', changed);
  const bridge = (globalThis as { tachiaiDesktop?: { window?: DesktopWindowBridge } }).tachiaiDesktop?.window;
  if (!bridge || typeof bridge.shown !== 'function' || typeof bridge.subscribe !== 'function') return;
  let told = false;
  bridge.subscribe(shown => { told = true; windowShown = shown; changed(); });
  void bridge.shown().then(shown => { if (!told && typeof shown === 'boolean') { windowShown = shown; changed(); } }, () => {});
}

// Whether the app is in the foreground now.
export function appForeground(): boolean { start(); return current!; }

// Calls `listener` each time the app leaves or returns to the foreground;
// answers a function that stops it.
export function onAppForeground(listener: Listener): () => void {
  start();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
