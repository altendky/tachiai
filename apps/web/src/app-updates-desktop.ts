// The desktop app's updates bridge (apps/desktop/src/preload.cts). Installed
// desktop builds check for updates only when the user asks; in a browser or an
// unpackaged run there is nothing to offer.
interface DesktopUpdateBridge {
  supported(): Promise<unknown>;
  check(): Promise<unknown>;
  download(): Promise<unknown>;
  restart(): Promise<unknown>;
}

export type DesktopUpdateCheck =
  | { status: 'current'; version: string }
  // in-app: download and restart; download-page: macOS opens the release page;
  // system: a deb or rpm install updates through the system's software updates.
  | { status: 'available'; version: string; current: string; install: 'in-app' | 'download-page' | 'system' }
  // Already downloaded; it installs on restart or when the app quits.
  | { status: 'ready'; version: string };

const record = (value: unknown, keys: string[]): value is Record<string, unknown> => !!value && typeof value === 'object' &&
  !Array.isArray(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const version = (value: unknown): value is string => typeof value === 'string' && /^\d{1,9}\.\d{1,9}\.\d{1,9}(-[0-9A-Za-z.-]{1,64})?$/.test(value);
const succeeded = (result: unknown) => record(result, ['ok']) && result.ok === true;

export class DesktopAppUpdates {
  constructor(private readonly bridge: DesktopUpdateBridge) {}
  async supported(): Promise<boolean> {
    try { return await this.bridge.supported() === true; } catch { return false; }
  }
  // The result of one check, or undefined when it could not be made.
  async check(): Promise<DesktopUpdateCheck | undefined> {
    let result: unknown;
    try { result = await this.bridge.check(); } catch { return undefined; }
    if (record(result, ['ok', 'status', 'version']) && result.ok === true && (result.status === 'current' || result.status === 'ready') && version(result.version))
      return { status: result.status, version: result.version };
    if (record(result, ['ok', 'status', 'version', 'current', 'install']) && result.ok === true && result.status === 'available' &&
      version(result.version) && version(result.current) && (result.install === 'in-app' || result.install === 'download-page' || result.install === 'system'))
      return { status: 'available', version: result.version, current: result.current, install: result.install };
    return undefined;
  }
  // Downloads the update, or on macOS opens its download page.
  async download(): Promise<boolean> {
    try { return succeeded(await this.bridge.download()); } catch { return false; }
  }
  async restart(): Promise<boolean> {
    try { return succeeded(await this.bridge.restart()); } catch { return false; }
  }
}

let updates: DesktopAppUpdates | undefined;
export function desktopAppUpdates(): DesktopAppUpdates | undefined {
  if (updates) return updates;
  const bridge = (globalThis as { tachiaiDesktop?: { updates?: DesktopUpdateBridge } }).tachiaiDesktop?.updates;
  if (!bridge || (['supported', 'check', 'download', 'restart'] as const).some(name => typeof bridge[name] !== 'function')) return undefined;
  return updates = new DesktopAppUpdates(bridge);
}
