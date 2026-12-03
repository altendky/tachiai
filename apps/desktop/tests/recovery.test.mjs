// The recovery bridge: like the routes bridge, it answers only the app
// window's top frame, with no arguments.
import assert from 'node:assert/strict';
import test from 'node:test';
import { APP_ENTRY } from '../dist/policy.js';
import { RECOVERY_CHANNELS, installRecoveryIpc } from '../dist/recovery-ipc.js';

const frame = (url, top = true, ids = [1, 1]) => ({ url, origin: new URL(url).protocol === 'tachiai:' ? `tachiai://${new URL(url).host}` : new URL(url).origin,
  parent: top ? null : {}, processId: ids[0], routingId: ids[1] });

test('the recovery bridge restarts only for the app window top frame, with no arguments', async () => {
  const sender = { id: 7, mainFrame: { processId: 1, routingId: 1 } }, windows = new Set([sender]);
  let restarts = 0;
  const handlers = new Map();
  installRecoveryIpc({ handle: (channel, handler) => handlers.set(channel, handler) }, windows, { restart: () => (restarts++, { ok: true }) });
  assert.deepEqual([...handlers.keys()], [RECOVERY_CHANNELS.restart]);
  const restart = handlers.get(RECOVERY_CHANNELS.restart), app = { sender, senderFrame: frame(APP_ENTRY) };
  for (const [event, ...args] of [
    [{ sender, senderFrame: frame('tachiai://abema/harness/abema-app-player.html', false, [2, 5]) }],
    [{ sender, senderFrame: frame(APP_ENTRY, false, [1, 2]) }],
    [{ sender, senderFrame: frame('tachiai://app/harness/index.html') }],
    [{ sender, senderFrame: null }],
    [{ sender: { id: 8, mainFrame: { processId: 1, routingId: 1 } }, senderFrame: frame(APP_ENTRY) }],
    [app, 'extra'],
  ]) assert.throws(() => restart(event, ...args), /Refused/);
  assert.equal(restarts, 0);
  assert.deepEqual(await restart(app), { ok: true });
  assert.equal(restarts, 1);
});
