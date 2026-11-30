import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pins, prepareAbemaAppRuntime } from '../../apps/web/scripts/prepare-abema-app-runtime.mjs';

const script = fileURLToPath(new URL('../../apps/web/scripts/prepare-abema-app-runtime.mjs', import.meta.url));
async function owned(run) {
  const base = join(tmpdir(), 'agents'); await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'abema-static-test-')), now = new Date().toISOString();
  await writeFile(join(root, 'owner.json'), JSON.stringify({ schema_version: 1, created_at: now, updated_at: now,
    purpose: 'Owned static ABEMA artifact preparation test', cleanup_state: 'in-use', owners: [{ claim_id: randomUUID(),
      tool: 'node:test', session_id: null, agent_id: null, cwd: process.cwd(), joined_at: now, last_used_at: now, released_at: null }],
    retained: [], worktrees: [], jobs: [] }));
  try { return await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test('optional preparation never downloads or claims availability without an explicit directory', () => {
  const skipped = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(skipped.status, 0); assert.equal(skipped.stderr, '');
  assert.deepEqual(JSON.parse(skipped.stdout), { outcome: 'SKIPPED', runtimePrepared: false });
  const refused = spawnSync(process.execPath, [script, '--fetch'], { encoding: 'utf8' });
  assert.equal(refused.status, 2); assert.equal(refused.stderr, '');
  assert.deepEqual(JSON.parse(refused.stdout), { outcome: 'REFUSED', runtimePrepared: false });
});

test('missing, corrupted, and symbolic-link inputs cannot publish a runtime', async () => owned(async root => {
  const source = join(root, 'source'), destination = join(root, 'public', 'abema-app-runtime'); await mkdir(source);
  await assert.rejects(prepareAbemaAppRuntime(source, destination));
  await writeFile(join(source, 'application.js'), 'owned-corruption');
  await assert.rejects(prepareAbemaAppRuntime(source, destination));
  await rm(join(source, 'application.js')); await symlink(script, join(source, 'application.js'));
  await assert.rejects(prepareAbemaAppRuntime(source, destination));
  const link = join(root, 'linked-source'); await symlink(source, link);
  await assert.rejects(prepareAbemaAppRuntime(link, destination));
  await assert.rejects(lstat(destination), { code: 'ENOENT' });
  assert.deepEqual((await readdir(root)).sort(), ['linked-source', 'owner.json', 'source']);
}));

test('explicit unchanged public pins publish atomically and never overwrite unknown output', {
  skip: !process.env.TACHIAI_ABEMA_PUBLIC_ASSETS && 'Explicit local public pins required; no download fallback',
}, async () => owned(async root => {
  const source = join(root, 'source'), destination = join(root, 'public', 'abema-app-runtime'); await mkdir(source);
  for (const [name] of pins) await copyFile(join(process.env.TACHIAI_ABEMA_PUBLIC_ASSETS, name), join(source, name));
  await mkdir(destination, { recursive: true });
  await assert.rejects(prepareAbemaAppRuntime(source, destination));
  assert.deepEqual(await readdir(destination), []); await rm(destination, { recursive: true });
  assert.equal(await prepareAbemaAppRuntime(source, destination), 'PREPARED');
  assert.equal(await prepareAbemaAppRuntime(source, destination), 'UNCHANGED');
  assert.deepEqual((await readdir(destination)).sort(), [...pins.map(pin => pin[0]), 'manifest.json'].sort());
  assert.deepEqual(JSON.parse(await readFile(join(destination, 'manifest.json'), 'utf8')),
    { schema: 1, pins: pins.map(([name, size, sha256]) => ({ name, size, sha256 })) });
  for (const [name] of pins) assert.deepEqual(await readFile(join(destination, name)), await readFile(join(source, name)));
  await writeFile(join(destination, 'foreign'), 'owned-sentinel');
  await assert.rejects(prepareAbemaAppRuntime(source, destination));
  assert.equal(await readFile(join(destination, 'foreign'), 'utf8'), 'owned-sentinel');
  assert.deepEqual(await readdir(dirname(destination)), ['abema-app-runtime']);
}));
