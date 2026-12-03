// The viewer's keep-awake (#975): one display sleep blocker per app window,
// asked for only by the app's top frame, and let go when the window's page is
// replaced, its renderer is gone or the window is destroyed. Linux and Windows
// have no application menu; macOS keeps only its standard app, Edit and Window menus.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { applicationMenuTemplate, devToolsShortcut } from '../dist/app-menu.js';
import { APP_ENTRY } from '../dist/policy.js';
import { KEEP_AWAKE_CHANNELS, KeepAwake, installKeepAwakeIpc } from '../dist/keep-awake-ipc.js';

const frame = (url, top = true, ids = [1, 1]) => ({ url, origin: new URL(url).protocol === 'tachiai:' ? `tachiai://${new URL(url).host}` : new URL(url).origin,
  parent: top ? null : {}, processId: ids[0], routingId: ids[1] });

class Contents extends EventEmitter {
  destroyed = false;
  mainFrame = { processId: 1, routingId: 1 };
  isDestroyed() { return this.destroyed; }
  destroy() { this.destroyed = true; this.emit('destroyed'); }
}

function blocker() {
  let next = 0;
  const started = new Set(), stopped = [];
  return { started, stopped, start(type) { assert.equal(type, 'prevent-display-sleep'); started.add(++next); return next; },
    stop(id) { assert.ok(started.delete(id), `stops a started blocker ${id}`); stopped.push(id); } };
}

test('the keep-awake bridge answers only the app window top frame, with one boolean', async () => {
  const sender = new Contents(), windows = new Set([sender]), power = blocker();
  const handlers = new Map();
  installKeepAwakeIpc({ handle: (channel, handler) => handlers.set(channel, handler) }, windows, new KeepAwake(power));
  assert.deepEqual([...handlers.keys()], Object.values(KEEP_AWAKE_CHANNELS));
  const set = handlers.get(KEEP_AWAKE_CHANNELS.set), app = { sender, senderFrame: frame(APP_ENTRY) };
  for (const [event, ...args] of [
    [{ sender, senderFrame: frame('tachiai://abema/harness/abema-app-player.html', false, [2, 5]) }, true],
    [{ sender, senderFrame: frame(APP_ENTRY, false, [1, 2]) }, true],
    [{ sender, senderFrame: frame('tachiai://app/harness/index.html') }, true],
    [{ sender, senderFrame: null }, true],
    [{ sender: new Contents(), senderFrame: frame(APP_ENTRY) }, true],
    [app],
    [app, true, true],
    [app, 'true'],
    [app, 1],
    [app, null],
  ]) assert.throws(() => set(event, ...args), /Refused/);
  assert.equal(power.started.size, 0);
  assert.deepEqual(set(app, true), { ok: true });
  assert.deepEqual(set(app, true), { ok: true });
  assert.deepEqual([...power.started], [1]);
  assert.deepEqual(set(app, false), { ok: true });
  assert.deepEqual(set(app, false), { ok: true });
  assert.deepEqual(power.stopped, [1]);
  assert.equal(power.started.size, 0);
});

test('a held blocker ends on navigation, a gone renderer and a destroyed window, never in-page history', () => {
  const power = blocker(), keepAwake = new KeepAwake(power);
  for (const end of ['did-navigate', 'render-process-gone', 'destroyed']) {
    const window = new Contents();
    keepAwake.set(window, true);
    window.emit('did-navigate-in-page');
    assert.equal(keepAwake.holding, 1, end);
    if (end === 'destroyed') window.destroy(); else window.emit(end);
    assert.equal(keepAwake.holding, 0, end);
    assert.equal(power.started.size, 0, end);
    // A renderer that comes back may ask again; a destroyed window never holds one.
    keepAwake.set(window, true);
    assert.equal(keepAwake.holding, end === 'destroyed' ? 0 : 1, end);
    keepAwake.set(window, false);
  }
  const a = new Contents(), b = new Contents();
  keepAwake.set(a, true); keepAwake.set(b, true);
  assert.equal(power.started.size, 2);
  a.emit('did-navigate');
  assert.equal(power.started.size, 1);
  assert.equal(keepAwake.holding, 1);
  // Listeners are added once per window.
  keepAwake.set(b, false); keepAwake.set(b, true); keepAwake.set(b, false); keepAwake.set(b, true);
  assert.equal(b.listenerCount('did-navigate'), 1);
});

test('Linux and Windows have no application menu; macOS only its app, Edit and Window menus', () => {
  assert.equal(applicationMenuTemplate('linux'), null);
  assert.equal(applicationMenuTemplate('win32'), null);
  assert.deepEqual(applicationMenuTemplate('darwin'), [{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]);
});

test('unpackaged runs keep the default menu\'s DevTools shortcut', () => {
  const key = (extra) => ({ type: 'keyDown', code: 'KeyI', control: false, meta: false, alt: false, shift: false, ...extra });
  assert.equal(devToolsShortcut(key({ control: true, shift: true }), 'linux'), true);
  assert.equal(devToolsShortcut(key({ control: true, shift: true }), 'win32'), true);
  assert.equal(devToolsShortcut(key({ meta: true, alt: true }), 'darwin'), true);
  assert.equal(devToolsShortcut(key({ control: true, shift: true, type: 'keyUp' }), 'linux'), false);
  assert.equal(devToolsShortcut(key({ control: true }), 'linux'), false);
  assert.equal(devToolsShortcut(key({ control: true, shift: true }), 'darwin'), false);
  assert.equal(devToolsShortcut(key({ meta: true, alt: true }), 'linux'), false);
  assert.equal(devToolsShortcut(key({ control: true, shift: true, code: 'KeyJ' }), 'linux'), false);
});
