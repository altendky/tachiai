// The desktop app's recovery bridge (apps/desktop/src/preload.cts): Restart
// in Android's "Playback recovery required" starts the app again. In a
// browser there is no bridge and the page is reloaded instead.
interface DesktopRecoveryBridge { restart(): Promise<unknown> }

const record = (value: unknown, keys: string[]): value is Record<string, unknown> => !!value && typeof value === 'object' &&
  !Array.isArray(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');

// True once main is restarting the app; false when it could not.
export function desktopAppRestart(): (() => Promise<boolean>) | undefined {
  const bridge = (globalThis as { tachiaiDesktop?: { recovery?: DesktopRecoveryBridge } }).tachiaiDesktop?.recovery;
  if (!bridge || typeof bridge.restart !== 'function') return undefined;
  return async () => {
    try { const result = await bridge.restart(); return record(result, ['ok']) && result.ok === true; } catch { return false; }
  };
}
