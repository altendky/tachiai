import type { IpcMain, WebContents } from 'electron';
import { fromAppFrame } from './route-ipc.js';

// The recovery bridge's channel. The preload (preload.cts) uses the same name.
export const RECOVERY_CHANNELS = {
  restart: 'tachiai:recovery:restart',
} as const;

export interface RecoveryService {
  // Starts the app again with its saved data, as Android's Restart in
  // "Playback recovery required" does.
  restart(): { ok: boolean };
}

// Registers the bridge's handler. Like the routes bridge, every call is
// refused unless it comes from the app's top frame with no arguments.
export function installRecoveryIpc(ipc: IpcMain, appWindows: ReadonlySet<WebContents>, recovery: RecoveryService): void {
  ipc.handle(RECOVERY_CHANNELS.restart, (event, ...args: unknown[]) => {
    if (!fromAppFrame(event, appWindows) || args.length !== 0) throw Error('Refused');
    return recovery.restart();
  });
}
