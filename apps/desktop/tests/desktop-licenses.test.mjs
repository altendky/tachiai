// The desktop package's own notices for the Open-source licenses screen
// (#879), served at the app origin from an index listed from disk.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { desktopLicenseFiles, packagedLicenseRoots, releaseNumber, serveDesktopLicenses } from '../dist/desktop-licenses.js';
import { loadCore } from '../dist/core.js';

const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const core = loadCore();

const base = 'tachiai://app/harness/licenses/desktop/';
const get = (url, method = 'GET') => serveDesktopLicenses(roots, new Request(url, { method }));
let directory, roots;
test.before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'tachiai-licenses-'));
  const resources = join(directory, 'install', 'resources'), native = join(resources, 'native-licenses');
  await mkdir(join(native, 'openconnect'), { recursive: true });
  await writeFile(join(native, 'THIRD-PARTY-NOTICES.md'), '# Notices\n');
  await writeFile(join(native, 'openconnect', 'COPYING.LGPL'), 'LGPL text\n');
  await mkdir(join(resources, 'desktop-licenses', 'npm', 'ms@2.1.3'), { recursive: true });
  await writeFile(join(resources, 'desktop-licenses', 'npm', 'ms@2.1.3', 'license.md'), 'MIT text\n');
  await writeFile(join(directory, 'install', 'LICENSES.chromium.html'), '<p>Chromium</p>');
  await writeFile(join(resources, 'source-commit'), COMMIT + '\n');
  await writeFile(join(directory, 'secret.txt'), 'not a notice');
  await symlink(join(directory, 'secret.txt'), join(native, 'linked.txt'));
  roots = packagedLicenseRoots(resources, '0.1.0-pre.1316', 'linux');
});
test.after(() => rm(directory, { recursive: true, force: true }));

// The page's core names a source only for a full hash (corresponding_source_url).
test('the package names the commit source-commit holds, and only a full hash has a source', async () => {
  const other = await mkdtemp(join(tmpdir(), 'tachiai-commit-'));
  try {
    assert.equal(packagedLicenseRoots(other, '0.1.0', 'linux').commit, undefined);
    await writeFile(join(other, 'source-commit'), '\n');
    assert.equal(packagedLicenseRoots(other, '0.1.0', 'linux').commit, undefined);
    await writeFile(join(other, 'source-commit'), 'not a commit\n');
    const refused = packagedLicenseRoots(other, '0.1.0', 'linux').commit;
    assert.equal(core.correspondingSourceUrl(1316, refused), null);
    await writeFile(join(other, 'source-commit'), COMMIT + '\n');
    assert.equal(packagedLicenseRoots(other, '0.1.0', 'linux').commit, COMMIT);
    assert.equal(core.correspondingSourceUrl(1316, COMMIT), `https://github.com/altendky/tachiai/tree/${COMMIT}`);
  } finally { await rm(other, { recursive: true, force: true }); }
});

test('macOS keeps Electron\'s notices in Contents/Resources, elsewhere beside resources', () => {
  assert.equal(packagedLicenseRoots('/Tachiai.app/Contents/Resources', '0.1.0', 'darwin').electron, '/Tachiai.app/Contents/Resources');
  assert.equal(packagedLicenseRoots('/opt/Tachiai/resources', '0.1.0', 'linux').electron, '/opt/Tachiai');
});

test('the index lists the native and package notices and the Electron files present, and names the release', async () => {
  const files = ['native/THIRD-PARTY-NOTICES.md', 'native/openconnect/COPYING.LGPL', 'desktop-licenses/npm/ms@2.1.3/license.md', 'electron/LICENSES.chromium.html'];
  assert.deepEqual(await desktopLicenseFiles(roots), files);
  const response = await get(base + 'index.json');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { files, release: 1316, commit: COMMIT });
});

test('listed files are served as plain text, and nothing else is', async () => {
  const html = await get(base + 'electron/LICENSES.chromium.html');
  assert.equal(html.headers.get('Content-Type'), 'text/plain; charset=utf-8');
  assert.equal(html.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(await html.text(), '<p>Chromium</p>');
  assert.equal(await (await get(base + 'native/openconnect/COPYING.LGPL')).text(), 'LGPL text\n');
  assert.equal(await (await get(base + 'desktop-licenses/npm/ms%402.1.3/license.md')).text(), 'MIT text\n');
  for (const path of ['native/linked.txt', 'native/../../../secret.txt', 'native/%2E%2E/%2E%2E/%2E%2E/secret.txt', 'electron/LICENSE.electron.txt', 'native/openconnect', 'other/x'])
    // Refused here, or (once the URL drops its dot segments) not this module's to answer.
    assert.notEqual((await get(base + path))?.status ?? 404, 200, path);
  assert.equal((await get(base + 'index.json', 'POST')).status, 405);
});

test('only app-origin requests under licenses/desktop/ are answered', async () => {
  assert.equal(await get('tachiai://app/harness/app.html'), undefined);
  assert.equal(await get('tachiai://abema/harness/licenses/desktop/index.json'), undefined);
  assert.equal(await get('https://example.com/harness/licenses/desktop/index.json'), undefined);
  assert.equal((await serveDesktopLicenses(undefined, new Request(base + 'index.json'))).status, 404);
});

test('only CI pre-release versions name a release', () => {
  assert.equal(releaseNumber('0.1.0-pre.1316'), 1316);
  for (const version of ['0.1.0', '0.1.0-pre.0', '0.1.0-pre.12a', undefined]) assert.equal(releaseNumber(version), undefined);
});
