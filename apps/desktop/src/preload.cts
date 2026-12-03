/// <reference lib="dom" />
// The app window's only preload. It runs sandboxed and only in the top frame
// (nodeIntegrationInSubFrames stays false), and exposes the routes, ABEMA
// account, Twitch account, pair offsets, replay positions, updates, keep-awake and recovery bridges only when that frame is the app page itself. Provider frames load from their own origins and
// never see it. Main checks every call's sender and arguments again.
import { contextBridge, ipcRenderer } from 'electron';

if (window.top === window && location.origin === 'tachiai://app' && location.pathname === '/harness/app.html') {
  const listeners = new Set<() => void>(), accountListeners = new Set<() => void>(), twitchListeners = new Set<(instanceId: string) => void>();
  ipcRenderer.on('tachiai:routes:changed', () => {
    for (const listener of listeners) { try { listener(); } catch {} }
  });
  ipcRenderer.on('tachiai:abema-account:changed', () => {
    for (const listener of accountListeners) { try { listener(); } catch {} }
  });
  ipcRenderer.on('tachiai:twitch-account:changed', (_event, instanceId: unknown) => {
    if (typeof instanceId !== 'string') return;
    for (const listener of twitchListeners) { try { listener(instanceId); } catch {} }
  });
  contextBridge.exposeInMainWorld('tachiaiDesktop', {
    routes: {
      list: () => ipcRenderer.invoke('tachiai:routes:list'),
      add: (name: unknown, configuration: unknown) => ipcRenderer.invoke('tachiai:routes:add', name, configuration),
      remove: (id: unknown) => ipcRenderer.invoke('tachiai:routes:remove', id),
      assign: (assignments: unknown) => ipcRenderer.invoke('tachiai:routes:assign', assignments),
      ready: (provider: unknown, routeId: unknown) => ipcRenderer.invoke('tachiai:routes:ready', provider, routeId),
      kinds: () => ipcRenderer.invoke('tachiai:routes:kinds'),
      // Playback holds a provider's current route until it releases it.
      hold: (session: unknown, provider: unknown, route: unknown) => ipcRenderer.invoke('tachiai:routes:hold', session, provider, route),
      release: (session: unknown, provider?: unknown) => provider === undefined
        ? ipcRenderer.invoke('tachiai:routes:release', session) : ipcRenderer.invoke('tachiai:routes:release', session, provider),
      subscribe: (listener: unknown) => {
        if (typeof listener !== 'function') throw TypeError('Listener required');
        const call = () => { (listener as () => void)(); };
        listeners.add(call);
        return () => { listeners.delete(call); };
      },
    },
    // ABEMA account connection by email sign-in (abema-account.ts). Only UI
    // state comes back; the account itself stays in main.
    abemaAccount: {
      status: (instanceId: unknown) => ipcRenderer.invoke('tachiai:abema-account:status', instanceId),
      load: (instanceId: unknown) => ipcRenderer.invoke('tachiai:abema-account:load', instanceId),
      connect: (instanceId: unknown) => ipcRenderer.invoke('tachiai:abema-account:connect', instanceId),
      signInAgain: (instanceId: unknown) => ipcRenderer.invoke('tachiai:abema-account:sign-in-again', instanceId),
      cancel: (instanceId: unknown) => ipcRenderer.invoke('tachiai:abema-account:cancel', instanceId),
      check: (instanceId: unknown) => ipcRenderer.invoke('tachiai:abema-account:check', instanceId),
      forget: (instanceId: unknown) => ipcRenderer.invoke('tachiai:abema-account:forget', instanceId),
      remove: (instanceId: unknown) => ipcRenderer.invoke('tachiai:abema-account:remove', instanceId),
      // My List's entries only: public identities and titles, never the account.
      myList: (instanceId: unknown, cursor: unknown) => ipcRenderer.invoke('tachiai:abema-account:my-list', instanceId, cursor),
      subscribe: (listener: unknown) => {
        if (typeof listener !== 'function') throw TypeError('Listener required');
        const call = () => { (listener as () => void)(); };
        accountListeners.add(call);
        return () => { accountListeners.delete(call); };
      },
    },
    // Saved Twitch grant records (twitch-account-store.ts), one provider
    // instance's at a time; changes elsewhere arrive as that instance's id.
    twitchAccount: {
      read: (instanceId: unknown) => ipcRenderer.invoke('tachiai:twitch-account:read', instanceId),
      replace: (instanceId: unknown, revision: unknown, grant: unknown) => ipcRenderer.invoke('tachiai:twitch-account:replace', instanceId, revision, grant),
      clear: (instanceId: unknown) => ipcRenderer.invoke('tachiai:twitch-account:clear', instanceId),
      migrate: (instanceId: unknown, record: unknown) => ipcRenderer.invoke('tachiai:twitch-account:migrate', instanceId, record),
      subscribe: (listener: unknown) => {
        if (typeof listener !== 'function') throw TypeError('Listener required');
        const call = (instanceId: string) => { (listener as (instanceId: string) => void)(instanceId); };
        twitchListeners.add(call);
        return () => { twitchListeners.delete(call); };
      },
    },
    // Remembered pair offsets (pair-offset-store.ts), one pair's record at a time.
    pairOffsets: {
      read: (key: unknown) => ipcRenderer.invoke('tachiai:pair-offsets:read', key),
      save: (key: unknown, preference: unknown) => ipcRenderer.invoke('tachiai:pair-offsets:save', key, preference),
    },
    // Remembered replay positions (replay-position-store.ts), only the asked items'.
    replayPositions: {
      read: (items: unknown) => ipcRenderer.invoke('tachiai:replay-positions:read', items),
      record: (positions: unknown) => ipcRenderer.invoke('tachiai:replay-positions:record', positions),
      forget: (items: unknown) => ipcRenderer.invoke('tachiai:replay-positions:forget', items),
    },
    // Check for updates, only when the user asks (updates.ts).
    updates: {
      supported: () => ipcRenderer.invoke('tachiai:updates:supported'),
      check: () => ipcRenderer.invoke('tachiai:updates:check'),
      download: () => ipcRenderer.invoke('tachiai:updates:download'),
      restart: () => ipcRenderer.invoke('tachiai:updates:restart'),
    },
    // Restart after a playback cleanup failure (recovery-ipc.ts).
    recovery: {
      restart: () => ipcRenderer.invoke('tachiai:recovery:restart'),
    },
    // Keeps the display awake while the viewer is open (keep-awake-ipc.ts).
    keepAwake: {
      set: (wanted: unknown) => ipcRenderer.invoke('tachiai:keep-awake:set', wanted),
    },
  });
}
