// The AppImage without electron-builder's bundled system libraries (#879).
//
// electron-builder's AppImage toolset (appimage-12.0.1) copies six old
// Ubuntu libraries into every AppImage's usr/lib: libnotify, libappindicator
// and libgconf-2 (LGPL), libindicator (GPL-3) and libXss and libXtst (MIT),
// without their license texts or source. Electron doesn't link any of them
// (its executable needs none), and Tachiai uses neither notifications nor a
// tray icon, so the AppImage ships without them: this prepares a copy of the
// same verified toolset with empty library directories, and points
// electron-builder at it through its APPIMAGE_TOOLS_PATH override.
// scripts/check-desktop-attribution.mjs checks the AppImage has no usr/lib
// files, and scripts/tests/linux-packages.sh that it still starts.
import { cp, mkdir, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(desktop, 'package.json'));
const TOOLSET = 'appimage-12.0.1', ARCHIVE = 'appimage-12.0.1.7z';

export async function prepareAppImageTools(config, { output = join(desktop, 'build', 'appimage-tools') } = {}) {
  const version = config?.toolsets?.appimage;
  if (version != null && version !== '0.0.0') throw new Error(`packaging/appimage-tools.mjs prepares the 0.0.0 AppImage toolset, not ${version}`);
  const { downloadBuilderToolset } = require('app-builder-lib/out/util/electronGet.js');
  const { appimageChecksums } = require('app-builder-lib/out/toolsets/linux.js');
  const checksum = appimageChecksums['0.0.0']?.[ARCHIVE];
  if (!checksum) throw new Error(`electron-builder no longer pins ${ARCHIVE}; review packaging/appimage-tools.mjs`);
  const source = await downloadBuilderToolset({ releaseName: TOOLSET, filenameWithExt: ARCHIVE, checksums: { [ARCHIVE]: checksum } });
  await rm(output, { recursive: true, force: true });
  await mkdir(dirname(output), { recursive: true });
  await cp(source, output, { recursive: true, verbatimSymlinks: true });
  for (const entry of await readdir(join(output, 'lib'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    await rm(join(output, 'lib', entry.name), { recursive: true });
    await mkdir(join(output, 'lib', entry.name));
  }
  process.env.APPIMAGE_TOOLS_PATH = output;
  return output;
}
