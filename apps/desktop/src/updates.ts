import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, shell } from 'electron';
import updater from 'electron-updater';
import { installMethod, releasePage, type InstallMethod, type UpdateCheck, type UpdateService } from './update-ipc.js';

// Updates happen only when the user asks: nothing checks on a timer or at
// launch. An installed build reads the newest pre-release's metadata
// (app-update.yml); unpackaged runs have none and offer nothing. Requests use
// the updater's own session on the system network, never a provider route,
// and nothing here logs.
export class Updates implements UpdateService {
  private readonly updater = updater.autoUpdater;
  private available?: string;
  private downloaded = false;

  constructor(private readonly platform: string = process.platform, private readonly packageType: string | undefined = linuxPackageType()) {
    this.updater.logger = null;
    this.updater.autoDownload = false;
    this.updater.allowDowngrade = false;
    // Only a download the user chose exists, so it installs when the app quits
    // ("On next launch") unless they restart now.
    this.updater.autoInstallOnAppQuit = true;
    this.updater.on('error', () => {});
  }

  get supported(): boolean { return app.isPackaged && this.updater.isUpdaterActive(); }

  // macOS installs updates only into a signed app, so it opens the release
  // page. deb and rpm installs update through the system's package manager
  // and never through electron-updater's admin prompt.
  private get install(): InstallMethod { return installMethod(this.platform, this.packageType); }

  async check(): Promise<UpdateCheck> {
    if (!this.supported) return { ok: false };
    // A downloaded update stays ready until the app restarts or quits.
    if (this.downloaded && this.available) return { ok: true, status: 'ready', version: this.available };
    try {
      const result = await this.updater.checkForUpdates();
      if (!result) return { ok: false };
      if (!result.isUpdateAvailable) { this.available = undefined; return { ok: true, status: 'current', version: app.getVersion() }; }
      this.available = result.updateInfo.version;
      return { ok: true, status: 'available', version: this.available, current: app.getVersion(), install: this.install };
    } catch { return { ok: false }; }
  }

  // Downloads the update a check found, or opens its release page. A deb or
  // rpm install has nothing to download here.
  async download(): Promise<{ ok: boolean }> {
    const version = this.available;
    if (!this.supported || !version || this.install === 'system') return { ok: false };
    if (this.install === 'download-page') {
      try { await shell.openExternal(releasePage(version)); return { ok: true }; } catch { return { ok: false }; }
    }
    try { await this.updater.downloadUpdate(); this.downloaded = true; return { ok: true }; } catch { return { ok: false }; }
  }

  // Installs a downloaded update and starts it again. The AppImage updater
  // starts the new build before this one has stopped its routes and quit, so
  // the single-instance lock is released first or the new build would exit.
  restart(): { ok: boolean } {
    if (!this.downloaded) return { ok: false };
    app.releaseSingleInstanceLock();
    this.updater.quitAndInstall(false, true);
    return { ok: true };
  }
}

// A deb or rpm install's package type, from the file electron-builder puts in
// its resources (electron-updater reads the same file). Not an environment
// variable such as APPIMAGE, which a child of another AppImage inherits.
function linuxPackageType(): string | undefined {
  if (process.platform !== 'linux' || !app.isPackaged) return undefined;
  try { return readFileSync(join(process.resourcesPath, 'package-type'), 'utf8').trim(); } catch { return undefined; }
}
