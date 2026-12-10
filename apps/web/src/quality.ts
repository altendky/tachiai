import type shaka from 'shaka-player/dist/shaka-player.compiled';
import type { QualityCodec, QualityControl as CoreControl, QualityRequest as CoreRequest, QualityTrack as CoreTrack }
  from '../../../build/core/web/tachiai_core_web.js';
import { playheadFormat, type FormatCodec, type PlayheadFormat } from './formats';

export type QualityKind = 'video' | 'audio';
export interface QualityTrack {
  kind: QualityKind; codec: FormatCodec; bitrateBps?: number;
  width?: number; height?: number; channelCount?: number; sampleRateHz?: number;
}
// null is explicit Auto; undefined belongs to the viewer and means inheritance.
export type QualityRequest = QualityTrack | null;
export interface QualityPreferences { video: QualityRequest; audio: QualityRequest }
export interface QualityControl {
  requested: QualityRequest; outcome: 'AUTO' | 'PENDING' | 'REQUESTED' | 'UNAVAILABLE';
  options: QualityTrack[]; omitted: number;
  selectionPolicy?: 'sdk-default-only';
}
export interface QualitySnapshot {
  video: QualityControl; audio: QualityControl; bandwidthEstimateBps?: number;
  // The SDK's last measured download (Android's bandwidth sample), absent
  // while its estimate is still the initial one.
  bandwidthSample?: { elapsedMs: number; bytes: number };
}
export const autoPreferences = (): QualityPreferences => ({ video: null, audio: null });

// The stored form of a request: Auto (null) or a plain record with only its
// kind's fields, an upper-case codec name and whole numbers.
function requestShape(value: unknown, kind: QualityKind): value is QualityRequest {
  if (value === null) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const keys = kind === 'video' ? ['kind', 'codec', 'bitrateBps', 'width', 'height'] :
    ['kind', 'codec', 'bitrateBps', 'channelCount', 'sampleRateHz'];
  if (Object.keys(v).some(key => !keys.includes(key)) || v.kind !== kind) return false;
  if (typeof v.codec !== 'string' || v.codec !== v.codec.toUpperCase()) return false;
  return keys.slice(2).every(key => v[key] === undefined || Number.isSafeInteger(v[key]));
}

// Whether a request can be made for `kind`: the shared core's
// quality_request_valid (Android's NativeQualityRequest, #1495) on the stored
// form.
export type QualityValidCore = Pick<typeof import('../../../build/core/web/tachiai_core_web.js'), 'qualityRequestValid'>;
export function requestValid(core: QualityValidCore, value: unknown, kind: QualityKind): value is QualityRequest {
  if (!requestShape(value, kind)) return false;
  // A codec name the core does not know is refused.
  try { return core.qualityRequestValid(kind, coreRequest(value)); } catch { return false; }
}

// The stores and IPC check a request without the core (#1376), so they keep
// this copy of quality_request_valid, tested against the core's vectors
// (quality.spec.ts).
export function validRequest(value: unknown, kind: QualityKind): value is QualityRequest {
  if (value === null) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const keys = kind === 'video' ? ['kind', 'codec', 'bitrateBps', 'width', 'height'] :
    ['kind', 'codec', 'bitrateBps', 'channelCount', 'sampleRateHz'];
  if (Object.keys(v).some(key => !keys.includes(key)) || v.kind !== kind) return false;
  const number = (n: unknown, max: number) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n <= max;
  if (v.bitrateBps !== undefined && !number(v.bitrateBps, 1_000_000_000)) return false;
  return kind === 'video' ? ['AVC', 'HEVC', 'AV1', 'VP8', 'VP9'].includes(v.codec as string) &&
    number(v.width, 16384) && number(v.height, 16384) :
    ['AAC', 'OPUS', 'VORBIS', 'AC3', 'EAC3', 'MP3'].includes(v.codec as string) &&
    number(v.channelCount, 64) && number(v.sampleRateHz, 768000);
}

export function sameRequest(a: QualityRequest, b: QualityRequest): boolean {
  return a === null || b === null ? a === b : a.kind === b.kind && a.codec === b.codec &&
    a.bitrateBps === b.bitrateBps && a.width === b.width && a.height === b.height &&
    a.channelCount === b.channelCount && a.sampleRateHz === b.sampleRateHz;
}
export const copyRequest = (value: QualityRequest): QualityRequest => value ? { ...value } : null;
// The shared core's records (#991), which resolve, decide and word a feed's
// quality; these types stay the player's and the store's.
export type QualityCore = Pick<typeof import('../../../build/core/web/tachiai_core_web.js'), 'qualityResolve' | 'qualityRequestValid'>;
export const coreTrack = (value: QualityTrack | PlayheadFormat): CoreTrack => {
  const bitrateBps = 'bitrateBps' in value ? value.bitrateBps : 'declaredBitrateBps' in value ? value.declaredBitrateBps : undefined;
  return { kind: value.kind, codec: value.codec.toLowerCase() as QualityCodec, bitrateBps: bitrateBps ?? null,
    width: value.kind === 'video' ? value.width ?? null : null, height: value.kind === 'video' ? value.height ?? null : null,
    channelCount: value.kind === 'audio' ? value.channelCount ?? null : null, sampleRateHz: value.kind === 'audio' ? value.sampleRateHz ?? null : null };
};
export const coreRequest = (value: QualityRequest): CoreRequest => ({ track: value ? coreTrack(value) : null });
export const webTrack = (value: CoreTrack): QualityTrack => {
  const codec = value.codec.toUpperCase() as FormatCodec, bitrate = value.bitrateBps === null ? {} : { bitrateBps: value.bitrateBps };
  return value.kind === 'video' ? { kind: 'video', codec, ...bitrate, width: value.width ?? undefined, height: value.height ?? undefined } :
    { kind: 'audio', codec, ...bitrate, channelCount: value.channelCount ?? undefined, sampleRateHz: value.sampleRateHz ?? undefined };
};
export const coreControl = (kind: QualityKind, control: QualityControl): CoreControl => ({ kind, requested: coreRequest(control.requested),
  outcome: ({ AUTO: 'auto', PENDING: 'pending', REQUESTED: 'requested', UNAVAILABLE: 'unavailable' } as const)[control.outcome],
  options: control.options.map(coreTrack), omitted: control.omitted });
const webOutcome = (control: CoreControl): QualityControl['outcome'] =>
  ({ auto: 'AUTO', pending: 'PENDING', requested: 'REQUESTED', unavailable: 'UNAVAILABLE' } as const)[control.outcome];

type Variant = shaka.extern.Variant;
type Stream = shaka.extern.Stream;
function descriptor(core: QualityValidCore, stream: Stream, kind: QualityKind): QualityTrack | undefined {
  const format = playheadFormat({ contentType: kind, codecs: stream.codecs, bandwidth: stream.bandwidth,
    width: stream.width, height: stream.height, channelsCount: stream.channelsCount,
    audioSamplingRate: stream.audioSamplingRate });
  if (!format) return;
  const value: QualityTrack = kind === 'video' ? { kind, codec: format.codec,
    bitrateBps: format.declaredBitrateBps, width: stream.width ?? undefined, height: stream.height ?? undefined } :
    { kind, codec: format.codec, bitrateBps: format.declaredBitrateBps,
      channelCount: stream.channelsCount ?? undefined, sampleRateHz: stream.audioSamplingRate ?? undefined };
  return requestValid(core, value, kind) ? value : undefined;
}

// This policy sees only variants already admitted by the pinned SDK's content
// criteria and support checks. It never constructs a language/role/camera group.
// The original ABR object still owns measurement, adaptation and all callbacks.
export class PlayerQuality {
  private requests = autoPreferences();
  private applied = autoPreferences();
  private applicationValid = false;
  // Android's initial controls: Auto, nothing offered.
  private controls: Record<QualityKind, QualityControl> = {
    video: { requested: null, outcome: 'AUTO', options: [], omitted: 0 },
    audio: { requested: null, outcome: 'AUTO', options: [], omitted: 0 },
  };
  constructor(private readonly core: QualityCore) {}
  private manager?: shaka.extern.AbrManager;
  private switch?: shaka.extern.AbrManager.SwitchCallback;
  private allowed: Variant[] = [];
  private retired = false;
  private managerGeneration = 0;
  private changing = false;
  private sample?: { elapsedMs: number; bytes: number };

  factory(original: shaka.extern.AbrManager.Factory): shaka.extern.AbrManager.Factory {
    return () => {
      const manager = original(), generation = ++this.managerGeneration;
      if (!this.retired) { this.manager = manager; this.sample = undefined; }
      const current = () => !this.retired && generation === this.managerGeneration && this.manager === manager;
      return new Proxy(manager, { get: (target, key) => {
        if (key === 'init') return (callback: shaka.extern.AbrManager.SwitchCallback,
          disabled: shaka.extern.AbrManager.DisableStreamCallback) => {
          if (!current()) return;
          const guarded: shaka.extern.AbrManager.SwitchCallback = (...args) => {
            if (current() && !this.changing && this.allowed.includes(args[0])) callback(...args);
          };
          this.switch = guarded;
          target.init(guarded, (...args) => { if (current()) disabled(...args); });
        };
        if (key === 'setVariants') return (variants: Variant[], lowLatency: boolean) => {
          if (!current()) return target.setVariants([], lowLatency);
          this.allowed = this.resolve(variants);
          return target.setVariants(this.allowed, lowLatency);
        };
        // As Android's bandwidth meter: a measured download is the last
        // sample; an empty one (such as a reset) clears it.
        if (key === 'segmentDownloaded') return (deltaTimeMs: number, numBytes: number, ...rest: unknown[]) => {
          if (current()) this.sample = deltaTimeMs >= 1 && numBytes >= 1 && Number.isSafeInteger(numBytes) ?
            { elapsedMs: Math.round(deltaTimeMs), bytes: numBytes } : undefined;
          return (target.segmentDownloaded as (...args: unknown[]) => unknown)(deltaTimeMs, numBytes, ...rest);
        };
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    };
  }

  private resolve(variants: Variant[]): Variant[] {
    // Auto uses the SDK screen restriction. Manual options must also retain a
    // physical-screen bound; pane dimensions, mix and primary role are irrelevant.
    const width = window.screen.width * window.devicePixelRatio;
    const height = window.screen.height * window.devicePixelRatio;
    const fits = (s: Stream) => !s.width || !s.height || width <= 0 || height <= 0 ||
      s.width <= width && s.height <= height || s.width <= height && s.height <= width;
    const candidates = (kind: QualityKind) => [...new Set(variants.map(v => v[kind]).filter((s): s is Stream => s !== null))]
      .flatMap(stream => { const value = descriptor(this.core, stream, kind); return value && (kind !== 'video' || fits(stream)) ? [{ stream, value }] : []; });
    let eligible = variants;
    // Audio-first is meaningful only among SDK-comparable supported streams.
    // Audio-only sources keep ordinary adaptation in Auto. The shared core
    // resolves each request among the unique alternatives (#991).
    for (const kind of ['audio', 'video'] as const) {
      const streams = candidates(kind), request = this.requests[kind];
      const resolved = this.core.qualityResolve({ kind, request: coreRequest(request), tracksKnown: variants.length > 0,
        candidates: streams.map(({ stream, value }) => ({ track: coreTrack(value), selectable: eligible.some(v => v[kind] === stream) })) });
      const match = resolved.chosen === null ? undefined : streams[resolved.chosen];
      this.controls[kind] = { requested: copyRequest(request), outcome: webOutcome(resolved.control),
        options: resolved.control.options.map(webTrack), omitted: resolved.control.omitted };
      if (match) eligible = eligible.filter(v => v[kind] === match.stream);
      else if (kind === 'audio' && variants.some(v => v.video)) {
        const audio = [...new Set(eligible.map(v => v.audio).filter((s): s is Stream => s !== null))];
        // The SDK has already ranked content/channel/codec compatibility. Within
        // that group retain one highest declared bitrate, without global forcing.
        const best = audio.reduce<Stream | undefined>((best, s) =>
          !best || (s.bandwidth ?? 0) > (best.bandwidth ?? 0) ? s : best, undefined);
        if (best) eligible = eligible.filter(v => v.audio === best);
      }
    }
    return eligible;
  }

  request(preferences: QualityPreferences): boolean {
    if (this.retired || !requestValid(this.core, preferences.video, 'video') || !requestValid(this.core, preferences.audio, 'audio')) return false;
    this.applicationValid = false;
    this.requests = { video: copyRequest(preferences.video), audio: copyRequest(preferences.audio) };
    for (const kind of ['video', 'audio'] as const) this.controls[kind] = { ...this.controls[kind],
      requested: copyRequest(this.requests[kind]), outcome: webOutcome(this.core.qualityResolve({ kind,
        request: coreRequest(this.requests[kind]), tracksKnown: false, candidates: [] }).control) };
    // configure() enables the SDK manager, which can immediately suggest a
    // no-clear adaptation. Hold that callback until the explicit request can
    // dispatch once with buffer clearing; otherwise old buffered media may win.
    this.changing = true;
    return true;
  }
  matches(preferences: QualityPreferences): boolean {
    return this.applicationValid && requestValid(this.core, preferences.video, 'video') && requestValid(this.core, preferences.audio, 'audio') &&
      sameRequest(this.applied.video, preferences.video) && sameRequest(this.applied.audio, preferences.audio) &&
      sameRequest(this.requests.video, preferences.video) && sameRequest(this.requests.audio, preferences.audio);
  }
  dispatch(): void {
    this.changing = false;
    if (this.retired || !this.manager || !this.switch) return;
    const variant = this.manager.chooseVariant();
    if (variant && this.allowed.includes(variant)) this.switch(variant, true, 0);
  }
  cancelDispatch(): void { this.changing = false; }
  committed(): void {
    this.applied = { video: copyRequest(this.requests.video), audio: copyRequest(this.requests.audio) };
    this.applicationValid = !this.retired;
  }
  snapshot(): QualitySnapshot {
    const control = (kind: QualityKind) => ({ ...this.controls[kind], requested: copyRequest(this.controls[kind].requested),
      options: this.controls[kind].options.map(x => ({ ...x })) });
    const estimate = this.manager?.getBandwidthEstimate();
    return { video: control('video'), audio: control('audio'),
      bandwidthEstimateBps: estimate !== undefined && Number.isFinite(estimate) && estimate > 0 && estimate <= 1e12 ? Math.round(estimate) : undefined,
      ...(this.sample ? { bandwidthSample: { ...this.sample } } : {}) };
  }
  close(): void {
    this.applicationValid = false;
    this.retired = true; this.allowed = []; this.manager = undefined; this.switch = undefined; this.sample = undefined;
    for (const kind of ['video', 'audio'] as const) this.controls[kind] = { requested: copyRequest(this.requests[kind]),
      outcome: webOutcome(this.core.qualityResolve({ kind, request: coreRequest(this.requests[kind]), tracksKnown: false, candidates: [] }).control),
      options: [], omitted: 0 };
  }
}
