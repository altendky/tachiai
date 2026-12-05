// The notices of every npm package the production build bundles (#879),
// found from the build itself: the modules each output chunk contains. The
// plugin copies each package's license and notice files into
// licenses/<package>/ in the output, unless scripts/prepare-assets.mjs
// already retained a fuller set there (Shaka Player), and lists them in
// licenses/index.json, which the Open-source licenses screen reads. The build
// fails if a bundled package has no license text, or declares a license that
// scripts/license-policy.json does not allow.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { isLicenseFile, licenseAllowed } from '../../../scripts/license-policy.mjs';

const INDEX = 'index.json';

// The package directory and name a bundled module id belongs to, or
// undefined for the application's own modules. Bundler helpers are virtual
// modules (\0vite/…, \0rolldown/…) whose code comes from those packages.
export function bundledPackage(id, { root, derived = {} }) {
  const path = id.replace(/^\0/, '').replace(/\?.*$/, '');
  const virtual = /^(vite|rolldown)\//.exec(path);
  if (virtual) return { name: virtual[1], directory: dirname(createRequire(join(root, 'package.json')).resolve(virtual[1] + '/package.json')) };
  const marker = path.lastIndexOf('/node_modules/');
  if (marker < 0) return undefined;
  const after = path.slice(marker + '/node_modules/'.length).split('/');
  const local = after[0].startsWith('@') || after[0] === '.cache' ? after.slice(0, 2).join('/') : after[0];
  // A copy the build derives from a package (the logger-free Shaka Player).
  if (derived[local]) return bundledPackage(join(root, 'node_modules', derived[local], 'package.json'), { root });
  if (local.startsWith('.')) throw new Error(`Bundled module ${path} comes from no known package`);
  return { name: local, directory: path.slice(0, marker) + '/node_modules/' + local };
}

const walk = (directory, base = directory) => readdirSync(directory, { withFileTypes: true })
  .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  .flatMap(entry => entry.isDirectory() ? walk(join(directory, entry.name), base)
    : entry.isFile() ? [relative(base, join(directory, entry.name)).split(sep).join('/')] : []);

export function bundleNotices({ root, derived = {} }) {
  let packages = new Map(), outDir;
  return {
    name: 'tachiai-bundle-notices',
    apply: 'build',
    configResolved(config) { outDir = resolve(config.root, config.build.outDir); },
    generateBundle(_, bundle) {
      packages = new Map();
      for (const item of Object.values(bundle)) {
        if (item.type !== 'chunk') continue;
        for (const id of item.moduleIds ?? Object.keys(item.modules)) {
          const found = bundledPackage(id, { root, derived });
          if (found && !packages.has(found.name)) packages.set(found.name, found);
        }
      }
    },
    // After the public directory, with the notices prepare-assets retained,
    // is in the output.
    writeBundle() {
      const licenses = join(outDir, 'licenses'), problems = [];
      for (const { name, directory } of [...packages.values()].sort((a, b) => a.name < b.name ? -1 : 1)) {
        const metadata = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
        const declared = typeof metadata.license === 'string' ? metadata.license : metadata.license?.type;
        if (!licenseAllowed(declared)) problems.push(`${name} ${metadata.version} declares ${JSON.stringify(declared)}, which scripts/license-policy.json does not allow`);
        const target = join(licenses, name);
        if (existsSync(target)) continue;
        const texts = readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isFile() && isLicenseFile(entry.name)).map(entry => entry.name);
        if (texts.length === 0) { problems.push(`${name} ${metadata.version} ships no license text`); continue; }
        mkdirSync(target, { recursive: true });
        for (const text of texts) cpSync(join(directory, text), join(target, text));
      }
      if (problems.length) throw new Error('Bundled packages need attribution (#879):\n' + problems.join('\n'));
      writeFileSync(join(licenses, INDEX), JSON.stringify({ files: walk(licenses).filter(path => path !== INDEX) }) + '\n');
    },
  };
}
