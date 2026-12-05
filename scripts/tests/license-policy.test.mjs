// The license policy (#879): the SPDX expressions the attribution checks
// accept, the same in JavaScript (web and desktop) and in the Rust crate
// collector (Python), and how the web build finds a bundled module's package.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isLicenseFile, licenseAllowed, pendingReview, reviewedException } from '../license-policy.mjs';
import { bundledPackage } from '../../apps/web/scripts/bundle-notices.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const vectors = [
  ['MIT', true], ['MIT OR Apache-2.0', true], ['MIT/Apache-2.0', true], ['(MIT OR Apache-2.0) AND Unicode-3.0', true],
  ['Apache-2.0 WITH LLVM-exception', true], ['Apache-2.0 WITH Other-exception', false], ['GPL-3.0-only', false],
  ['GPL-3.0-only OR MIT', true], ['GPL-3.0-only AND MIT', false], ['LGPL-2.1-or-later', false], ['', false],
  ['MIT AND', false], ['(MIT', false], ['MIT OR', false], ['Unlicense OR MIT', true], ['BlueOak-1.0.0', true],
];

test('expressions are allowed when some choice uses only allowed licenses', () => {
  for (const [expression, expected] of vectors) assert.equal(licenseAllowed(expression), expected, expression);
});

test('LGPL is allowed only for separately replaceable files', () => {
  assert.equal(licenseAllowed('LGPL-2.1-or-later'), false);
  assert.equal(licenseAllowed('LGPL-2.1-or-later', 'separately-replaceable'), true);
  assert.equal(licenseAllowed('LGPL-3.0-or-later OR GPL-2.0-or-later', 'separately-replaceable'), true);
  assert.equal(licenseAllowed('GPL-2.0-or-later', 'separately-replaceable'), false);
});

test('reviewed exceptions are allowed without a report, and unknown references are not', () => {
  assert.equal(licenseAllowed('LicenseRef-none-stated'), true);
  assert.deepEqual(pendingReview('LicenseRef-none-stated'), []);
  assert.deepEqual(reviewedException('LicenseRef-freeware'), ['LicenseRef-freeware']);
  assert.deepEqual(reviewedException('MIT'), []);
  assert.equal(licenseAllowed('LicenseRef-unknown'), false);
});

test('the Rust crate collector applies the same rules', () => {
  const script = `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('collect', ${JSON.stringify(join(root, 'packages/core-ffi/collect-licenses.py'))})
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
allowed = set(json.load(open(${JSON.stringify(join(root, 'scripts/license-policy.json'))}))['anywhere'])
print(json.dumps([module.license_allowed(expression, allowed) for expression in json.loads(sys.argv[1])]))`;
  const results = JSON.parse(execFileSync('python3', ['-I', '-B', '-c', script, JSON.stringify(vectors.map(([expression]) => expression))], { encoding: 'utf8' }));
  assert.deepEqual(results, vectors.map(([, expected]) => expected));
});

test('license files are recognized by name', () => {
  for (const name of ['LICENSE', 'license.md', 'LICENCE-MIT', 'COPYING.txt', 'NOTICE', 'COPYRIGHT']) assert.ok(isLicenseFile(name), name);
  for (const name of ['README.md', 'package.json', 'index.js']) assert.ok(!isLicenseFile(name), name);
});

test('bundled modules map to the npm package they come from', () => {
  const web = join(root, 'apps/web');
  assert.equal(bundledPackage(join(web, 'src/app-main.ts'), { root: web }), undefined);
  assert.deepEqual(bundledPackage(join(web, 'node_modules/qrcode/lib/browser.js?commonjs-es-import'), { root: web }),
    { name: 'qrcode', directory: join(web, 'node_modules/qrcode') });
  assert.deepEqual(bundledPackage('/x/node_modules/@scope/name/dist/a.js', { root: web }), { name: '@scope/name', directory: '/x/node_modules/@scope/name' });
  assert.deepEqual(bundledPackage(join(web, 'node_modules/.cache/tachiai-shaka/shaka-player.compiled.js'), { root: web, derived: { '.cache/tachiai-shaka': 'shaka-player' } }),
    { name: 'shaka-player', directory: join(web, 'node_modules/shaka-player') });
  assert.throws(() => bundledPackage(join(web, 'node_modules/.cache/other/x.js'), { root: web }));
});
