import { readFileSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { APP_BASE, isAppUrl } from './policy.js';

// The desktop package's own notices, which live outside the web root: the
// native route sidecar's notices (resources/native-licenses), the package's
// other notices (resources/desktop-licenses, from packaging/desktop-notices.mjs)
// and Electron's license files beside the executable. The Open-source licenses screen (#879)
// reads them at the app origin under licenses/desktop/, from an index listed
// from disk at request time, so nothing here is maintained by hand.
export const DESKTOP_LICENSES = 'licenses/desktop/';
const INDEX = 'index.json';
const MAXIMUM_FILES = 4096;

export interface DesktopLicenseRoots { native?: string; package?: string; electron?: string; version?: string; commit?: string }

// The commit a package was built from, which packaging/desktop-notices.mjs
// records in resources/source-commit; absent for builds git could not name.
// The page's core (corresponding_source_url) names a source only for a full
// lowercase hash, so nothing else is checked here.
export const SOURCE_COMMIT = 'source-commit';
export const packagedCommit = (resourcesPath: string) => {
  try { return readFileSync(join(resourcesPath, SOURCE_COMMIT), 'utf8').trim() || undefined; } catch { return undefined; }
};

// Where a packaged app keeps them: native-licenses and desktop-licenses under
// resources, and Electron's LICENSE files in the directory holding resources
// (on macOS, electron-builder puts them in Contents/Resources itself).
export const packagedLicenseRoots = (resourcesPath: string, version: string, platform: string = process.platform): DesktopLicenseRoots =>
  ({ native: join(resourcesPath, 'native-licenses'), package: join(resourcesPath, 'desktop-licenses'),
    electron: platform === 'darwin' ? resourcesPath : dirname(resourcesPath), version, commit: packagedCommit(resourcesPath) });
// CI builds are versioned 0.1.0-pre.N for the GitHub release prerelease-N.
export const releaseNumber = (version: string | undefined) => {
  const match = /^\d+\.\d+\.\d+-pre\.([1-9][0-9]{0,9})$/.exec(version ?? ''); return match ? Number(match[1]) : undefined;
};
const ELECTRON_FILES = ['LICENSE.electron.txt', 'LICENSES.chromium.html'];

const answer = (body: Uint8Array<ArrayBuffer> | string | null, status = 200, type = 'text/plain; charset=utf-8') => new Response(
  typeof body === 'string' ? new TextEncoder().encode(body) : body,
  { status, headers: { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache', 'Content-Security-Policy': "frame-ancestors 'none'" } });
const isFile = async (path: string) => { try { return (await stat(path)).isFile(); } catch { return false; } };

async function walk(root: string, directory = root, found: string[] = []): Promise<string[]> {
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); } catch { return found; }
  for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await walk(root, path, found);
    else if (entry.isFile()) found.push(relative(root, path).split(sep).join('/'));
    if (found.length > MAXIMUM_FILES) throw Error('Too many license files.');
  }
  return found;
}

// Every file the screen may show, as paths under licenses/desktop/.
export async function desktopLicenseFiles(roots: DesktopLicenseRoots): Promise<string[]> {
  const files = roots.native ? (await walk(roots.native)).map(path => 'native/' + path) : [];
  if (roots.package) files.push(...(await walk(roots.package)).map(path => 'desktop-licenses/' + path));
  if (roots.electron) for (const name of ELECTRON_FILES) if (await isFile(join(roots.electron, name))) files.push('electron/' + name);
  return files;
}

// Answers app-origin requests under licenses/desktop/, and nothing else. A
// file is served only when the current listing names it, as plain text, so
// an HTML notice is shown rather than rendered.
export async function serveDesktopLicenses(roots: DesktopLicenseRoots | undefined, request: Request): Promise<Response | undefined> {
  if (!isAppUrl(request.url)) return undefined;
  const path = new URL(request.url).pathname;
  if (!path.startsWith(APP_BASE + DESKTOP_LICENSES)) return undefined;
  if (request.method !== 'GET' && request.method !== 'HEAD') return answer(null, 405);
  if (!roots) return answer(null, 404);
  let name: string;
  try { name = decodeURIComponent(path.slice((APP_BASE + DESKTOP_LICENSES).length)); } catch { return answer(null, 404); }
  const files = await desktopLicenseFiles(roots).catch(() => undefined);
  if (!files) return answer(null, 404);
  if (name === INDEX) return answer(request.method === 'HEAD' ? null : JSON.stringify({ files, release: releaseNumber(roots.version), commit: roots.commit }), 200, 'application/json; charset=utf-8');
  if (!files.includes(name)) return answer(null, 404);
  const [root, ...rest] = name.split('/');
  const file = join(root === 'native' ? roots.native! : root === 'desktop-licenses' ? roots.package! : roots.electron!, ...rest);
  try { return answer(request.method === 'HEAD' ? null : new Uint8Array(await readFile(file))); } catch { return answer(null, 404); }
}
