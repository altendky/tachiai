import type { IpcMain, WebContents } from 'electron';
import { releaseNumber } from './desktop-licenses.js';
import { fromAppFrame } from './route-ipc.js';

// The updates bridge's channels. The preload (preload.cts) uses the same names.
export const UPDATE_CHANNELS = {
  supported: 'tachiai:updates:supported',
  check: 'tachiai:updates:check',
  download: 'tachiai:updates:download',
  restart: 'tachiai:updates:restart',
} as const;

const RELEASES = 'https://github.com/altendky/tachiai/releases';

// The GitHub release of a pre-release version (0.1.0-pre.N is prerelease-N).
export function releasePage(version: string): string {
  const build = releaseNumber(version);
  return build === undefined ? `${RELEASES}/latest` : `${RELEASES}/tag/prerelease-${build}`;
}

export type InstallMethod = 'in-app' | 'download-page' | 'system';

// How an update installs. Windows and the AppImage install in the app. An
// unsigned macOS build can't replace itself, so it opens the release page.
// deb and rpm installs update through the system's software updates from
// Tachiai's package repository (#873), never through the app. packageType is
// the package's resources/package-type, which electron-builder writes only
// into deb and rpm packages.
export function installMethod(platform: string, packageType: string | undefined): InstallMethod {
  if (platform === 'darwin') return 'download-page';
  if (platform === 'linux' && (packageType === 'deb' || packageType === 'rpm')) return 'system';
  return 'in-app';
}

export type UpdateCheck =
  | { ok: true; status: 'current'; version: string }
  | { ok: true; status: 'available'; version: string; current: string; install: InstallMethod }
  | { ok: true; status: 'ready'; version: string }
  | { ok: false };

export interface UpdateService {
  readonly supported: boolean;
  check(): Promise<UpdateCheck>;
  download(): Promise<{ ok: boolean }>;
  restart(): { ok: boolean };
}

// Registers the bridge's handlers. Like the routes bridge, every call is
// refused unless it comes from the app's top frame with no arguments.
export function installUpdateIpc(ipc: IpcMain, appWindows: ReadonlySet<WebContents>, updates: UpdateService): void {
  const handle = (channel: string, run: () => unknown) => ipc.handle(channel, (event, ...args: unknown[]) => {
    if (!fromAppFrame(event, appWindows) || args.length !== 0) throw Error('Refused');
    return run();
  });
  handle(UPDATE_CHANNELS.supported, () => updates.supported);
  handle(UPDATE_CHANNELS.check, () => updates.check());
  handle(UPDATE_CHANNELS.download, () => updates.download());
  handle(UPDATE_CHANNELS.restart, () => updates.restart());
}
