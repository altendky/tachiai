// The deb and rpm install and removal scripts (#873) are electron-builder's
// own templates with Tachiai's additions. When electron-builder changes its
// templates, these fail until packaging/ is brought up to date.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');
const templates = join(dirname(createRequire(import.meta.url).resolve('app-builder-lib/package.json')), 'templates', 'linux');
const stock = async name => (await readFile(join(templates, name), 'utf8')).replace(/^#!\/bin\/bash\n/, '').trim();
const ours = name => readFile(join(desktop, 'packaging', name), 'utf8');

test('the install script is electron-builder\'s, then the repository subscription', async () => {
  const [script, original] = await Promise.all([ours('after-install.tpl'), stock('after-install.tpl')]);
  assert.ok(script.startsWith('#!/bin/bash\n'));
  assert.ok(script.includes(original), 'electron-builder\'s after-install.tpl changed');
  assert.ok(original.includes('apparmor_parser --replace'), 'the stock script no longer installs the AppArmor profile');
  assert.ok(script.indexOf(original) < script.indexOf('package-repository'));
});

test('the removal script is electron-builder\'s behind an upgrade guard, then removes the subscription', async () => {
  const [script, original] = await Promise.all([ours('after-remove.tpl'), stock('after-remove.tpl')]);
  assert.ok(script.startsWith('#!/bin/bash\n'));
  assert.ok(script.includes(original), 'electron-builder\'s after-remove.tpl changed');
  const guard = script.indexOf('case "$1" in');
  assert.ok(guard >= 0 && guard < script.indexOf(original));
  assert.ok(script.indexOf(original) < script.indexOf('/etc/apt/sources.list.d/'));
});

test('deb and rpm both use these scripts and ship the repository key and address', async () => {
  const config = await readFile(join(desktop, 'electron-builder.yml'), 'utf8');
  for (const target of ['deb', 'rpm'])
    assert.match(config, new RegExp(`\\n${target}:\\n  afterInstall: packaging/after-install\\.tpl\\n  afterRemove: packaging/after-remove\\.tpl\\n`));
  assert.match(config, /- from: packaging\/package-repository\n {6}to: package-repository\n/);
  assert.equal(await readFile(join(desktop, 'packaging', 'package-repository', 'url'), 'utf8'), 'https://altendky.github.io/tachiai\n');
});

test('every desktop package and the Linux window use the 1024 px Tachiai icon (#878)', async () => {
  const config = await readFile(join(desktop, 'electron-builder.yml'), 'utf8');
  assert.match(config, /\nicon: packaging\/icon\.png\n/);
  assert.match(config, /- from: packaging\/icon\.png\n {6}to: icon\.png\n/);
  const png = await readFile(join(desktop, 'packaging', 'icon.png'));
  assert.equal(png.subarray(1, 4).toString('latin1'), 'PNG');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1024, 1024]);
  // Linux installs a set at the hicolor theme's sizes, which has no 1024 px size.
  assert.match(config, /\nlinux:\n(?: {2}#.*\n)* {2}icon: packaging\/linux-icons\n/);
  for (const size of [16, 24, 32, 48, 64, 128, 256, 512]) {
    const icon = await readFile(join(desktop, 'packaging', 'linux-icons', `${size}x${size}.png`));
    assert.deepEqual([icon.readUInt32BE(16), icon.readUInt32BE(20)], [size, size], `${size} px`);
  }
});
