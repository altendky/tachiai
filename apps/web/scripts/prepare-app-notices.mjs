import { cpSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

// Browser QR generation uses only the qrcode core and dijkstrajs. No remote
// QR image service sees a provider activation code.
const app = fileURLToPath(new URL('..', import.meta.url));
for (const [dependency, license] of [['qrcode', 'license'], ['dijkstrajs', 'LICENSE.md']]) {
  const target = resolve(app, 'build/public/licenses', dependency); mkdirSync(target, { recursive: true });
  cpSync(resolve(app, 'node_modules', dependency, license), resolve(target, 'LICENSE'));
}
