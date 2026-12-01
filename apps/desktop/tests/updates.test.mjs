// The updates bridge: like the routes bridge, it answers only the app window's
// top frame, and an update's release page is always this repository's.
import assert from 'node:assert/strict';
import test from 'node:test';
import { APP_ENTRY } from '../dist/policy.js';
import { UPDATE_CHANNELS, installMethod, installUpdateIpc, releasePage } from '../dist/update-ipc.js';

const frame = (url, top = true, ids = [1, 1]) => ({ url, origin: new URL(url).protocol === 'tachiai:' ? `tachiai://${new URL(url).host}` : new URL(url).origin,
  parent: top ? null : {}, processId: ids[0], routingId: ids[1] });

test('the updates bridge answers only the app window top frame, with no arguments', async () => {
  const sender = { id: 7, mainFrame: { processId: 1, routingId: 1 } }, windows = new Set([sender]);
  const calls = [];
  const updates = {
    supported: true,
    check: async () => (calls.push('check'), { ok: true, status: 'current', version: '0.1.0-pre.5' }),
    download: async () => (calls.push('download'), { ok: true }),
    restart: () => (calls.push('restart'), { ok: true }),
  };
  const handlers = new Map();
  installUpdateIpc({ handle: (channel, handler) => handlers.set(channel, handler) }, windows, updates);
  assert.deepEqual([...handlers.keys()].sort(), Object.values(UPDATE_CHANNELS).sort());
  const app = { sender, senderFrame: frame(APP_ENTRY) };
  assert.equal(await handlers.get(UPDATE_CHANNELS.supported)(app), true);
  assert.deepEqual(await handlers.get(UPDATE_CHANNELS.check)(app), { ok: true, status: 'current', version: '0.1.0-pre.5' });
  assert.deepEqual(await handlers.get(UPDATE_CHANNELS.download)(app), { ok: true });
  assert.deepEqual(await handlers.get(UPDATE_CHANNELS.restart)(app), { ok: true });
  assert.deepEqual(calls, ['check', 'download', 'restart']);
  calls.length = 0;
  for (const channel of Object.values(UPDATE_CHANNELS)) {
    for (const [event, ...args] of [
      [{ sender, senderFrame: frame('tachiai://abema/harness/abema-app-player.html', false, [2, 5]) }],
      [{ sender, senderFrame: frame(APP_ENTRY, false, [1, 2]) }],
      [{ sender, senderFrame: frame('tachiai://app/harness/index.html') }],
      [{ sender, senderFrame: null }],
      [{ sender: { id: 8, mainFrame: { processId: 1, routingId: 1 } }, senderFrame: frame(APP_ENTRY) }],
      [app, 'extra'],
    ]) assert.throws(() => handlers.get(channel)(event, ...args), /Refused/, channel);
  }
  assert.deepEqual(calls, []);
});

test('a pre-release opens its own release page, anything else the latest', () => {
  assert.equal(releasePage('0.1.0-pre.1250'), 'https://github.com/altendky/tachiai/releases/tag/prerelease-1250');
  for (const version of ['0.1.0', '0.1.0-pre.0', '0.1.0-pre.1250/../x', '0.1.0-pre.12345678901', 'x'])
    assert.equal(releasePage(version), 'https://github.com/altendky/tachiai/releases/latest', version);
});

test('Windows and the AppImage install in the app, macOS opens the release page, deb and rpm use the system', () => {
  assert.equal(installMethod('win32', undefined), 'in-app');
  assert.equal(installMethod('linux', undefined), 'in-app');
  assert.equal(installMethod('linux', 'deb'), 'system');
  assert.equal(installMethod('linux', 'rpm'), 'system');
  assert.equal(installMethod('linux', 'pacman'), 'in-app');
  assert.equal(installMethod('darwin', undefined), 'download-page');
});
