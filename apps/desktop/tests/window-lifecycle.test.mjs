// The app window's shown state, which the page's foreground follows (#1249):
// hidden or minimized is not shown, as Android's activity in the background.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { APP_ENTRY } from '../dist/policy.js';
import { WINDOW_CHANNELS, WindowShown, installWindowIpc } from '../dist/window-lifecycle.js';

class FakeWindow extends EventEmitter {
  visible = false; minimized = false; destroyed = false;
  // As Electron's: a destroyed window's state can no longer be read.
  alive() { if (this.destroyed) throw new TypeError('Object has been destroyed'); }
  isVisible() { this.alive(); return this.visible; }
  isMinimized() { this.alive(); return this.minimized; }
  isDestroyed() { return this.destroyed; }
  set(visible, minimized, event) { this.visible = visible; this.minimized = minimized; this.emit(event); }
}

test('a hidden or minimized window is not shown; one not yet shown counts as shown', () => {
  const window = new FakeWindow(), changes = [];
  const shown = new WindowShown(window, value => changes.push(value));
  assert.equal(shown.shown(), true);
  window.set(true, false, 'show');
  window.set(true, true, 'minimize');
  assert.equal(shown.shown(), false);
  window.set(true, false, 'restore');
  window.set(false, false, 'hide');
  window.set(true, false, 'show');
  window.set(true, false, 'show');
  assert.deepEqual(changes, [false, true, false, true]);
});

test('on macOS a covered window stays shown; only minimizing or hiding the app is not shown', () => {
  // Electron's isVisible and show/hide events there follow occlusion.
  const window = new FakeWindow(), changes = [];
  let hidden = false;
  const shown = new WindowShown(window, value => changes.push(value), { isHidden: () => hidden, subscribe: () => () => {} });
  assert.equal(shown.shown(), true);
  window.set(true, false, 'show');
  // Fully covered: Electron reports it not visible and emits hide.
  window.set(false, false, 'hide');
  assert.equal(shown.shown(), true);
  window.set(true, false, 'show');
  window.set(false, true, 'minimize');
  assert.equal(shown.shown(), false);
  window.set(true, false, 'restore');
  hidden = true; window.set(false, false, 'hide');
  assert.equal(shown.shown(), false);
  hidden = false; window.set(true, false, 'show');
  assert.deepEqual(changes, [false, true, false, true]);
});

test('on macOS the app\'s own hide and unhide are followed, whatever the window\'s events did (#1292)', () => {
  const window = new FakeWindow(), changes = [], app = new EventEmitter();
  let hidden = false;
  const shown = new WindowShown(window, value => changes.push(value),
    { isHidden: () => hidden, subscribe: changed => { app.on('changed', changed); return () => app.off('changed', changed); } });
  window.set(true, false, 'show');
  // The window's hide comes before the app counts itself hidden.
  window.set(false, false, 'hide');
  assert.deepEqual(changes, []);
  hidden = true; app.emit('changed');
  assert.deepEqual(changes, [false]);
  // Unhidden with the window still covered: no window event follows.
  hidden = false; app.emit('changed');
  assert.deepEqual(changes, [false, true]);
  shown.close();
  assert.equal(app.listenerCount('changed'), 0);
});

test('a window\'s events after it is destroyed are ignored rather than thrown, which would stop the quit (#1456)', () => {
  // macOS can emit hide for a closing window after it is destroyed.
  const window = new FakeWindow(), changes = [], app = new EventEmitter();
  let hidden = false;
  new WindowShown(window, value => changes.push(value),
    { isHidden: () => hidden, subscribe: changed => { app.on('changed', changed); return () => app.off('changed', changed); } });
  window.set(true, false, 'show');
  window.destroyed = true; hidden = true;
  assert.doesNotThrow(() => window.emit('hide'));
  assert.doesNotThrow(() => app.emit('changed'));
  assert.deepEqual(changes, []);
});

test('the window bridge answers only the app window top frame, with no arguments', () => {
  const sender = { id: 7, mainFrame: { processId: 1, routingId: 1 } }, handlers = new Map();
  installWindowIpc({ handle: (channel, handler) => handlers.set(channel, handler) }, new Set([sender]), contents => contents === sender ? false : true);
  assert.deepEqual([...handlers.keys()], [WINDOW_CHANNELS.shown]);
  const app = { sender, senderFrame: { url: APP_ENTRY, origin: 'tachiai://app', parent: null, processId: 1, routingId: 1 } };
  assert.equal(handlers.get(WINDOW_CHANNELS.shown)(app), false);
  assert.throws(() => handlers.get(WINDOW_CHANNELS.shown)(app, 'x'), /Refused/);
  assert.throws(() => handlers.get(WINDOW_CHANNELS.shown)({ sender: { id: 8, mainFrame: sender.mainFrame }, senderFrame: app.senderFrame }), /Refused/);
});
