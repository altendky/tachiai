// The local inspection build (#1207): only an unpackaged run may turn on
// remote debugging, and packaged builds keep their fuses.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { INSPECT_PORT_VARIABLE, inspectionPort } from '../dist/inspection.js';

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');

test('a packaged build ignores the inspection switch', () => {
  for (const value of ['9222', '1024', '65535', 'nonsense', '0', '']) assert.equal(inspectionPort(true, { [INSPECT_PORT_VARIABLE]: value }), undefined, value);
  assert.equal(inspectionPort(true, {}), undefined);
});

test('an unpackaged run inspects only when asked, on a valid port', () => {
  assert.equal(inspectionPort(false, {}), undefined);
  assert.equal(inspectionPort(false, { [INSPECT_PORT_VARIABLE]: '' }), undefined);
  assert.equal(inspectionPort(false, { [INSPECT_PORT_VARIABLE]: '9222' }), 9222);
  assert.equal(inspectionPort(false, { [INSPECT_PORT_VARIABLE]: '65535' }), 65535);
  for (const value of ['0', '80', '1023', '65536', '09222', '9222 ', '9e3', '-1', '0x2406', 'yes'])
    assert.throws(() => inspectionPort(false, { [INSPECT_PORT_VARIABLE]: value }), RangeError, value);
});

test('main turns on remote debugging only through the inspection switch, and keeps the sandbox', async () => {
  const main = await readFile(join(desktop, 'src', 'main.ts'), 'utf8');
  assert.match(main, /const inspectPort = inspectionPort\(app\.isPackaged, process\.env\);\n/);
  const code = main.split('\n').filter(line => line.includes('remote-debugging') && !/^\s*\/\//.test(line));
  assert.deepEqual(code,
    ['if (inspectPort !== undefined) app.commandLine.appendSwitch(\'remote-debugging-port\', String(inspectPort));']);
  assert.match(main, /const sandboxRefused = \(app\.isPackaged \|\| inspectPort !== undefined\) && \(/);
});

test('packaged builds keep their fuses and leave the inspection scripts out', async () => {
  const config = await readFile(join(desktop, 'electron-builder.yml'), 'utf8');
  assert.match(config, /\nelectronFuses:\n {2}runAsNode: false\n {2}enableCookieEncryption: true\n {2}enableNodeOptionsEnvironmentVariable: false\n {2}enableNodeCliInspectArguments: false\n {2}enableEmbeddedAsarIntegrityValidation: true\n {2}onlyLoadAppFromAsar: true\n/);
  assert.match(config, /\nfiles:\n {2}- dist\/\*\*\n {2}- package\.json\n/);
});
