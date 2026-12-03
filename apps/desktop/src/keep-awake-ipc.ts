import type { IpcMain, WebContents } from 'electron';
import { fromAppFrame } from './route-ipc.js';

// The keep-awake bridge's channel. The preload (preload.cts) uses the same name.
export const KEEP_AWAKE_CHANNELS = {
  set: 'tachiai:keep-awake:set',
} as const;

// Electron's powerSaveBlocker, or a test's stand-in.
export interface DisplaySleepBlocker {
  start(type: 'prevent-display-sleep'): number;
  stop(id: number): unknown;
}

// The window that asks for it.
type Owner = Pick<WebContents, 'isDestroyed' | 'on' | 'once'>;

// Keeps the display awake while an app window's viewer is open, as Android's
// viewer sets FLAG_KEEP_SCREEN_ON, also while every feed waits (#587, #975).
// Each window holds at most one blocker. It ends when the page lets go, and
// also when the window's page is replaced (navigation or reload), its
// renderer is gone or the window is destroyed, so a page that can no longer
// let go never keeps the display on.
export class KeepAwake {
  private readonly held = new Map<Owner, number>();
  private readonly watched = new WeakSet<Owner>();
  constructor(private readonly blocker: DisplaySleepBlocker) {}

  get holding(): number { return this.held.size; }

  set(owner: Owner, wanted: boolean): void {
    if (!wanted) { this.release(owner); return; }
    if (this.held.has(owner) || owner.isDestroyed()) return;
    this.watch(owner);
    this.held.set(owner, this.blocker.start('prevent-display-sleep'));
  }

  release(owner: Owner): void {
    const id = this.held.get(owner);
    if (id === undefined) return;
    this.held.delete(owner);
    this.blocker.stop(id);
  }

  private watch(owner: Owner): void {
    if (this.watched.has(owner)) return;
    this.watched.add(owner);
    const release = () => this.release(owner);
    // A committed cross-document navigation, a reload included; in-page
    // history changes are did-navigate-in-page and keep it.
    owner.on('did-navigate', release);
    owner.on('render-process-gone', release);
    owner.once('destroyed', release);
  }
}

// Registers the bridge's handler. Like the routes bridge, a call is refused
// unless it comes from the app's top frame with exactly one boolean.
export function installKeepAwakeIpc(ipc: IpcMain, appWindows: ReadonlySet<WebContents>, keepAwake: KeepAwake): void {
  ipc.handle(KEEP_AWAKE_CHANNELS.set, (event, ...args: unknown[]) => {
    if (!fromAppFrame(event, appWindows) || args.length !== 1 || typeof args[0] !== 'boolean') throw Error('Refused');
    keepAwake.set(event.sender, args[0]);
    return { ok: true };
  });
}
