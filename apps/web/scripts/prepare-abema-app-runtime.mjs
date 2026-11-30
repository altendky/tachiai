// Static build input only. No network, provider response, account or algorithm.
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, mkdir, mkdtemp, writeFile, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const pins = [
  ['application.js', 1801875, '1fa2860d7ec94db123ce7e8f321b4de9b4663dd1733410757d4f1559bba35e73'],
  ['support.js', 326334, 'eefb65e83c3fb1f82af5ce599f154c6e422bd7d3dab2aaa19c3ac9b5425e8412'],
  ['legacy.js', 18618, 'aabc84d2af5da5ccd259fee7d28df295eb5e40f43d66e2b235db9d40b6747b41'],
  ['utilities.js', 186525, '24ec3275b74ebc9bca669255a121bb182944a6b5466ae21ba312752cf7d04da8'],
  ['dash.js', 617926, '988f8bc1a196ae74faf5c9650ddce0d1104c4816a663e9ab534c6b2a1c87cab8'],
];
export const manifest = JSON.stringify({ schema: 1, pins: pins.map(([name, size, sha256]) => ({ name, size, sha256 })) }) + '\n';
const target = resolve(dirname(fileURLToPath(import.meta.url)), '../build/public/abema-app-runtime');
async function verified(directory, exact = false) {
  const root = await lstat(directory);
  if (!root.isDirectory() || root.isSymbolicLink()) throw Error();
  if (exact) {
    if ((await readdir(directory)).sort().join(',') !== [...pins.map(pin => pin[0]), 'manifest.json'].sort().join(',')) throw Error();
    const metadata = await lstat(join(directory, 'manifest.json'));
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size !== Buffer.byteLength(manifest) ||
      await readFile(join(directory, 'manifest.json'), 'utf8') !== manifest) throw Error();
  }
  const bytes = new Map();
  for (const [name, size, digest] of pins) {
    const file = join(directory, name), metadata = await lstat(file);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size !== size) throw Error();
    const value = await readFile(file);
    if (value.length !== size || createHash('sha256').update(value).digest('hex') !== digest) throw Error();
    bytes.set(name, value);
  }
  return bytes;
}
export async function prepareAbemaAppRuntime(source, destination = target) {
  const bytes = await verified(resolve(source));
  let exists = true;
  try { await lstat(destination); } catch (error) { if (error.code !== 'ENOENT') throw Error(); exists = false; }
  if (exists) { await verified(destination, true); return 'UNCHANGED'; }
  await mkdir(dirname(destination), { recursive: true });
  const staging = await mkdtemp(join(dirname(destination), '.abema-app-runtime-'));
  try {
    for (const [name, value] of bytes) await writeFile(join(staging, name), value, { flag: 'wx', mode: 0o444 });
    await writeFile(join(staging, 'manifest.json'), manifest, { flag: 'wx', mode: 0o444 });
    await verified(staging, true); await rename(staging, destination); return 'PREPARED';
  } finally { await rm(staging, { recursive: true, force: true }); }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (!args.length) process.stdout.write('{"outcome":"SKIPPED","runtimePrepared":false}\n');
  else if (args.length !== 2 || args[0] !== '--from') {
    process.stdout.write('{"outcome":"REFUSED","runtimePrepared":false}\n'); process.exitCode = 2;
  } else prepareAbemaAppRuntime(args[1]).then(outcome => process.stdout.write(JSON.stringify({ outcome, runtimePrepared: true, pins: 5 }) + '\n'), () => {
    process.stdout.write('{"outcome":"REFUSED","runtimePrepared":false}\n'); process.exitCode = 1;
  });
}
