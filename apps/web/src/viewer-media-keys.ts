import type { PairFixture, PairObservation } from './pair';

// Hardware media keys and the system's media controls act on the pair through
// its transport, as Android's ForegroundPairMediaSession routes Play and Pause
// to playPair and pausePair (#975). Without page handlers, Chromium (and so
// Electron) pauses or resumes each media element itself, behind the
// transport, so one key could leave the pair's feeds and its Play/Pause out of
// step. Stop is consumed and does nothing, as on Android. Chromium sends a
// key to the topmost frame that has playing media and handlers, so these act
// while a feed in this page plays; a feed playing only inside a provider frame
// gets Chromium's default. The system's seek forward and backward skip
// 10 s through the viewer's own skip, as Android's media session routes
// fast-forward and rewind (#655, #956); a seek to a position is consumed,
// since a pair has no shared timeline.
type Transport = Pick<PairFixture, 'play' | 'pause'> & { skip?(forward: boolean): void };
export interface ViewerMediaKeys { sync(state: Pick<PairObservation, 'mode' | 'mediaPlaying'>): void; dispose(): void }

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
    set('seekforward', on ? () => { pair.skip?.(true); } : null);
    set('seekbackward', on ? () => { pair.skip?.(false); } : null);
    set('seekto', on ? () => {} : null);
  };
  // The play request, so a Play/Pause key toggles it as Android's media
  // session does: while a Timing step the viewer asked for holds the pair,
  // even one that will resume, the key plays, which cancels the step (#1612).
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
      publish(viewing ? state.mediaPlaying ? 'playing' : 'paused' : 'none');
    },
    dispose() {
      if (disposed) return;
      disposed = true; install(false); publish('none');
    },
  };
}
