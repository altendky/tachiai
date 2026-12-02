import { cpSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative, resolve, sep } from 'node:path';

// Browser QR generation uses only the qrcode core and dijkstrajs. No remote
// QR image service sees a provider activation code.
const app = fileURLToPath(new URL('..', import.meta.url));
const licenses = resolve(app, 'build/public/licenses');
for (const [dependency, license] of [['qrcode', 'license'], ['dijkstrajs', 'LICENSE.md']]) {
  const target = resolve(licenses, dependency); mkdirSync(target, { recursive: true });
  cpSync(resolve(app, 'node_modules', dependency, license), resolve(target, 'LICENSE'));
}

// The Open-source licenses screen (#879) lists exactly the notice files this
// build ships, from this index rather than a hand-kept list.
const INDEX = 'index.json';
const walk = (directory) => readdirSync(directory, { withFileTypes: true })
  .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  .flatMap(entry => entry.isDirectory() ? walk(join(directory, entry.name))
    : entry.isFile() ? [relative(licenses, join(directory, entry.name)).split(sep).join('/')] : []);
const files = walk(licenses).filter(path => path !== INDEX);
for (const required of ['tachiai-core-licenses/tachiai/LICENSE-MIT', 'tachiai-core-licenses/tachiai/LICENSE-APACHE']) {
  if (!files.includes(required)) throw new Error(`Missing ${required}; run npm run prepare:assets first.`);
}
writeFileSync(resolve(licenses, INDEX), JSON.stringify({ files }) + '\n');
