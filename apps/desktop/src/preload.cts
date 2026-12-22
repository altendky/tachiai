/// <reference lib="dom" />
// The app window's only preload. It runs sandboxed and only in the top frame
// (nodeIntegrationInSubFrames stays false), and exposes the routes, ABEMA
// account, ABEMA playback account, Twitch account, pair offsets, replay positions, updates, window, keep-awake, translation, recovery and diagnostics bridges only when that frame is the app page itself. Provider frames load from their own origins and
// never see it. Main checks every call's sender and arguments again.
import { contextBridge, ipcRenderer } from 'electron';

if (window.top === window && location.origin === 'tachiai://app' && location.pathname === '/harness/app.html') {
  const listeners = new Set<() => void>(), accountListeners = new Set<() => void>(), twitchListeners = new Set<(instanceId: string) => void>();
  const engineListeners = new Set<(kind: 'progress' | 'run', value: unknown) => void>();
  ipcRenderer.on('tachiai:routes:changed', () => {
    for (const listener of listeners) { try { listener(); } catch {} }
  });
  for (const kind of ['progress', 'run'] as const) ipcRenderer.on(`tachiai:routes:${kind}`, (_event, value: unknown) => {
    for (const listener of engineListeners) { try { listener(kind, value); } catch {} }
  });
  const windowListeners = new Set<(shown: boolean) => void>();
  ipcRenderer.on('tachiai:window:changed', (_event, shown: unknown) => {
    if (typeof shown !== 'boolean') return;
    for (const listener of windowListeners) { try { listener(shown); } catch {} }
  });
  ipcRenderer.on('tachiai:abema-account:changed', () => {
    for (const listener of accountListeners) { try { listener(); } catch {} }
  });
  // ABEMA playback's renewing notices and ended leases (#1856).
  const playbackListeners = new Set<(kind: 'renewing' | 'ended', value: string) => void>();
  for (const kind of ['renewing', 'ended'] as const) ipcRenderer.on(`tachiai:abema-playback:${kind}`, (_event, value: unknown) => {
    if (typeof value !== 'string') return;
    for (const listener of playbackListeners) { try { listener(kind, value); } catch {} }
  });
  ipcRenderer.on('tachiai:twitch-account:changed', (_event, instanceId: unknown) => {
    if (typeof instanceId !== 'string') return;
    for (const listener of twitchListeners) { try { listener(instanceId); } catch {} }
  });
  const glossaryListeners = new Set<() => void>();
  ipcRenderer.on('tachiai:translation:glossary-changed', () => {
    for (const listener of glossaryListeners) { try { listener(); } catch {} }
  });
  contextBridge.exposeInMainWorld('tachiaiDesktop', {
    routes: {
      list: () => ipcRenderer.invoke('tachiai:routes:list'),
      add: (name: unknown, configuration: unknown) => ipcRenderer.invoke('tachiai:routes:add', name, configuration),
      remove: (id: unknown) => ipcRenderer.invoke('tachiai:routes:remove', id),
      kinds: () => ipcRenderer.invoke('tachiai:routes:kinds'),
      // The route engine in main (route-manager.ts): the page's provider
      // instances and their ordered routes, a provider's route and its
      // bindings, Watch's startup walk, and a playback run's events.
      settings: (instances: unknown) => ipcRenderer.invoke('tachiai:routes:settings', instances),
      ready: (provider: unknown) => ipcRenderer.invoke('tachiai:routes:ready', provider),
      current: () => ipcRenderer.invoke('tachiai:routes:current'),
      evidence: (provider: unknown, since: unknown) => ipcRenderer.invoke('tachiai:routes:evidence', provider, since),
      advance: (instanceId: unknown, provider: unknown, ordinal: unknown) => ipcRenderer.invoke('tachiai:routes:advance', instanceId, provider, ordinal),
      bind: (instanceId: unknown, provider: unknown) => ipcRenderer.invoke('tachiai:routes:bind', instanceId, provider),
      check: (binding: unknown) => ipcRenderer.invoke('tachiai:routes:check', binding),
      unbind: (binding: unknown) => ipcRenderer.invoke('tachiai:routes:unbind', binding),
      startup: (token: unknown, instances: unknown) => ipcRenderer.invoke('tachiai:routes:startup', token, instances),
      cancel: (token: unknown) => ipcRenderer.invoke('tachiai:routes:cancel', token),
      play: (token: unknown, feeds: unknown) => ipcRenderer.invoke('tachiai:routes:play', token, feeds),
      event: (run: unknown, event: unknown) => ipcRenderer.invoke('tachiai:routes:event', run, event),
      stop: (run: unknown) => ipcRenderer.invoke('tachiai:routes:stop', run),
      // Startup status lines, and each run's effects and feeds' route lines.
      listen: (listener: unknown) => {
        if (typeof listener !== 'function') throw TypeError('Listener required');
        const call = (kind: 'progress' | 'run', value: unknown) => { (listener as (kind: string, value: unknown) => void)(kind, value); };
        engineListeners.add(call);
        return () => { engineListeners.delete(call); };
      },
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
      finish: (instanceId: unknown) => ipcRenderer.invoke('tachiai:abema-account:finish', instanceId),
      check: (instanceId: unknown) => ipcRenderer.invoke('tachiai:abema-account:check', instanceId),
      forget: (instanceId: unknown) => ipcRenderer.invoke('tachiai:abema-account:forget', instanceId),
      remove: (instanceId: unknown) => ipcRenderer.invoke('tachiai:abema-account:remove', instanceId),
      // My List's and History's entries only: public identities and titles, never the account.
      myList: (instanceId: unknown, cursor: unknown) => ipcRenderer.invoke('tachiai:abema-account:my-list', instanceId, cursor),
      history: (instanceId: unknown, cursor: unknown) => ipcRenderer.invoke('tachiai:abema-account:history', instanceId, cursor),
      // Whether the app's page is shown (Android's foreground).
      foreground: (visible: unknown) => ipcRenderer.invoke('tachiai:abema-account:foreground', visible),
      subscribe: (listener: unknown) => {
        if (typeof listener !== 'function') throw TypeError('Listener required');
        const call = () => { (listener as () => void)(); };
        accountListeners.add(call);
        return () => { accountListeners.delete(call); };
      },
    },
    // ABEMA playback with the saved account (abema-playback-account.ts,
    // #1856): readiness before Watch, and for a feed only an opaque lease,
    // the account's user ID, the bearer's device ID and a media token, in
    // memory for playback. The bearer stays in main.
    abemaPlayback: {
      readiness: (instanceId: unknown, token: unknown) => ipcRenderer.invoke('tachiai:abema-playback:readiness', instanceId, token),
      cancel: (token: unknown) => ipcRenderer.invoke('tachiai:abema-playback:cancel', token),
      acquire: (instanceId: unknown, language: unknown, timeZone: unknown) =>
        ipcRenderer.invoke('tachiai:abema-playback:acquire', instanceId, language, timeZone),
      program: (lease: unknown, episodeId: unknown) => ipcRenderer.invoke('tachiai:abema-playback:program', lease, episodeId),
      slot: (lease: unknown, channelId: unknown, slotId: unknown) => ipcRenderer.invoke('tachiai:abema-playback:slot', lease, channelId, slotId),
      release: (lease: unknown) => ipcRenderer.invoke('tachiai:abema-playback:release', lease),
      listen: (listener: unknown) => {
        if (typeof listener !== 'function') throw TypeError('Listener required');
        const call = (kind: 'renewing' | 'ended', value: string) => { (listener as (kind: string, value: string) => void)(kind, value); };
        playbackListeners.add(call);
        return () => { playbackListeners.delete(call); };
      },
    },
    // Saved Twitch grant records (twitch-account-store.ts), one provider
    // instance's at a time; changes elsewhere arrive as that instance's id.
    twitchAccount: {
      read: (instanceId: unknown) => ipcRenderer.invoke('tachiai:twitch-account:read', instanceId),
      replace: (instanceId: unknown, revision: unknown, document: unknown) => ipcRenderer.invoke('tachiai:twitch-account:replace', instanceId, revision, document),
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
      read: (...args: unknown[]) => ipcRenderer.invoke('tachiai:pair-offsets:read', ...args),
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
    // Whether the app window is shown, not hidden or minimized (window-lifecycle.ts):
    // the page's foreground (#1249).
    window: {
      shown: () => ipcRenderer.invoke('tachiai:window:shown'),
      subscribe: (listener: unknown) => {
        if (typeof listener !== 'function') throw TypeError('Listener required');
        const call = (shown: boolean) => { (listener as (shown: boolean) => void)(shown); };
        windowListeners.add(call);
        return () => { windowListeners.delete(call); };
      },
    },
    // Restart after a playback cleanup failure (recovery-ipc.ts).
    recovery: {
      restart: () => ipcRenderer.invoke('tachiai:recovery:restart'),
    },
    // Keeps the display awake while the viewer is open (keep-awake-ipc.ts).
    keepAwake: {
      set: (wanted: unknown) => ipcRenderer.invoke('tachiai:keep-awake:set', wanted),
    },
    // Translation of provider text (translation-ipc.ts): the engine and its
    // models stay in main; text and translations pass in memory only.
    translation: {
      supportsTarget: (target: unknown, enabled: unknown) => ipcRenderer.invoke('tachiai:translation:supports-target', target, enabled),
      supportsPair: (source: unknown, target: unknown, enabled: unknown) =>
        ipcRenderer.invoke('tachiai:translation:supports-pair', source, target, enabled),
      prepare: (source: unknown, target: unknown, enabled: unknown) => ipcRenderer.invoke('tachiai:translation:prepare', source, target, enabled),
      translate: (text: unknown, source: unknown, target: unknown) => ipcRenderer.invoke('tachiai:translation:translate', text, source, target),
      // The sumo glossary's stored JSA names lists, and their changes (#1906).
      glossaryLists: () => ipcRenderer.invoke('tachiai:translation:glossary-lists'),
      // The stored text settings, whose Source languages main translates a
      // provider's sign-in page from (#1936).
      textSettings: (settings: unknown) => { ipcRenderer.send('tachiai:translation:text-settings', settings); },
      subscribeGlossary: (listener: unknown) => {
        if (typeof listener !== 'function') throw TypeError('Listener required');
        const call = () => { (listener as () => void)(); };
        glossaryListeners.add(call);
        return () => { glossaryListeners.delete(call); };
      },
    },
    // Structured diagnostic events for the diagnostics file (diagnostic-log.ts);
    // main formats and redacts them with the shared core.
    diagnostics: {
      record: (tag: unknown, fields: unknown) => ipcRenderer.invoke('tachiai:diagnostics:record', tag, fields),
    },
  });
}
