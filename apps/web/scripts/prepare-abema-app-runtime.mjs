// Static build input only. No network, provider response, account or algorithm.
import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, mkdir, mkdtemp, writeFile, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const pins = [
  ['application.js', 1801458, 'd342d230d1f24a90a576597b673990a412a94bb5465cfa9b7567a9dc04e85b81'],
  ['support.js', 326667, '4dc7e3f6d08af278d1b7077d79c3bf5a381e5ff6934189a7d8b0f1219e8190cf'],
  ['legacy.js', 18786, '8e973ee101b83fb13d6a20d5be53b9c9d7642a522547c7069acf4bac00e28a5d'],
  ['utilities.js', 187143, '0187e58193b73f6e261f8ca799c7d75d76b4138813e17b1d57c4d8a6919bc466'],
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
