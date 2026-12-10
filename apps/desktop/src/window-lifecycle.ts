import type { IpcMain, WebContents } from 'electron';
import { fromAppFrame } from './route-ipc.js';

// The app window's shown state, for the page's foreground (#1249). The
// preload (preload.cts) uses the same names.
export const WINDOW_CHANNELS = {
  shown: 'tachiai:window:shown',
  changed: 'tachiai:window:changed',
} as const;

// An app window, or a test's stand-in.
export interface ShownWindow {
  isVisible(): boolean;
  isMinimized(): boolean;
  isDestroyed(): boolean;
  on(event: 'show' | 'hide' | 'minimize' | 'restore', listener: () => void): unknown;
}

// Android's background is the app not being shown (#1249): the user's rule
// is a window that is hidden or minimized. Chromium reports a hidden or
// minimized window as a hidden page only on some platforms and window
// managers, and on others also a covered one, so main tells the page itself.
// A window not yet shown for the first time counts as shown, so the page
// does not pause while it opens.
//
// On macOS Electron's isVisible, and its show and hide events, also follow
// the window being fully covered (NSWindow's occlusion state). A covered
// window is not in the background, so there `appHidden` (the app hidden, as
// Command-H does) replaces the window's visibility. Every other platform
// passes none: isVisible there does not change with occlusion.
//
// The window's events can come before the app counts itself hidden, or not
// at all when the window was already covered (#1292), so the app's own hide
// and unhide (`subscribe`) are followed too.
export interface AppHidden {
  isHidden(): boolean;
  // Calls `changed` after the app is hidden or unhidden; returns the unsubscribe.
  subscribe(changed: () => void): () => void;
}

export class WindowShown {
  private opened = false;
  private readonly unsubscribe?: () => void;
  constructor(private readonly window: ShownWindow, changed: (shown: boolean) => void,
    private readonly appHidden?: AppHidden) {
    let last = true;
    // Each of these events follows the window's first showing. On macOS a
    // closing window can still emit one after it is destroyed, when reading
    // its state throws, and that uncaught error's dialog stops the quit
    // (#1456). Its page is going too, so the event is ignored.
    const update = () => {
      if (this.window.isDestroyed()) return;
      this.opened = true;
      const value = this.shown();
      if (value === last) return;
      last = value;
      changed(value);
    };
    for (const event of ['show', 'hide', 'minimize', 'restore'] as const) window.on(event, update);
    this.unsubscribe = appHidden?.subscribe(update);
  }
  shown(): boolean {
    if (this.window.isMinimized()) return false;
    if (this.appHidden) return !this.appHidden.isHidden();
    if (this.window.isVisible()) this.opened = true;
    return this.window.isVisible() || !this.opened;
  }
  // Stops following the app's hide and unhide once the window is gone.
  close(): void { this.unsubscribe?.(); }
}

// Registers the bridge's handler: the asking window's shown state, only to
// the app's top frame and with no arguments.
export function installWindowIpc(ipc: IpcMain, appWindows: ReadonlySet<WebContents>, shown: (contents: WebContents) => boolean): void {
  ipc.handle(WINDOW_CHANNELS.shown, (event, ...args: unknown[]) => {
    if (!fromAppFrame(event, appWindows) || args.length !== 0) throw Error('Refused');
    return shown(event.sender);
  });
}
