// Files that the deb and rpm install outside /opt/Tachiai (#880), written
// into build/linux-metadata/ for each Linux build. electron-builder.yml runs
// this as its beforePack hook, so the AppStream release always names the
// version that build packages, including CI's -c.extraMetadata.version, and
// the deb and rpm `fpm` options install the files:
//
// - net.fstab.tachiai.metainfo.xml: the AppStream metadata, from the template
//   beside this file, with the package version and date.
// - copyright: Tachiai's own license as a machine-readable Debian copyright
//   file, with both license texts from the repository root.
//
// A --prepackaged build skips beforePack and packages the files already
// there; `node packaging/linux-metadata.mjs <version>` writes them for it.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareAppImageTools } from './appimage-tools.mjs';

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');
const repository = join(desktop, '..', '..');
export const outputDirectory = join(desktop, 'build', 'linux-metadata');

// electron-builder's deb and rpm version (LinuxTargetHelper.getSanitizedVersion):
// 0.1.0-pre.N becomes 0.1.0~pre.N, which sorts before 0.1.0.
export const packageVersion = version => version.replace(/-/g, '~');

// The release date: SOURCE_DATE_EPOCH when a reproducible build sets it.
export function releaseDate(environment = process.env) {
  const epoch = environment.SOURCE_DATE_EPOCH;
  return (epoch ? new Date(Number(epoch) * 1000) : new Date()).toISOString().slice(0, 10);
}

export function metainfo(template, version, date) {
  if (!/^[0-9A-Za-z.~+]+$/.test(version)) throw new Error(`unexpected package version ${version}`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`unexpected release date ${date}`);
  return template.replace('@VERSION@', version).replace('@DATE@', date);
}

// A license text as a Debian control field continuation: each line indented
// by one space, and blank lines as " .".
const continuation = text => text.trimEnd().split('\n').map(line => line.trim() === '' ? ' .' : ` ${line.trimEnd()}`).join('\n');

export function debianCopyright(mit, apache) {
  return `Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/
Upstream-Name: Tachiai
Upstream-Contact: https://github.com/altendky/tachiai/issues
Source: https://github.com/altendky/tachiai
Comment: This file states Tachiai's own license. The package also bundles
 third-party components, such as Electron and Chromium, the libraries of the
 web interface, and the native route sidecar with its OpenConnect and OpenVPN
 libraries. Their license notices are installed under /opt/Tachiai, in
 LICENSE.electron.txt, LICENSES.chromium.html, resources/web/licenses/ and
 resources/native-licenses/; this file does not list them.

Files: *
Copyright: 2026 Tachiai contributors
License: MIT or Apache-2.0

License: MIT
${continuation(mit)}

License: Apache-2.0
${continuation(apache)}
`;
}

export async function writeLinuxMetadata(version, { date = releaseDate(), output = outputDirectory } = {}) {
  const [template, mit, apache] = await Promise.all([
    readFile(join(desktop, 'packaging', 'net.fstab.tachiai.metainfo.xml.in'), 'utf8'),
    readFile(join(repository, 'LICENSE-MIT'), 'utf8'),
    readFile(join(repository, 'LICENSE-APACHE'), 'utf8'),
  ]);
  await mkdir(output, { recursive: true });
  await Promise.all([
    writeFile(join(output, 'net.fstab.tachiai.metainfo.xml'), metainfo(template, packageVersion(version), date)),
    writeFile(join(output, 'copyright'), debianCopyright(mit, apache)),
  ]);
}

// electron-builder's beforePack hook. electron-builder finds the hook, and fpm
// the `fpm` options' paths, from the working directory, so builds run from
// apps/desktop, as npm run dist, CI and scripts/tests/linux-packages.sh do.
// It also prepares the AppImage toolset without bundled system libraries
// (packaging/appimage-tools.mjs), which the AppImage target uses after packing.
export async function beforePack(context) {
  if (context.electronPlatformName !== 'linux') return;
  await writeLinuxMetadata(context.packager.appInfo.version);
  await prepareAppImageTools(context.packager.config);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) {
    console.error('usage: node packaging/linux-metadata.mjs <version>');
    process.exit(2);
  }
  writeLinuxMetadata(process.argv[2]).catch(error => {
    console.error(error);
    process.exit(1);
  });
}
