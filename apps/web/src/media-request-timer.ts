// The shared core's limits for one media request (manifest or segment),
// for a browser (#1263). Android's player limits connecting and each wait
// for bytes; a browser sees neither connecting nor single reads, so it
// limits the wait for the response's headers and any stall in its body.
// responseBytes is the most a segment's response may carry, manifestBytes a
// manifest's or playlist's (#1357): a response is refused once its requested
// range, declared length or received bytes are more than its kind's. A request
// through a configured route also has the core's routed limits, as
// Android's routed connection does: callMs for a whole request that is not a
// media segment, and setupMs for a media segment until its headers.
export type MediaRequestTiming = Readonly<{ headersMs: number; stallMs: number; responseBytes: number; manifestBytes: number;
  callMs?: number; setupMs?: number }>;
type TimingLimits = { headersMs: number; stallMs: number; responseBytes: number; manifestBytes: number; callMs?: number; setupMs?: number };

const bounded = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= 120000;
const boundedBytes = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= 2 ** 30;

// Validated limits: the routed ones come both or neither.
export function mediaRequestTiming(limits: TimingLimits): MediaRequestTiming {
  const routed = limits.callMs !== undefined || limits.setupMs !== undefined;
  if (!bounded(limits.headersMs) || !bounded(limits.stallMs) || !boundedBytes(limits.responseBytes) ||
      !boundedBytes(limits.manifestBytes) || routed && (!bounded(limits.callMs) || !bounded(limits.setupMs)))
    throw new Error('Media request limits refused');
  return Object.freeze({ headersMs: limits.headersMs, stallMs: limits.stallMs, responseBytes: limits.responseBytes,
    manifestBytes: limits.manifestBytes, ...(routed ? { callMs: limits.callMs, setupMs: limits.setupMs } : {}) });
}

type TimingCore = { mediaRequestLimits(): { headersMs: number; stallMs: number; responseBytes: number; manifestBytes: number };
  routedRequestLimits(): { callMs: number; mediaSetupMs: number } };

// A feed's media limits from the core: with the routed limits when its
// provider's requests go through a configured route.
export function coreMediaTiming(core: TimingCore, routed: boolean): MediaRequestTiming {
  const { headersMs, stallMs, responseBytes, manifestBytes } = core.mediaRequestLimits(), route = routed ? core.routedRequestLimits() : undefined;
  return mediaRequestTiming({ headersMs, stallMs, responseBytes, manifestBytes, ...(route ? { callMs: route.callMs, setupMs: route.mediaSetupMs } : {}) });
}

// One request's timer: it waits for the headers, then for each next part of
// the body. Running out aborts its signal and marks it expired. Without a
// route a request has no overall limit, as on Android; through one, a request
// other than a media segment ends at callMs, and a media segment's headers
// wait at most setupMs.
export class MediaRequestTimer {
  private readonly controller = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  private overall?: ReturnType<typeof setTimeout>;
  readonly signal = this.controller.signal;
  expired = false;

  constructor(private readonly limits: MediaRequestTiming, segment = false) {
    this.arm(segment && limits.setupMs !== undefined ? Math.min(limits.headersMs, limits.setupMs) : limits.headersMs);
    if (!segment && limits.callMs !== undefined) this.overall = setTimeout(() => this.expire(), limits.callMs);
  }

  private expire(): void { this.expired = true; this.controller.abort(); }

  private arm(ms: number): void {
    clearTimeout(this.timer);
    if (!this.controller.signal.aborted) this.timer = setTimeout(() => this.expire(), ms);
  }

  // The headers arrived, or a part of the body: wait for the next part.
  progressed(): void { this.arm(this.limits.stallMs); }

  stop(): void { clearTimeout(this.timer); clearTimeout(this.overall); }
}

// Shaka's retry parameters for media requests made through these limits:
// one attempt, and none of Shaka's own connection, stall or overall timers,
// which would otherwise end a request first and as a cancellation. The
// request plugins retry as the shared core's rule says (#1279).
export const SHAKA_MEDIA_RETRY = Object.freeze({ maxAttempts: 1, connectionTimeout: 0, stallTimeout: 0, timeout: 0 });

type LimitsCore = { default(): Promise<unknown>;
  mediaRequestLimits(): { headersMs: number; stallMs: number; responseBytes: number; manifestBytes: number } };

// For a page without the core already loaded.
export async function loadMediaRequestTiming(): Promise<MediaRequestTiming> {
  const core: LimitsCore = await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}core/tachiai_core_web.js`);
  await core.default(); return mediaRequestTiming(core.mediaRequestLimits());
}
