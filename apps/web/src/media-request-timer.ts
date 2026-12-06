// The shared core's time limits for one media request (manifest or
// segment), for a browser (#1263). Android's player limits connecting and
// each wait for bytes; a browser sees neither connecting nor single reads,
// so it limits the wait for the response's headers and any stall in its body.
export type MediaRequestTiming = Readonly<{ headersMs: number; stallMs: number }>;

const bounded = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= 120000;

export function mediaRequestTiming(limits: { headersMs: number; stallMs: number }): MediaRequestTiming {
  if (!bounded(limits.headersMs) || !bounded(limits.stallMs)) throw new Error('Media request limits refused');
  return Object.freeze({ headersMs: limits.headersMs, stallMs: limits.stallMs });
}

// One request's timer: it waits for the headers, then for each next part of
// the body. Running out aborts its signal and marks it expired; a request has
// no overall limit, as on Android.
export class MediaRequestTimer {
  private readonly controller = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;
  readonly signal = this.controller.signal;
  expired = false;

  constructor(private readonly limits: MediaRequestTiming) { this.arm(limits.headersMs); }

  private arm(ms: number): void {
    clearTimeout(this.timer);
    if (!this.controller.signal.aborted) this.timer = setTimeout(() => { this.expired = true; this.controller.abort(); }, ms);
  }

  // The headers arrived, or a part of the body: wait for the next part.
  progressed(): void { this.arm(this.limits.stallMs); }

  stop(): void { clearTimeout(this.timer); }
}

// Shaka's retry parameters for media requests made through these limits:
// one attempt, and none of Shaka's own connection, stall or overall timers,
// which would otherwise end a request first and as a cancellation.
export const SHAKA_MEDIA_RETRY = Object.freeze({ maxAttempts: 1, connectionTimeout: 0, stallTimeout: 0, timeout: 0 });

type LimitsCore = { default(): Promise<unknown>; mediaRequestLimits(): { headersMs: number; stallMs: number } };

// For a page without the core already loaded.
export async function loadMediaRequestTiming(): Promise<MediaRequestTiming> {
  const core: LimitsCore = await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}core/tachiai_core_web.js`);
  await core.default(); return mediaRequestTiming(core.mediaRequestLimits());
}
