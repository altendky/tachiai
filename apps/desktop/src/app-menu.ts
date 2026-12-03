import type { Input, MenuItemConstructorOptions } from 'electron';

// The application menu (#975). Android has no menu bar, so Linux and Windows
// get none: Electron's default File, Edit, View, Window and Help menus go,
// with their shortcuts. Text fields still copy, cut, paste, select all and
// undo there, through Chromium's own editing keys. macOS has no in-window menu
// bar but always shows an app menu at the top of the screen, and its text
// fields copy and paste only through Edit menu items, so it keeps the
// standard app menu (About, Hide, Quit), Edit menu and Window menu (whose
// Close and Minimize carry Command-W and Command-M) and nothing else.
export function applicationMenuTemplate(platform: string): MenuItemConstructorOptions[] | null {
  return platform === 'darwin' ? [{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }] : null;
}

// Unpackaged runs only: the default View menu's Toggle Developer Tools
// shortcut, which goes with that menu. Packaged builds have no DevTools.
export function devToolsShortcut(input: Pick<Input, 'type' | 'code' | 'control' | 'meta' | 'alt' | 'shift'>, platform: string): boolean {
  if (input.type !== 'keyDown') return false;
  return input.code === 'KeyI' && (platform === 'darwin'
    ? input.meta && input.alt && !input.control && !input.shift
    : input.control && input.shift && !input.meta && !input.alt);
}
