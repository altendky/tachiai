import type { IpcMain, WebContents } from 'electron';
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
  const build = /^\d+\.\d+\.\d+-pre\.([1-9]\d{0,9})$/.exec(version)?.[1];
  return build ? `${RELEASES}/tag/prerelease-${build}` : `${RELEASES}/latest`;
}

// How an update installs. Windows and the AppImage install in the app. An
// unsigned macOS build can't replace itself, and deb and rpm installs (#873)
// update through the system until their package repository exists, so both
// open the release page.
export function installMethod(platform: string, appImage: boolean): 'in-app' | 'download-page' {
  if (platform === 'darwin') return 'download-page';
  if (platform === 'linux' && !appImage) return 'download-page';
  return 'in-app';
}

export type UpdateCheck =
  | { ok: true; status: 'current'; version: string }
  | { ok: true; status: 'available'; version: string; current: string; install: 'in-app' | 'download-page' }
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
