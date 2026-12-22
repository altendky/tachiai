// Checks a packaged desktop build's third-party attribution (#879).
//
//   node scripts/check-desktop-attribution.mjs <apps/desktop>
//
// Reads this platform's packed app in apps/desktop/build/installers and its
// installers there, and fails when anything they ship is not attributed, or
// is attributed under a license scripts/license-policy.json does not allow:
//
// - every npm package in app.asar, by name and version, with its texts;
// - every Go module in each Go route process, at the version it was built
//   with, and every native library file beside them;
// - the text engine (#950): its Rust dependencies' and Bergamot's notices;
// - every other file of the app: Electron's own distribution (covered by
//   LICENSE.electron.txt and LICENSES.chromium.html), Tachiai's own files,
//   or a packaging component in apps/desktop/packaging/third-party;
// - the installers' extra files: the NSIS plug-ins and elevate.exe on
//   Windows, and on Linux an AppImage without bundled system libraries.
//
// Licenses awaiting the maintainer's review are allowed and printed as
// warnings.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { licenseAllowed, pendingReview, reviewedException } from './license-policy.mjs';

const desktop = resolve(process.argv[2] ?? 'apps/desktop');
const { asarPackages, SOURCE_SENTENCE, NOTICES } = await import(pathToFileURL(join(desktop, 'packaging', 'desktop-notices.mjs')).href);
const require = createRequire(join(desktop, 'package.json'));
const installers = join(desktop, 'build', 'installers');
const problems = [], warnings = new Set();
const problem = message => problems.push(message);

// Every Markdown table in a notice, as rows keyed by column heading.
export function tables(text) {
  const result = [], lines = text.split('\n');
  for (let index = 0; index < lines.length - 1; index++) {
    if (!lines[index].startsWith('|') || !/^\|(-+\|)+$/.test(lines[index + 1])) continue;
    const split = line => line.slice(1, -1).split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, '|'));
    const headings = split(lines[index]), rows = [];
    for (index += 2; index < lines.length && lines[index].startsWith('|'); index++) {
      rows.push(Object.fromEntries(split(lines[index]).map((cell, column) => [headings[column], cell])));
    }
    result.push({ headings, rows });
  }
  return result;
}
const quoted = cell => [...(cell ?? '').matchAll(/`([^`]+)`/g)].map(match => match[1]);

function checkLicense(where, expression, scope = 'anywhere') {
  if (!licenseAllowed(expression, scope)) problem(`${where}: license ${JSON.stringify(expression)} is not allowed here by scripts/license-policy.json`);
  for (const pending of pendingReview(expression)) warnings.add(`${where}: ${pending}`);
}
function checkTexts(where, directory, cell) {
  const texts = quoted(cell);
  if (texts.length === 0) return false;
  for (const text of texts) if (!existsSync(join(directory, text))) problem(`${where}: ${text} is not in ${directory}`);
  return true;
}

// Platform layout of the packed app.
const platform = process.platform;
const app = platform === 'darwin' ? join(installers, 'mac-arm64', 'Tachiai.app')
  : join(installers, platform === 'win32' ? 'win-unpacked' : 'linux-unpacked');
const resources = platform === 'darwin' ? join(app, 'Contents', 'Resources') : join(app, 'resources');
const electronDist = join(dirname(require.resolve('electron')), 'dist');

// --- The package's own notices: npm packages and packaging components.
const packageNotices = join(resources, NOTICES);
const packageText = readFileSync(join(packageNotices, 'THIRD-PARTY-NOTICES.md'), 'utf8');
const packageTables = tables(packageText);
const npmRows = packageTables.find(table => table.headings[0] === 'Package')?.rows ?? [];
const componentRows = packageTables.find(table => table.headings[0] === 'Component')?.rows ?? [];
for (const item of asarPackages(join(resources, 'app.asar'))) {
  const where = `app.asar ${item.name}@${item.version}`;
  const row = npmRows.find(candidate => candidate.Package === item.name && candidate.Version === item.version);
  if (!row) { problem(`${where} is not in ${NOTICES}/THIRD-PARTY-NOTICES.md`); continue; }
  checkLicense(where, row.License);
  if (!checkTexts(where, packageNotices, row['License texts'])) problem(`${where} has no license text`);
}
const componentFiles = new Map();
for (const row of componentRows) {
  checkLicense(`packaging component ${row.Component}`, row.License, 'separately-replaceable');
  if (!checkTexts(`packaging component ${row.Component}`, packageNotices, row['License texts'])
    && !pendingReview(row.License).length && !reviewedException(row.License).length) {
    problem(`packaging component ${row.Component} has no license text`);
  }
  for (const file of quoted(row.Files)) componentFiles.set(file, row.Component);
}
if (packageText.includes(SOURCE_SENTENCE)) problem(`${NOTICES}/THIRD-PARTY-NOTICES.md does not name this build's corresponding source`);

// --- The native route components.
const nativeNotices = join(resources, 'native-licenses');
const nativeText = readFileSync(join(nativeNotices, 'THIRD-PARTY-NOTICES.md'), 'utf8');
for (const name of ['THIRD-PARTY-NOTICES.md', 'NATIVE-RELINKING.md']) {
  const text = readFileSync(join(nativeNotices, name), 'utf8');
  if (text.includes(SOURCE_SENTENCE)) problem(`native-licenses/${name} does not name this build's corresponding source`);
}
const nativeTables = tables(nativeText);
const goRows = nativeTables.find(table => table.headings.includes('Use') && table.rows.some(row => row.Component.startsWith('Go standard library')))?.rows ?? [];
const libraryRows = nativeTables.find(table => table.headings.includes('Notes'))?.rows ?? [];
const fileRows = nativeTables.find(table => table.headings[0] === 'File')?.rows ?? [];
for (const row of nativeTables.filter(table => table.headings.includes('License')).flatMap(table => table.rows)) {
  const where = `native component ${row.Component}`;
  checkLicense(where, row.License, row.Use?.startsWith('a shared library') ? 'separately-replaceable' : 'anywhere');
  if (!checkTexts(where, nativeNotices, row['License texts'])) problem(`${where} has no license text`);
}
const nativeFiles = new Set(fileRows.flatMap(row => quoted(row.File)));

// --- Every file in resources.
const goBinary = /^route-(sidecar|dispatcher|sidecar-native)(\.exe)?$/;
const textEngine = /^tachiai-text-engine(\.exe)?$/;
// ONNX Runtime's shared library, which the text engine loads (#950).
const textEngineRuntime = /^(libonnxruntime\.(so|dylib)|onnxruntime\.dll)$/;
// The text engine's notices, as scripts/build-desktop-text-engine.sh collects them.
const textEngineNotices = join(nativeNotices, 'text-engine', 'tachiai-core-licenses');
const library = /\.(so(\.\d+)*|dylib|dll)$/;
const electronResources = new Set(existsSync(join(electronDist, platform === 'darwin' ? 'Electron.app/Contents/Resources' : 'resources'))
  ? readdirSync(join(electronDist, platform === 'darwin' ? 'Electron.app/Contents/Resources' : 'resources')) : []);
const electronNoticeFiles = ['LICENSE.electron.txt', 'LICENSES.chromium.html'];
// Tachiai's own files (source-commit names the commit it was built from), and
// the deb and rpm packages' generated AppArmor profile and package-type marker,
// which hold no third-party code.
const ownResources = new Set(['app.asar', 'app-update.yml', 'icon.png', 'icon.icns', 'package-repository', 'web', 'native-licenses', NOTICES,
  'source-commit', 'apparmor-profile', 'package-type']);
for (const name of readdirSync(resources)) {
  if (ownResources.has(name) || electronResources.has(name)) continue;
  // electron-builder copies Electron's notices here on macOS.
  if (platform === 'darwin' && electronNoticeFiles.includes(name)) continue;
  if (goBinary.test(name)) {
    const output = execFileSync('go', ['version', '-m', join(resources, name)], { encoding: 'utf8' });
    const toolchain = output.split('\n')[0].split(': ')[1]?.trim();
    if (!goRows.some(row => row.Component.startsWith('Go standard library') && row.Version === toolchain)) problem(`${name}: Go ${toolchain} is not in native-licenses`);
    for (const line of output.split('\n')) {
      const fields = line.trim().split('\t');
      if (fields[0] === 'dep' && !goRows.some(row => row.Component === fields[1] && row.Version === fields[2])) {
        problem(`${name}: Go module ${fields[1]} ${fields[2]} is not in native-licenses`);
      }
      if (fields[0] === '=>') problem(`${name}: replaced Go module ${fields[1]}`);
    }
  } else if (textEngine.test(name)) {
    for (const notice of ['rust/THIRD-PARTY-NOTICES.txt', 'bergamot/THIRD-PARTY-NOTICES.txt', 'onnxruntime/THIRD-PARTY-NOTICES.txt']) {
      if (!existsSync(join(textEngineNotices, notice))) problem(`${name}: native-licenses/text-engine/tachiai-core-licenses/${notice} is missing`);
    }
  } else if (textEngineRuntime.test(name)) {
    if (!existsSync(join(textEngineNotices, 'onnxruntime', 'THIRD-PARTY-NOTICES.txt'))) {
      problem(`${name}: native-licenses/text-engine/tachiai-core-licenses/onnxruntime/THIRD-PARTY-NOTICES.txt is missing`);
    }
  } else if (library.test(name)) {
    if (!nativeFiles.has(name)) problem(`resources/${name} is not in native-licenses`);
  } else if (!componentFiles.has(name)) problem(`resources/${name} is attributed nowhere`);
}

// --- Electron's distribution, and Tachiai's renamed executable and helpers.
const electronName = name => name === 'LICENSE.electron.txt' ? 'LICENSE' : name.replace(/^tachiai/, 'electron').replace(/^Tachiai/, 'Electron');
if (platform === 'darwin') {
  const frameworks = join(app, 'Contents', 'Frameworks'), electronFrameworks = join(electronDist, 'Electron.app', 'Contents', 'Frameworks');
  const electronSet = new Set(readdirSync(electronFrameworks));
  for (const name of readdirSync(frameworks)) {
    if (!electronSet.has(electronName(name))) problem(`Frameworks/${name} is not part of Electron's distribution`);
    else if (name.endsWith('.framework') && name !== 'Electron Framework.framework' && !componentFiles.has(name)) {
      problem(`Frameworks/${name} has no notice in ${NOTICES} (Electron's own notices do not cover it)`);
    }
  }
} else {
  const electronSet = new Set(readdirSync(electronDist));
  for (const name of readdirSync(app)) {
    if (name === 'resources') continue;
    if (!electronSet.has(electronName(name))) problem(`${name} is not part of Electron's distribution`);
  }
}
// Where packagedLicenseRoots (apps/desktop/src/desktop-licenses.ts) reads them.
const electronNotices = platform === 'darwin' ? resources : app;
for (const name of electronNoticeFiles) {
  if (!existsSync(join(electronNotices, name))) problem(`${name} is not where the Open-source licenses screen reads it`);
}

// --- The installers.
const work = mkdtempSync(join(tmpdir(), 'tachiai-attribution-'));
try {
  if (platform === 'linux') {
    const image = join(installers, 'tachiai-linux-x86_64.AppImage');
    execFileSync(image, ['--appimage-extract'], { cwd: work, stdio: 'ignore' });
    const libraries = join(work, 'squashfs-root', 'usr', 'lib');
    const bundled = existsSync(libraries) ? readdirSync(libraries, { recursive: true }).filter(path => statSync(join(libraries, path)).isFile()) : [];
    if (bundled.length) problem(`the AppImage bundles system libraries without notices: ${bundled.join(', ')}`);
  } else if (platform === 'win32') {
    const installer = join(installers, 'tachiai-win-x64.exe');
    const list = archive => execFileSync('7z', ['l', '-slt', archive], { encoding: 'utf8', maxBuffer: 1 << 28 })
      .split(/\r?\n/).filter(line => line.startsWith('Path = ')).map(line => line.slice(7).replace(/\\/g, '/')).slice(1);
    for (const path of list(installer)) {
      const name = path.split('/').at(-1);
      if (path.startsWith('$PLUGINSDIR/') && name.endsWith('.dll') && !componentFiles.has(name)) problem(`installer plug-in ${name} has no notice in ${NOTICES}`);
    }
    execFileSync('7z', ['x', '-y', `-o${work}`, installer, '$PLUGINSDIR/app-64.7z'], { stdio: 'ignore' });
    const unpacked = new Set(readdirSync(app, { recursive: true }).map(path => String(path).replace(/\\/g, '/')));
    for (const path of list(join(work, '$PLUGINSDIR', 'app-64.7z'))) {
      if (!unpacked.has(path) && !componentFiles.has(path.split('/').at(-1))) problem(`the installed app's ${path} is attributed nowhere`);
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

for (const warning of warnings) console.log(`::warning title=License pending review (#879)::${warning}`);
if (problems.length) {
  for (const message of problems) console.error(`::error title=Unattributed (#879)::${message}`);
  process.exit(1);
}
console.log(`check-desktop-attribution: ${platform} package attributed (${npmRows.length} npm packages, ${goRows.length} Go components, ${libraryRows.length} native libraries, ${componentRows.length} packaging components)`);
