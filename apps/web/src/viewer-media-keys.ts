import type { PairFixture, PairObservation } from './pair';

// Hardware media keys and the system's media controls act on the pair through
// its transport, as Android's ForegroundPairMediaSession routes Play and Pause
// to playPair and pausePair (#975). Without page handlers, Chromium (and so
// Electron) pauses or resumes each media element itself, behind the
// transport, so one key could leave the pair's feeds and its Play/Pause out of
// step. Stop is consumed and does nothing, as on Android. Chromium sends a
// key to the topmost frame that has playing media and handlers, so these act
// while a feed in this page plays; a feed playing only inside a provider frame
// gets Chromium's default. Seeking is consumed and does nothing until the
// viewer can skip (#956), as Android ignores skips where nothing can skip.
type Transport = Pick<PairFixture, 'play' | 'pause'>;
export interface ViewerMediaKeys { sync(state: Pick<PairObservation, 'mode' | 'desiredPlaying'>): void; dispose(): void }

export function viewerMediaKeys(pair: Transport, session: MediaSession | undefined = globalThis.navigator?.mediaSession): ViewerMediaKeys {
  let installed = false, disposed = false, published: MediaSessionPlaybackState | undefined;
  const set = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
    try { session!.setActionHandler(action, handler); } catch {}
  };
  const install = (on: boolean) => {
    if (!session || installed === on) return;
    installed = on;
    set('play', on ? () => { void pair.play(); } : null);
    set('pause', on ? () => { pair.pause(); } : null);
    set('stop', on ? () => {} : null);
    // Consumed so the system's controls cannot seek one element on its own.
    for (const action of ['seekforward', 'seekbackward', 'seekto'] as const) set(action, on ? () => {} : null);
  };
  // The requested state, so a Play/Pause key toggles what the viewer shows.
  const publish = (state: MediaSessionPlaybackState) => {
    if (!session || published === state) return;
    published = state;
    try { session.playbackState = state; } catch {}
  };
  return {
    sync(state) {
      if (disposed) return;
      const viewing = state.mode === 'viewer';
      install(viewing);
      publish(viewing ? state.desiredPlaying ? 'playing' : 'paused' : 'none');
    },
    dispose() {
      if (disposed) return;
      disposed = true; install(false); publish('none');
    },
  };
}
