// The page's diagnostic lines (#1206), Android's logcat lines for the same
// events (diagnostic-fields.ts). The desktop app's page sends each event's
// structured fields to its main process (apps/desktop/src/preload.cts), which
// formats it with the shared core and appends it to the diagnostics file in
// its profile directory; a browser writes the core's line to the console.
// Nothing is uploaded or sent anywhere. A diagnostic never fails its caller.
import { diagnosticEventFields, diagnosticFields, type DiagnosticEntries, type DiagnosticField, type DiagnosticLimits, type DiagnosticTag,
} from './diagnostic-fields';
import type { PlaybackFailure } from './playback-failure';

interface DesktopDiagnosticsBridge { record(tag: DiagnosticTag, fields: DiagnosticField[]): Promise<unknown> }
type Core = { default(): Promise<unknown>; diagnosticLine(tag: DiagnosticTag, fields: DiagnosticField[]): string; diagnosticLimits(): DiagnosticLimits };

let corePromise: Promise<Core> | undefined;
const loadCore = () => corePromise ??= (async () => {
  const core: Core = await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}core/tachiai_core_web.js`);
  await core.default();
  return core;
})();

export function diagnostic(tag: DiagnosticTag, entries: DiagnosticEntries): void {
  recordDiagnostic(tag, (() => { try { return diagnosticFields(entries); } catch { return []; } })());
}

// The desktop bridge takes an event within the core's limits.
export function recordDiagnostic(tag: DiagnosticTag, fields: DiagnosticField[]): void {
  try {
    const bridge = (globalThis as { tachiaiDesktop?: { diagnostics?: DesktopDiagnosticsBridge } }).tachiaiDesktop?.diagnostics;
    // Lines keep their order: each waits on the same loaded core.
    void loadCore().then(core => {
      if (bridge && typeof bridge.record === 'function') void bridge.record(tag, diagnosticEventFields(core.diagnosticLimits(), fields)).catch(() => {});
      else console.info(core.diagnosticLine(tag, fields));
    }, () => {});
  } catch {}
}

// A feed's failed preparation or playback, as Android's helper=FAILED line:
// the stage, phase, ABEMA's worker step where Android names its module
// (Android has no worker), HTTP status and reason, the player's category, the
// media request's kind and refusal, and the account's reason; never its routes.
export function playbackFailureDiagnostic(tag: 'abemaPlayback' | 'twitchPlayback', kind: 'live' | 'replay' | undefined, failure: PlaybackFailure): void {
  diagnostic(tag, playbackFailureEntries(kind, failure));
}
export function playbackFailureEntries(kind: 'live' | 'replay' | undefined, failure: PlaybackFailure): DiagnosticEntries {
  return [['kind', kind], ['helper', 'FAILED'], ['stage', failure.stage], ['phase', failure.phase], ['worker', failure.workerStage],
    ['http', failure.httpStatus ?? 0], ['failure', failure.reason ?? 'UNKNOWN'], ['category', failure.playerCategory], ['manifest', failure.media?.requestKind],
    ['media', failure.media?.refusal], ['reason', failure.accountReason], ['startup', failure.startup]];
}
