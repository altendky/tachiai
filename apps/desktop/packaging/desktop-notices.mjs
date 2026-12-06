// The desktop package's own third-party notices (#879), written into
// resources/desktop-licenses/ of each packed app. electron-builder.yml runs
// this as its afterPack hook: after the app directory is complete, and before
// macOS signs it and the installers are built. Everything comes from the
// packed app and the tools that built it:
//
// - the npm packages in app.asar, with their own license files;
// - Electron, with the Chromium version it is built from and where the
//   source of the FFmpeg library it ships is;
// - the components electron-builder's toolsets add for this platform
//   (third-party/components.json): the AppImage runtime, the NSIS installer
//   and its plug-ins, elevate.exe, and the macOS frameworks Electron's own
//   notices miss;
// - this build's release, for the corresponding source of the native route
//   libraries, which also goes into resources/native-licenses.
//
// The Open-source licenses screen lists every file here
// (src/desktop-licenses.ts). scripts/check-desktop-attribution.mjs checks
// the finished packages against it.
import asar from '@electron/asar';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLicenseFile } from '../../../scripts/license-policy.mjs';

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');
const thirdParty = join(desktop, 'packaging', 'third-party');
const REPOSITORY = 'https://github.com/altendky/tachiai';
export const NOTICES = 'desktop-licenses';

// scripts/desktop-native-notices.py writes this sentence; each packaged
// build names its own commit instead.
export const SOURCE_SENTENCE = "Tachiai's patches, adapters and build recipe are in its public repository at the commit this package was built from.";

// CI builds are versioned 0.1.0-pre.N for the GitHub release prerelease-N.
export const releaseNumber = version => {
  const match = /^\d+\.\d+\.\d+-pre\.([1-9][0-9]{0,9})$/.exec(version ?? ''); return match ? Number(match[1]) : undefined;
};

// Where Tachiai's own changes and recipe are: the commit the package was
// built from, which its pre-release tag names. Pruning a pre-release deletes
// its tag, so the notices link the commit.
export function sourceLocation(commit, version) {
  if (!/^[0-9a-f]{40}$/.test(commit ?? '')) {
    return `Tachiai's patches, adapters and build recipe are in its public repository, ${REPOSITORY}, at the commit this local build (${version}) was built from, which git could not name.`;
  }
  const release = releaseNumber(version);
  return `Tachiai's patches, adapters and build recipe are in its public repository at commit \`${commit}\`, which this package was built from: ` +
    `${REPOSITORY}/tree/${commit}` + (release === undefined ? '.' : ` (tagged prerelease-${release} while that pre-release is published).`);
}

// The commit of the checkout being packaged.
export function packagedCommit() {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: desktop, encoding: 'utf8' }).trim(); } catch { return undefined; }
}

// Electron's version, and the Chromium version it is built from, as the
// Electron binary that electron-builder packages reports them.
function electronVersions() {
  const require = createRequire(join(desktop, 'package.json'));
  const binary = require('electron');
  const output = execFileSync(binary, ['-p', 'JSON.stringify({ electron: process.versions.electron, chrome: process.versions.chrome })'],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' });
  return JSON.parse(output.trim().split('\n').at(-1));
}

// The npm packages in app.asar: every package.json under a node_modules
// directory, with the license files beside it.
// The archive's paths use the platform's separator; this module uses '/'.
const extract = (archive, path) => asar.extractFile(archive, path.split('/').join(sep));

export function asarPackages(archive) {
  const files = asar.listPackage(archive, { isPack: false }).map(path => path.replace(/\\/g, '/').replace(/^\//, ''));
  const packages = [];
  for (const path of files) {
    const match = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\/package\.json$/.exec(path);
    if (!match) continue;
    const directory = match[1], metadata = JSON.parse(extract(archive, path).toString('utf8'));
    const texts = files.filter(file => file.startsWith(directory + '/') && !file.slice(directory.length + 1).includes('/') &&
      isLicenseFile(file.slice(directory.length + 1)));
    packages.push({ name: metadata.name, version: metadata.version, license: typeof metadata.license === 'string' ? metadata.license : metadata.license?.type,
      repository: typeof metadata.repository === 'string' ? metadata.repository : metadata.repository?.url, directory, texts });
  }
  return packages.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : 1);
}

const cell = value => String(value ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
const row = values => `| ${values.map(cell).join(' | ')} |`;

export async function writeDesktopNotices({ resources, platform, version, commit = packagedCommit(), frameworks = [] }) {
  const output = join(resources, NOTICES);
  const manifest = JSON.parse(await readFile(join(thirdParty, 'components.json'), 'utf8'));
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  const { electron, chrome } = electronVersions();
  const ffmpeg = { linux: 'libffmpeg.so', win32: 'ffmpeg.dll', darwin: 'Electron Framework.framework/Libraries/libffmpeg.dylib' }[platform];
  const lines = [
    '# Desktop package notices',
    '',
    `Generated by \`apps/desktop/packaging/desktop-notices.mjs\` when this ${platform} package (${version}) was built.`,
    `Tachiai's own code is MIT OR Apache-2.0. Its source: ${REPOSITORY}.`,
    '',
    '## Corresponding source',
    '',
    "Tachiai does not re-host source. `native-licenses/THIRD-PARTY-NOTICES.md` lists the native route libraries' upstream archives, where their projects publish them, and their SHA-256. The sources of the other copyleft components are listed with them below.",
    sourceLocation(commit, version),
    '',
    '## Electron',
    '',
    `Electron ${electron}, built from Chromium ${chrome}. Their notices are \`LICENSE.electron.txt\` and \`LICENSES.chromium.html\`, under electron.`,
    '',
    `Electron ships FFmpeg as a separate, replaceable library (\`${ffmpeg}\`), built from Chromium's copy of FFmpeg under LGPL-2.1-or-later (its notice is in \`LICENSES.chromium.html\`). Its source:`,
    '',
    `- Electron's build, with its FFmpeg patches: https://github.com/electron/electron/tree/v${electron} (\`DEPS\` and \`patches/ffmpeg/\`).`,
    `- Chromium ${chrome}, whose \`DEPS\` pins the FFmpeg revision: https://chromium.googlesource.com/chromium/src/+/refs/tags/${chrome}/DEPS`,
    '- FFmpeg as Chromium builds it: https://chromium.googlesource.com/chromium/third_party/ffmpeg',
    '',
    ...platform === 'win32' ? [
      "`d3dcompiler_47.dll` is Microsoft's Direct3D shader compiler, which Electron redistributes under the Windows SDK's redistribution terms; `LICENSES.chromium.html` does not list it.",
      '',
    ] : [],
  ];

  // The npm packages in app.asar.
  const packages = asarPackages(join(resources, 'app.asar'));
  lines.push('## npm packages in app.asar', '', row(['Package', 'Version', 'License', 'Source', 'License texts']), '|---|---|---|---|---|');
  for (const item of packages) {
    const directory = join(output, 'npm', `${item.name}@${item.version}`), names = [];
    await mkdir(directory, { recursive: true });
    for (const text of item.texts) {
      const name = text.split('/').at(-1);
      await writeFile(join(directory, name), extract(join(resources, 'app.asar'), text));
      names.push(`npm/${item.name}@${item.version}/${name}`);
    }
    const missing = manifest['npm-without-license-text'][`${item.name}@${item.version}`];
    if (names.length === 0 && missing && missing.license === item.license) {
      // A package that declares its license but includes no text: the
      // license's own text, and where the package says it comes from.
      const text = await readFile(join(thirdParty, missing.text), 'utf8');
      await writeFile(join(directory, 'LICENSE'), `${item.name} ${item.version}, by ${missing.author} (${missing.repository}), declares the ` +
        `${missing.license} license in its package.json but includes no license text. The ${missing.license} license:\n\n${text}`);
      names.push(`npm/${item.name}@${item.version}/LICENSE`);
    }
    lines.push(row([item.name, item.version, item.license, item.repository ?? `https://www.npmjs.com/package/${item.name}/v/${item.version}`,
      names.map(name => `\`${name}\``).join(', ')]));
  }
  lines.push('');

  // The components the packaging toolsets add on this platform.
  const components = manifest.components.filter(component => component.platforms.includes(platform));
  if (components.length) {
    lines.push('## Packaging components', '', row(['Component', 'Version', 'License', 'Files', 'Source', 'License texts']), '|---|---|---|---|---|---|');
    for (const component of components) {
      const names = [];
      for (const text of component.texts) {
        await mkdir(join(output, dirname(text)), { recursive: true });
        await copyFile(join(thirdParty, text), join(output, text));
        names.push(`\`${text}\``);
      }
      lines.push(row([component.name, component.version, component.license, component.files.map(file => `\`${file}\``).join(', '),
        component.source, names.join(', ') || 'none published']));
    }
    lines.push('');
  }
  const unknown = frameworks.filter(name => name !== 'Electron Framework.framework' && !components.some(component => component.files.includes(name)));
  if (unknown.length) throw new Error(`Frameworks without a notice in packaging/third-party/components.json: ${unknown.join(', ')}`);
  await writeFile(join(output, 'THIRD-PARTY-NOTICES.md'), lines.join('\n'));

  // This build's commit in the native notices.
  for (const name of ['THIRD-PARTY-NOTICES.md', 'NATIVE-RELINKING.md']) {
    const path = join(resources, 'native-licenses', name);
    let text;
    try { text = await readFile(path, 'utf8'); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (!text.includes(SOURCE_SENTENCE)) throw new Error(`${path} does not name the corresponding source`);
    await writeFile(path, text.replace(SOURCE_SENTENCE, sourceLocation(commit, version)));
  }
}

// electron-builder's afterPack hook.
export async function afterPack(context) {
  const { appOutDir, packager, electronPlatformName: platform } = context;
  const resources = packager.getResourcesDir(appOutDir);
  let frameworks = [];
  if (platform === 'darwin') frameworks = (await readdir(join(resources, '..', 'Frameworks'))).filter(name => name.endsWith('.framework'));
  const commit = packagedCommit();
  await writeDesktopNotices({ resources, platform, version: packager.appInfo.version, commit, frameworks });
  // The licenses screen links this commit as a numbered build's corresponding
  // source (apps/desktop/src/desktop-licenses.ts reads it).
  if (/^[0-9a-f]{40}$/.test(commit ?? '')) await writeFile(join(resources, 'source-commit'), commit + '\n');
}
