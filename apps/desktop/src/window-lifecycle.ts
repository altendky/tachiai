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
  on(event: 'show' | 'hide' | 'minimize' | 'restore', listener: () => void): unknown;
}

// Android's background is the app not being shown. Chromium reports a
// hidden or minimized window as a hidden page only on some platforms and
// window managers, so main tells the page itself: a window that is hidden
// or minimized is not shown. A window not yet shown for the first time
// counts as shown, so the page does not pause while it opens.
export class WindowShown {
  private opened = false;
  constructor(private readonly window: ShownWindow, changed: (shown: boolean) => void) {
    let last = true;
    // Each of these events follows the window's first showing.
    const update = () => {
      this.opened = true;
      const value = this.shown();
      if (value === last) return;
      last = value;
      changed(value);
    };
    for (const event of ['show', 'hide', 'minimize', 'restore'] as const) window.on(event, update);
  }
  shown(): boolean {
    if (this.window.isVisible()) this.opened = true;
    return !this.window.isMinimized() && (this.window.isVisible() || !this.opened);
  }
}

// Registers the bridge's handler: the asking window's shown state, only to
// the app's top frame and with no arguments.
export function installWindowIpc(ipc: IpcMain, appWindows: ReadonlySet<WebContents>, shown: (contents: WebContents) => boolean): void {
  ipc.handle(WINDOW_CHANNELS.shown, (event, ...args: unknown[]) => {
    if (!fromAppFrame(event, appWindows) || args.length !== 0) throw Error('Refused');
    return shown(event.sender);
  });
}
