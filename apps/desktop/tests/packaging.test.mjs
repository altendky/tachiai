// The deb and rpm install and removal scripts (#873) are electron-builder's
// own templates with Tachiai's additions. When electron-builder changes its
// templates, these fail until packaging/ is brought up to date.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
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

// Software centres (#880): AppStream metadata, the synopsis and Tachiai's
// license in the deb and rpm. scripts/tests/linux-packages.sh checks the
// built packages.
const yaml = createRequire(join(templates, '..', '..', 'package.json'))('js-yaml');
const builderConfig = async () => yaml.load(await readFile(join(desktop, 'electron-builder.yml'), 'utf8'));
const words = text => text.replace(/\s+/g, ' ').trim();
const metainfoTemplate = () => readFile(join(desktop, 'packaging', 'net.fstab.tachiai.metainfo.xml.in'), 'utf8');

test('Linux uses the synopsis for the desktop entry and summary, and a longer package description (#880)', async () => {
  const config = await builderConfig();
  const synopsis = 'Play live or replay streams together, with adjustable timing';
  assert.equal(config.linux.synopsis, synopsis);
  // electron-builder writes the Linux description as the desktop entry's Comment.
  assert.equal(config.linux.description, synopsis);
  assert.equal(JSON.parse(await readFile(join(desktop, 'package.json'), 'utf8')).description, 'Tachiai desktop application', 'Windows and macOS keep package.json\'s description');
  const template = await metainfoTemplate();
  assert.equal(template.match(/<summary>(.*)<\/summary>/)[1], synopsis);
  const appstream = words([...template.matchAll(/<p>([\s\S]*?)<\/p>/g)].map(match => match[1]).join(' '));
  const description = target => {
    const fpm = config[target].fpm;
    return fpm[fpm.indexOf('--description') + 1];
  };
  const [first, ...rest] = description('deb').split('\n');
  assert.equal(first, synopsis, 'the deb description starts with the synopsis');
  assert.equal(words(rest.join(' ')), appstream);
  assert.equal(words(description('rpm')), appstream);
  assert.ok(!description('rpm').includes('\n\n'), 'fpm turns a blank line in the rpm description into " ."');
});

test('the deb and rpm install the AppStream metadata and Tachiai\'s license outside /opt (#880)', async () => {
  const config = await builderConfig();
  assert.equal(config.beforePack, './packaging/linux-metadata.mjs');
  const metainfo = 'build/linux-metadata/net.fstab.tachiai.metainfo.xml=/usr/share/metainfo/net.fstab.tachiai.metainfo.xml';
  const expected = {
    deb: [metainfo, 'build/linux-metadata/copyright=/usr/share/doc/tachiai/copyright'],
    rpm: [metainfo, '../../LICENSE-MIT=/usr/share/licenses/tachiai/LICENSE-MIT', '../../LICENSE-APACHE=/usr/share/licenses/tachiai/LICENSE-APACHE'],
  };
  for (const [target, files] of Object.entries(expected)) {
    const fpm = config[target].fpm;
    const firstFile = fpm.findIndex(argument => argument.includes('='));
    // fpm reads options only before the first path.
    assert.deepEqual(fpm.slice(firstFile), files, target);
    for (const file of files) {
      const source = file.split('=')[0];
      if (source.startsWith('../')) await readFile(join(desktop, source));
    }
  }
  assert.deepEqual(config.rpm.fpm.slice(config.rpm.fpm.indexOf('--directories'), config.rpm.fpm.indexOf('--directories') + 2), ['--directories', '/usr/share/licenses/tachiai']);
  // The launchable is the desktop entry electron-builder installs.
  assert.equal(config.extraMetadata.desktopName, 'tachiai.desktop');
  assert.equal(config.linux.syncDesktopName, true);
  assert.match(await metainfoTemplate(), /<launchable type="desktop-id">tachiai\.desktop<\/launchable>/);
  assert.match(await metainfoTemplate(), new RegExp(`<category>${config.linux.category}</category>`));
});

test('the Linux metadata names the package version and both license texts (#880)', async t => {
  const { beforePack, writeLinuxMetadata } = await import('../packaging/linux-metadata.mjs');
  const output = await mkdtemp(join(tmpdir(), 'tachiai-linux-metadata-'));
  t.after(() => rm(output, { recursive: true, force: true }));
  await writeLinuxMetadata('0.1.0-pre.42', { date: '2026-12-01', output });
  const metainfo = await readFile(join(output, 'net.fstab.tachiai.metainfo.xml'), 'utf8');
  assert.deepEqual([...metainfo.matchAll(/<release ([^>]*)\/>/g)].map(match => match[1]), ['version="0.1.0~pre.42" date="2026-12-01"']);
  assert.doesNotMatch(metainfo, /@[A-Z]+@/);
  assert.match(metainfo, /<project_license>MIT OR Apache-2\.0<\/project_license>/);

  const copyright = await readFile(join(output, 'copyright'), 'utf8');
  assert.ok(copyright.startsWith('Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/\n'));
  const paragraphs = copyright.trimEnd().split('\n\n').map(paragraph => paragraph.split('\n'));
  assert.deepEqual(paragraphs[1], ['Files: *', 'Copyright: 2026 Tachiai contributors', 'License: MIT or Apache-2.0']);
  for (const [name, file] of [['MIT', 'LICENSE-MIT'], ['Apache-2.0', 'LICENSE-APACHE']]) {
    const paragraph = paragraphs.find(lines => lines[0] === `License: ${name}`);
    const text = paragraph.slice(1).map(line => line === ' .' ? '' : line.replace(/^ /, '')).join('\n') + '\n';
    assert.equal(text, await readFile(join(desktop, '..', '..', file), 'utf8'), name);
  }

  // Other platforms' builds write nothing (and have no Linux packager to read).
  await beforePack({ electronPlatformName: 'darwin' });

  const validator = spawnSync('appstreamcli', ['validate', '--no-net', join(output, 'net.fstab.tachiai.metainfo.xml')], { encoding: 'utf8' });
  if (validator.error) t.skip('appstreamcli is not installed');
  else assert.equal(validator.status, 0, validator.stdout + validator.stderr);
});

test('the native notices name this build\'s release as its corresponding source (#879)', async () => {
  const { nativeTarget, sourceLocation, SOURCE_SENTENCE } = await import('../packaging/desktop-notices.mjs');
  assert.equal(nativeTarget('linux', 'x64'), 'linux-x86_64');
  assert.equal(nativeTarget('darwin', 'arm64'), 'darwin-arm64');
  assert.equal(nativeTarget('win32', 'x64'), 'windows-x86_64');
  assert.match(sourceLocation('0.1.0-pre.1400', 'linux-x86_64'),
    /https:\/\/github\.com\/altendky\/tachiai\/releases\/download\/prerelease-1400\/tachiai-linux-x86_64-native-source\.tar\.xz/);
  assert.doesNotMatch(sourceLocation('0.1.0', 'linux-x86_64'), /releases\//);
  // The generator and the relinking notes carry the sentence each build replaces.
  const generator = await readFile(join(desktop, '..', '..', 'scripts', 'desktop-native-notices.py'), 'utf8');
  assert.ok(generator.replace(/"\s*\n\s*"/g, '').includes(SOURCE_SENTENCE));
  assert.ok((await ours('../NATIVE-RELINKING.md')).includes(SOURCE_SENTENCE));
});

test('every packaging component has its texts and a license the policy knows (#879)', async () => {
  const { licenseAllowed } = await import('../../../scripts/license-policy.mjs');
  const { components, 'npm-without-license-text': missing } = JSON.parse(await ours('third-party/components.json'));
  for (const component of components) {
    assert.ok(licenseAllowed(component.license, 'separately-replaceable'), component.id);
    for (const text of component.texts) await readFile(join(desktop, 'packaging', 'third-party', text));
  }
  for (const item of Object.values(missing)) await readFile(join(desktop, 'packaging', 'third-party', item.text));
});

test('electron-builder writes the notices after packing every platform (#879)', async () => {
  const config = await ours('../electron-builder.yml');
  assert.match(config, /^afterPack: \.\/packaging\/desktop-notices\.mjs$/m);
  assert.match(config, /^beforePack: \.\/packaging\/linux-metadata\.mjs$/m);
});
