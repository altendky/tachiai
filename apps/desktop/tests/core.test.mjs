// The main process can load the shared Rust core's and data model's Node
// builds and call them with plain objects. Conformance vectors run in
// packages/core-web/tests.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { coreDirectory, loadCore, loadModel } from '../dist/core.js';

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');

test('the main process loads the shared core and gets plain results', () => {
  const core = loadCore();
  const context = {
    positionMs: 5000, durationMs: 10000, windowStartMs: null, defaultPositionMs: null,
    live: false, seekable: true, canSeekDefault: false, playingAd: false,
  };
  assert.deepEqual(core.planRelativeSeek(context, 1000), { kind: 'requested', targetMs: 6000 });
  assert.deepEqual(core.planAbsoluteSeek(context, 50000), { kind: 'clamped', targetMs: 10000 });
  assert.equal(core.contentTimeMs(context), null);
  assert.throws(() => core.planRelativeSeek(context, 0.5), TypeError);
});

test('a packaged app loads it from its archive, beside dist', () => {
  assert.equal(coreDirectory(true), join(desktop, 'core'));
  assert.equal(coreDirectory(false), join(desktop, '..', '..', 'build', 'core', 'node'));
});

test('the main process loads the data model, which throws named errors and frees its handles', () => {
  const model = loadModel();
  assert.deepEqual(model.parseAbemaLink('HTTPS://abema.tv/channels/news\n').resource, { kind: 'channel', identity: 'news', intent: { kind: 'channel' } });
  assert.throws(() => model.parseAbemaLink('https://@abema.tv/channels/news'), error => error.name === 'LinkError' && error.detail.kind === 'invalidInput');
  const route = model.admitRouteImport(new TextEncoder().encode('socks5://proxy.example.test:1080'), model.routeKinds());
  try { assert.equal(model.parsedRouteInfo(route).endpoint, 'proxy.example.test:1080'); } finally { route.free(); }
});

// electron-builder.yml places build/core/node at core/ inside app.asar. An
// archive laid out the same way, read by Electron's own asar support.
test('a packaged app loads the data model from inside its app archive', () => {
  // The real path, as Electron reports it (macOS's /var is /private/var).
  const staging = realpathSync.native(mkdtempSync(join(tmpdir(), 'tachiai-asar-')));
  try {
    const app = join(staging, 'app');
    mkdirSync(join(app, 'dist'), { recursive: true });
    cpSync(coreDirectory(false), join(app, 'core'), { recursive: true });
    cpSync(join(desktop, 'dist', 'core.js'), join(app, 'dist', 'core.js'));
    writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'tachiai-asar-check', type: 'module', main: 'dist/core.js' }));
    const asar = createRequire(createRequire(import.meta.url).resolve('electron-builder')).resolve('@electron/asar/bin/asar.js');
    const archive = join(staging, 'app.asar');
    // Packed by its own process, which ends only once the archive is written:
    // createPackage resolves before that, and the calls below block this
    // process, so the last files could be missing from the archive (#1601).
    const packed = spawnSync(process.execPath, [asar, 'pack', app, archive], { encoding: 'utf8' });
    assert.equal(packed.status, 0, packed.stderr);
    rmSync(app, { recursive: true });
    const script = `import(${JSON.stringify(pathToFileURL(join(archive, 'dist', 'core.js')).href)}).then(core => {
      const model = core.loadModel(core.coreDirectory(true));
      // A store given no loader reads the directory main names (#1918): the
      // repository build does not exist beside an installed app.
      core.useModelDirectory(core.coreDirectory(true));
      process.stdout.write(JSON.stringify([core.coreDirectory(true), model.parseTwitchInput('HTTPS://www.twitch.tv/videos/123\\t'),
        core.loadModel().parseTwitchInput('HTTPS://www.twitch.tv/videos/123\\t')]));
    }, error => { console.error(error); process.exit(1); });`;
    const electron = createRequire(import.meta.url)('electron');
    const result = spawnSync(electron, ['-e', script], { encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [join(archive, 'core'), { kind: 'videoId', id: '123' }, { kind: 'videoId', id: '123' }]);
  } finally { rmSync(staging, { recursive: true, force: true }); }
});
