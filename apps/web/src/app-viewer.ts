import { desktopKeepAwake } from './app-keep-awake-desktop';
import { mountSharedViewer, type SharedViewer, type SharedViewerRoutes } from './shared-viewer';
import type { PairLifecycle, PairObservation, ReplayPositions, Side } from './pair';
import type { PlayerFactory, PlayerSession, Source } from './player';
import type { QualityStore } from './quality-store';
import type { PairOffsets } from './pair-offset';
import type { ViewerScrubPreviews } from './scrub-previews';

export interface AppViewerExit { cleanupConfirmed: boolean; failed: boolean }
export interface AppViewerOptions {
  sources: readonly (Source & { readonly label: string })[];
  factory: PlayerFactory;
  qualityStore: QualityStore;
  lifecycle: PairLifecycle;
  pairOffsets?: PairOffsets;
  // Remembered replay positions (#655 part 2).
  replayPositions?: ReplayPositions;
  // A selected feed's current route for Status (#732).
  routeName?(sourceId: string): string | undefined;
  // The route engine's pane text for each feed during a route switch.
  routes?: SharedViewerRoutes;
  // The feeds' scrub previews (#673).
  scrubPreviews?: ViewerScrubPreviews;
  onEnter?(): void;
  onExit?(result: AppViewerExit): void;
}
export interface AppViewer {
  readonly blocked: boolean;
  // An undefined side has no feed: one selected feed plays alone (#888).
  watch(selection: Readonly<Record<Side, string | undefined>>): Promise<void>;
  stop(background?: boolean): Promise<void>;
  // The open viewer's state, the route engine's retry of a failed feed
  // (`user`: the one the user's Retry moved), a fresh attempt that shows the
  // engine's failure, a render after the route engine's lines changed, and
  // an owner announcement ("Now using Tokyo 2").
  observe(): PairObservation | undefined;
  retry(side: Side, origin?: 'user' | 'automatic'): void;
  reopen(side: Side): void;
  refresh(): void;
  announce(message: string): void;
}

// A failed owner remains reachable for this document and cannot be replaced by
// constructing another adapter. Only independently confirmed disposal releases it.
const retained = new Set<unknown>();
let quarantined = false;
const unavailable = () => new Error('Viewer unavailable.');

export function createAppViewer(options: AppViewerOptions): AppViewer {
  type Lease = {
    finished: Promise<void>; closed: Promise<void>;
    resolve(): void; reject(reason: Error): void;
    closeResolve(): void; closeReject(reason: Error): void;
    mount?: SharedViewer; stopRequested: boolean; background: boolean; settled: boolean; failed: boolean;
    pendingReceipt?: AppViewerExit;
    owners: Set<PlayerSession>;
  };
  let current: Lease | undefined;
  const idle = Promise.resolve();

  const finish = (lease: Lease, receipt: AppViewerExit) => {
    if (lease.settled) return;
    lease.settled = true;
    let failed = receipt.failed || lease.failed;
    try { lease.mount?.dispose(); }
    catch { failed = true; quarantined = true; retained.add(lease); }
    if (!receipt.cleanupConfirmed || lease.owners.size) {
      quarantined = true; retained.add(lease); receipt = { cleanupConfirmed: false, failed: true };
    } else if (current === lease) current = undefined;
    desktopKeepAwake(false);
    try { options.onExit?.({ cleanupConfirmed: receipt.cleanupConfirmed, failed: failed || receipt.failed }); }
    catch { failed = true; }
    if (receipt.cleanupConfirmed) lease.closeResolve(); else lease.closeReject(unavailable());
    if (receipt.cleanupConfirmed && !failed) lease.resolve(); else lease.reject(unavailable());
  };
  const stop = (background = false): Promise<void> => {
    const lease = current;
    if (!lease) return idle;
    lease.stopRequested = true; lease.background ||= background;
    if (lease.mount && !lease.settled) void lease.mount.stop(lease.background).catch(() => {});
    return lease.closed;
  };

  const mounted = () => current && !current.settled ? current.mount : undefined;
  return {
    get blocked() { return quarantined; },
    stop,
    observe: () => mounted()?.pair.observe(),
    retry: (side, origin) => { void mounted()?.pair.retry(side, origin).catch(() => {}); },
    reopen: side => { void mounted()?.pair.reopen(side).catch(() => {}); },
    refresh: () => { mounted()?.pair.refresh(); },
    announce: message => { mounted()?.announce(message); },
    watch(selection) {
      if (current || quarantined) return Promise.reject(unavailable());
      const selected = Object.freeze({ A: selection.A, B: selection.B });
      let resolve!: () => void, reject!: (reason: Error) => void;
      let closeResolve!: () => void, closeReject!: (reason: Error) => void;
      const finished = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
      const closed = new Promise<void>((yes, no) => { closeResolve = yes; closeReject = no; });
      void finished.catch(() => {}); void closed.catch(() => {});
      // Publish ownership before initialization or caller hooks can reenter Stop.
      const lease: Lease = { finished, closed, resolve, reject, closeResolve, closeReject,
        stopRequested: false, background: false, settled: false, failed: false, owners: new Set() };
      current = lease;
      const factory: PlayerFactory = (...args) => {
        const owner = options.factory(...args); lease.owners.add(owner);
        let closing: Promise<void> | undefined;
        return {
          surface: owner.surface, load: () => owner.load(), observe: () => owner.observe(), play: () => owner.play(),
          pause: () => owner.pause(), setGain: (volume, muted) => owner.setGain(volume, muted),
          relativePlan: delta => owner.relativePlan(delta), seekRelative: (delta, full, dispatched) => owner.seekRelative(delta, full, dispatched),
          seekLiveDefault: () => owner.seekLiveDefault(),
          setQuality: id => owner.setQuality(id), setQualityPreferences: value => owner.setQualityPreferences(value),
          failure: () => owner.failure?.(),
          ...(owner.failureObservations ? { failureObservations: () => owner.failureObservations!() } : {}),
          ...(owner.admitting ? { admitting: () => owner.admitting!() } : {}),
          ...(owner.admitted ? { admitted: () => owner.admitted!() } : {}),
          dispose: () => closing ??= Promise.resolve().then(() => owner.dispose()).then(() => { lease.owners.delete(owner); }),
        };
      };
      void Promise.resolve().then(async () => {
        // The viewer keeps the display awake while open, as on Android (#975).
        desktopKeepAwake(true);
        options.onEnter?.();
        lease.mount = await mountSharedViewer({ ...options, factory, picker: false,
          onStopped: (cleanupConfirmed, failed) => {
            const receipt = { cleanupConfirmed, failed };
            if (lease.mount) finish(lease, receipt); else lease.pendingReceipt = receipt;
          } });
        if (lease.pendingReceipt) { finish(lease, lease.pendingReceipt); return; }
        if (lease.stopRequested) await lease.mount.stop(lease.background);
        else await lease.mount.watch(selected);
      }).catch(() => {
        if (lease.settled) return;
        lease.failed = true;
        if (lease.mount) void lease.mount.stop().catch(() => {});
        else finish(lease, { cleanupConfirmed: lease.owners.size === 0, failed: true });
      });
      return finished;
    },
  };
}
