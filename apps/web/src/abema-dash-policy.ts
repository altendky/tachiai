import shaka from 'shaka-player/dist/shaka-player.compiled.debug';
import { abemaDeclaredMediaVerdict } from './abema-protected-binding';
import { createClosedBrowserFetch } from './twitch-transport';
import { MediaRequestTimer, mediaRequestTiming, type MediaRequestTiming } from './media-request-timer';
import { mediaRetryDelay, retryWait, type MediaAttemptOutcome, type MediaRetryTable } from './media-retry';

export type AbemaBoundary = 'NONE' | 'EXPIRED' | 'CANCELLED' | 'MANIFEST' | 'PROTECTION' |
  'AUXILIARY' | 'EARLY_INDEX' | 'UNDECLARED' | 'RESOURCE' | 'LIMIT' | 'HTTP' | 'NETWORK';
export type AbemaAuxiliaryReason = 'UTC_TIMING' | 'SEGMENT_BASE' | 'CONTENT_STEERING' | 'PATCH_LOCATION' |
  'XLINK' | 'XINCLUDE' | 'CHANGED_LOCATION' | 'TEMPLATE_INDEX' | 'REQUEST_TYPE' | 'DISPATCH_TYPE';
export type AbemaUtcScheme = 'DIRECT' | 'HTTP_HEAD' | 'HTTP_XSDATE' | 'OTHER';
// How a media request that ended playback ended (#1263); http is its refused
// status (100 to 599, not 200 or 206) for REFUSED, else 0.
export type AbemaMediaFailure = 'NONE' | 'NO_ANSWER' | 'REFUSED';
export type AbemaMediaOutcome = { failure: AbemaMediaFailure; http: number };
// One publication's declared files (#1276): each file's URL with the
// requests it may serve, one use or several, each `stream kind start end`
// with the stream's number in this publication. A file is kept once however
// many references repeat it, as Android's DeclaredDashMediaPolicy keeps it.
type Uses = string | Set<string>;
type Snapshot = { files: Map<string, Uses>; streams: Map<shaka.extern.Stream, number> };
type Owner = { snapshot: Snapshot; uri: string; use: string };
type Receipt = { kind: 'manifest' | 'init' | 'media'; uris: string; headers: string;
  wireHeaders: Readonly<Record<string, string>>; range?: { start: number; end: number | null };
  owners: Owner[] };
// These documented public reference properties are omitted by the pinned .d.ts.
type InitReference = shaka.media.InitSegmentReference & { getUris(): string[] };
type MediaReference = shaka.media.SegmentReference & { initSegmentReference?: InitReference | null };
// The shared core's limits on one manifest (#1276), as Android's player
// reads them: what it may declare (dash_admission_limits: media segments of
// one representation in the declared window, distinct files of the whole
// manifest and their URLs' characters) and its document and loads
// (dash_manifest_limits).
const ADMISSION_MAXIMA = { segments: 1 << 20, files: 1 << 20, urlChars: 1 << 26, bytes: 1 << 26, elements: 1 << 22, depth: 1024,
  attributes: 1024, periods: 1024, representations: 1024, baseUrls: 1024, baseUrlElements: 1024, keyIds: 1024, staticLoads: 1024,
  liveLoadsPerMinute: 6000 } as const;
export type DashAdmission = Readonly<Record<keyof typeof ADMISSION_MAXIMA, number>>;
export const DASH_ADMISSION_NAMES = Object.freeze(Object.keys(ADMISSION_MAXIMA)) as readonly string[];

export function dashAdmission(limits: Record<keyof typeof ADMISSION_MAXIMA, number>): DashAdmission {
  const names = Object.keys(ADMISSION_MAXIMA) as (keyof typeof ADMISSION_MAXIMA)[];
  if (!limits || names.some(name => !Number.isSafeInteger(limits[name]) || limits[name] < 1 || limits[name] > ADMISSION_MAXIMA[name]))
    throw new Error('DASH admission limits refused');
  return Object.freeze(Object.fromEntries(names.map(name => [name, limits[name]])) as Record<keyof typeof ADMISSION_MAXIMA, number>);
}

type AdmissionCore = { dashAdmissionLimits(): { segments: number; files: number; urlChars: number };
  dashManifestLimits(): Omit<Record<keyof typeof ADMISSION_MAXIMA, number>, 'segments' | 'files' | 'urlChars'> };

// Both of the core's manifest limits, as one value for the policy.
export function coreDashAdmission(core: AdmissionCore): DashAdmission {
  return dashAdmission({ ...core.dashAdmissionLimits(), ...core.dashManifestLimits() });
}

// For a page without the core already loaded.
export async function loadDashAdmission(): Promise<DashAdmission> {
  const core: AdmissionCore & { default(): Promise<unknown> } =
    await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}core/tachiai_core_web.js`);
  await core.default(); return coreDashAdmission(core);
}

const emptySnapshot = (): Snapshot => ({ files: new Map(), streams: new Map() });
const declares = (snapshot: Snapshot, uri: string, use: string) => {
  const uses = snapshot.files.get(uri);
  return uses === use || typeof uses === 'object' && uses.has(use);
};

export function abemaMediaUri(raw: string): boolean {
  try {
    const uri = new URL(raw);
    return raw.length <= 2048 && uri.href === raw && uri.protocol === 'https:' && !uri.port &&
      !uri.username && !uri.password && !uri.search && !uri.hash &&
      /^[a-z0-9][a-z0-9-]{0,54}-abematv\.akamaized\.net$/.test(uri.hostname) &&
      /^[A-Za-z0-9_./~$-]+$/.test(uri.pathname);
  } catch { return false; }
}

function directUtcValue(value: string | null): boolean {
  // Deliberately bounded ISO subset; Date.parse alone normalizes invalid dates
  // and accepts local-time spellings. Never retain or publish this value.
  if (!value || value.length > 29) return false;
  const parts = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]{1,3})?(Z|[+-]([0-9]{2}):([0-9]{2}))$/.exec(value);
  if (!parts || parts[0] !== value) return false;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, zone, zoneHourText, zoneMinuteText] = parts;
  const year = Number(yearText), month = Number(monthText), day = Number(dayText);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > days[month - 1] ||
      Number(hourText) > 23 || Number(minuteText) > 59 || Number(secondText) > 59) return false;
  const zoneHour = Number(zoneHourText), zoneMinute = Number(zoneMinuteText);
  if (zone !== 'Z' && (zoneHour > 14 || zoneMinute > 59 || zoneHour === 14 && zoneMinute !== 0)) return false;
  return Number.isFinite(Date.parse(value));
}

export class AbemaDashPolicy {
  boundary: AbemaBoundary = 'NONE';
  auxiliaryReason?: AbemaAuxiliaryReason;
  utcScheme?: AbemaUtcScheme;
  http?: number;
  publicationStage: 'IDLE' | 'STREAMS' | 'INDEX' | 'REFERENCES' | 'FILTER' | 'PUBLISH' = 'IDLE';
  readonly lifetime = new AbortController();
  private readonly deadline: number;
  private current = emptySnapshot();
  private previous = emptySnapshot();
  private publication: Promise<void> = Promise.resolve();
  private indexing = false;
  private bytes = 0;
  private requests = 0;
  private manifests = 0;
  // Recent manifest admissions of a dynamic (live) source, which refreshes.
  private readonly refreshes: number[] = [];
  private activeRequests = 0;
  private readonly receipts = new WeakMap<shaka.extern.Request, Receipt>();
  private readonly admitted = new WeakSet<shaka.extern.Request>();
  private readonly inflight = new Set<Receipt>();
  readonly counts = { manifest: 0, initialization: 0, segment: 0, deniedDrm: 0 };
  // How the first failure's media request (manifest or segment) ended, if it
  // was one: without a usable answer or out of time (Android's
  // REQUEST_FAILED), or refused with an HTTP status other than 200 or 206
  // (Android's HTTP_REJECTED with that status) (#1263).
  private mediaEnd: AbemaMediaOutcome = { failure: 'NONE', http: 0 };
  private readonly mediaTiming?: MediaRequestTiming;
  protected readonly admission?: DashAdmission;

  // mediaLimits: the shared core's media request limits (#1263); a policy
  // without them dispatches no media request. admission: the core's limits
  // on what one manifest may declare (#1276); a policy without them admits
  // no manifest.
  constructor(readonly manifest: string, readonly nonce: string, remainingMs: number,
    // The shared core's declared-media rule (#991): the manifest's own CDN host, no query.
    private readonly admitMedia = (uri: string) => abemaDeclaredMediaVerdict(uri, manifest) === 'allowed',
    private readonly now = () => performance.now(), private readonly providerLifetime = false,
    private readonly dynamicSource = false, mediaLimits?: MediaRequestTiming, admission?: DashAdmission,
    private readonly retry?: MediaRetryTable) {
    if (typeof providerLifetime !== 'boolean' || typeof dynamicSource !== 'boolean' || dynamicSource && !providerLifetime || !/^[a-f0-9]{32}$/.test(nonce) || !Number.isSafeInteger(remainingMs) ||
      remainingMs < 1 || !providerLifetime && remainingMs > 120000) throw new Error('Input refused');
    this.deadline = this.now() + remainingMs;
    if (mediaLimits !== undefined) this.mediaTiming = mediaRequestTiming(mediaLimits);
    if (admission !== undefined) this.admission = dashAdmission(admission);
  }

  mediaOutcome(): AbemaMediaOutcome { return { ...this.mediaEnd }; }

  fail(boundary: AbemaBoundary): never {
    if (this.boundary === 'NONE') this.boundary = boundary;
    this.lifetime.abort();
    throw new Error('Playback policy refused');
  }

  private auxiliary(reason: AbemaAuxiliaryReason, utcScheme?: AbemaUtcScheme): never {
    if (this.boundary === 'NONE') {
      this.auxiliaryReason = reason;
      this.utcScheme = utcScheme;
    }
    return this.fail('AUXILIARY');
  }

  active(): void {
    if (this.now() >= this.deadline) this.fail('EXPIRED');
    if (this.lifetime.signal.aborted) throw new Error('Playback ended');
  }

  close(): void {
    if (this.boundary === 'NONE') this.boundary = 'CANCELLED';
    this.lifetime.abort();
    this.current = this.previous = emptySnapshot();
  }

  protected checkProtectionElement(element: Element): void {
    const name = element.localName.toLowerCase();
    if (['contentprotection', 'pssh', 'pro', 'laurl', 'license', 'protectionheader'].includes(name) ||
        element.namespaceURI === 'urn:mpeg:cenc:2013' || [...element.attributes].some((a) =>
          ['default_kid', 'kid'].includes(a.localName.toLowerCase()) || a.namespaceURI === 'urn:mpeg:cenc:2013')) this.fail('PROTECTION');
  }

  protected checkProtectionStream(stream: shaka.extern.Stream): void {
    if (stream.encrypted || stream.drmInfos.length || stream.keyIds.size) this.fail('PROTECTION');
  }

  audit(bytes: Uint8Array): void {
    this.active();
    const limits = this.admission;
    if (!limits || !bytes.length || bytes.length > limits.bytes) this.fail('LIMIT');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (/<!\s*(DOCTYPE|ENTITY)\b/i.test(text) || text.includes('\0')) this.fail('MANIFEST');
    const document = new DOMParser().parseFromString(text, 'application/xml');
    if (document.documentElement.localName !== 'MPD' || document.documentElement.namespaceURI !== 'urn:mpeg:dash:schema:mpd:2011' ||
        document.getElementsByTagName('parsererror').length) this.fail('MANIFEST');
    // The core's document limits (#1276), counted as Android's preflight and
    // parser count them: elements, depth with the root at 1, attributes
    // without namespace declarations, and the MPD namespace's periods,
    // representations and base URLs.
    const nodes: [Element, number][] = [[document.documentElement, 1]], dash = document.documentElement.namespaceURI;
    let count = 0, timeline = 0, periods = 0, representations = 0, baseUrls = 0;
    while (nodes.length) {
      const [element, depth] = nodes.pop()!;
      if (++count > limits.elements || depth > limits.depth ||
          [...element.attributes].filter(a => a.namespaceURI !== 'http://www.w3.org/2000/xmlns/').length > limits.attributes) this.fail('LIMIT');
      if (element.namespaceURI === dash && (element.localName === 'Period' && ++periods > limits.periods ||
          element.localName === 'Representation' && ++representations > limits.representations ||
          element.localName === 'BaseURL' && ++baseUrls > limits.baseUrlElements)) this.fail('LIMIT');
      const name = element.localName.toLowerCase();
      if (name === 's') {
        // One entry covers at most one representation's segments, and all
        // of them at most the manifest's files (the core's limits, #1276).
        const repeat = element.getAttribute('r') ?? '0', duration = element.getAttribute('d');
        if (!/^[0-9]+$/.test(repeat) || Number(repeat) + 1 > limits.segments || !duration || !/^[0-9]+$/.test(duration) ||
            !Number.isSafeInteger(Number(duration)) || Number(duration) <= 0 || (timeline += Number(repeat) + 1) > limits.files) this.fail('LIMIT');
      }
      this.checkProtectionElement(element);
      if (name === 'utctiming') {
        const scheme = element.getAttribute('schemeIdUri');
        const matches = (method: string) => ['2012', '2014'].some((year) => scheme === 'urn:mpeg:dash:utc:' + method + ':' + year);
        if (!matches('direct') || element.localName !== 'UTCTiming' || element.namespaceURI !== document.documentElement.namespaceURI ||
            element.parentElement !== document.documentElement || !directUtcValue(element.getAttribute('value'))) {
          this.auxiliary('UTC_TIMING', matches('direct') ? 'DIRECT' : matches('http-head') ? 'HTTP_HEAD' : matches('http-xsdate') ? 'HTTP_XSDATE' : 'OTHER');
        }
      }
      if (name === 'segmentbase') this.auxiliary('SEGMENT_BASE');
      if (name === 'contentsteering') this.auxiliary('CONTENT_STEERING');
      if (name === 'patchlocation') this.auxiliary('PATCH_LOCATION');
      if ([...element.attributes].some((a) => a.namespaceURI === 'http://www.w3.org/1999/xlink')) this.auxiliary('XLINK');
      if (element.namespaceURI === 'http://www.w3.org/2001/XInclude') this.auxiliary('XINCLUDE');
      if (name === 'location' && element.textContent?.trim() !== this.manifest) this.auxiliary('CHANGED_LOCATION');
      if (name === 'segmenttemplate' && element.hasAttribute('index')) this.auxiliary('TEMPLATE_INDEX');
      for (const child of element.children) nodes.push([child, depth + 1]);
    }
  }

  // Android's live parser replaces a dynamic manifest's UTCTiming with the
  // device clock (BoundedDashManifestParser.kt). Here a live manifest's
  // top-level standard UTCTiming elements are removed before the audit, so
  // the SDK uses this device's clock and makes no timing request. A static
  // manifest is unchanged and keeps the direct-only audit.
  private withoutClockSources(bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
    if (!this.dynamicSource || !this.admission || !bytes.length || bytes.length > this.admission.bytes) return bytes;
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return bytes; }
    if (!/UTCTiming/.test(text) || /<!\s*(DOCTYPE|ENTITY)\b/i.test(text) || text.includes('\0')) return bytes;
    const document = new DOMParser().parseFromString(text, 'application/xml'), root = document.documentElement;
    if (root.localName !== 'MPD' || root.namespaceURI !== 'urn:mpeg:dash:schema:mpd:2011' || document.getElementsByTagName('parsererror').length) return bytes;
    const schemes = ['direct', 'http-head', 'http-xsdate', 'http-iso'].flatMap(method => ['2012', '2014'].map(year => `urn:mpeg:dash:utc:${method}:${year}`));
    const timings = [...root.children].filter(element => element.localName === 'UTCTiming' && element.namespaceURI === root.namespaceURI &&
      schemes.includes(element.getAttribute('schemeIdUri') ?? ''));
    if (!timings.length) return bytes;
    for (const element of timings) element.remove();
    return new TextEncoder().encode(new XMLSerializer().serializeToString(document));
  }

  // `known` holds files an earlier snapshot already admitted: admitMedia
  // depends on the URL alone, so each file is checked once.
  private async snapshot(model: shaka.extern.Manifest, known?: Snapshot): Promise<Snapshot> {
    this.active();
    this.publicationStage = 'STREAMS';
    const limits = this.admission;
    if (!limits) this.fail('RESOURCE');
    if (!model.variants.length) this.fail('LIMIT');
    const streams = new Map([...new Set(model.variants.flatMap((v) => [v.audio, v.video])
      .filter((v): v is shaka.extern.Stream => Boolean(v)))].map((stream, index) => [stream, index]));
    if (streams.size > limits.representations) this.fail('LIMIT');
    // The core's limits (#1276): distinct files and their URLs' characters,
    // as Android counts them; every use of a file (each stream and byte range
    // it serves) counts toward twice the files, as Android's generated URLs.
    const files = new Map<string, Uses>(), interned = new Map<string, string>();
    // A declared range larger than one response may carry is refused; a
    // policy without media limits dispatches no media request.
    const rangeBytes = this.mediaTiming?.responseBytes ?? Number.MAX_SAFE_INTEGER;
    let characters = 0, uses = 0;
    const add = (index: number, ref: shaka.media.InitSegmentReference | shaka.media.SegmentReference, kind: 'init' | 'media') => {
      const start = ref.getStartByte(), end = ref.getEndByte();
      if (!Number.isSafeInteger(start) || start < 0 || end !== null && (!Number.isSafeInteger(end) || end < start || end - start + 1 > rangeBytes)) this.fail('RESOURCE');
      const uris = (ref as InitReference).getUris();
      if (!uris.length || uris.length > limits.baseUrls) this.fail('RESOURCE');
      const text = `${index} ${kind} ${start} ${end ?? ''}`;
      let use = interned.get(text);
      if (use === undefined) interned.set(text, use = text);
      for (const uri of uris) {
        const prior = files.get(uri);
        if (prior === use || typeof prior === 'object' && prior.has(use)) continue;
        if (++uses > 2 * limits.files) this.fail('RESOURCE');
        if (prior === undefined) {
          if (files.size >= limits.files || (characters += uri.length) > limits.urlChars ||
              !known?.files.has(uri) && !this.current.files.has(uri) && !this.admitMedia(uri)) this.fail('RESOURCE');
          files.set(uri, use);
        } else if (typeof prior === 'object') prior.add(use); else files.set(uri, new Set([prior, use]));
      }
    };
    for (const [stream, index] of streams) {
      this.checkProtectionStream(stream);
      this.publicationStage = 'INDEX';
      this.indexing = true;
      try { await stream.createSegmentIndex(); }
      finally { this.indexing = false; }
      this.active();
      if (!stream.segmentIndex) this.fail('RESOURCE');
      this.publicationStage = 'REFERENCES';
      const start = Math.max(0, model.presentationTimeline.getSegmentAvailabilityStart());
      const end = model.presentationTimeline.getSegmentAvailabilityEnd();
      if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) this.fail('RESOURCE');
      const iterator = stream.segmentIndex.getIteratorForTime(start);
      if (!iterator) this.fail('RESOURCE');
      let count = 0, lastInitialization: InitReference | undefined;
      for (let next = iterator.next(); !next.done; next = iterator.next()) {
        const ref = next.value;
        if (!ref || ref.getStartTime() > end) break;
        if (++count > limits.segments || !Number.isFinite(ref.getStartTime()) || !Number.isFinite(ref.getEndTime())) this.fail('LIMIT');
        add(index, ref, 'media');
        // References usually share one initialization reference: declare it once.
        const initialization = (ref as MediaReference).initSegmentReference;
        if (initialization && initialization !== lastInitialization) { add(index, initialization, 'init'); lastInitialization = initialization; }
      }
    }
    this.active();
    if (!files.size) this.fail('RESOURCE');
    return { files, streams };
  }

  publish(model: shaka.extern.Manifest, accept: () => Promise<unknown> = async () => {}): Promise<void> {
    this.publication = this.publication.then(async () => {
      // Inspect before the SDK filter, which may pass init data to DrmEngine.
      // The accepted model can be filtered/mutated, so bind its final shape too.
      const inspected = await this.snapshot(model);
      this.publicationStage = 'FILTER';
      await accept();
      const candidate = await this.snapshot(model, inspected);
      this.active();
      for (const receipt of this.inflight) this.retained(receipt, candidate, this.current);
      this.previous = this.current;
      this.current = candidate;
      this.publicationStage = 'PUBLISH';
    }).catch(() => {
      if (this.boundary === 'NONE') this.fail('MANIFEST');
      throw new Error('Publication refused');
    });
    // Attach a handler even when an SDK refresh callback does not await it.
    void this.publication.catch(() => {});
    return this.publication;
  }

  async settled(): Promise<void> {
    for (;;) {
      const publication = this.publication;
      await publication;
      this.active();
      if (publication === this.publication) return;
    }
  }

  private retained(receipt: Receipt, current = this.current, previous = this.previous): void {
    if (receipt.owners.some(({ snapshot, uri, use }) =>
      snapshot !== current && snapshot !== previous || !declares(snapshot, uri, use))) this.fail('UNDECLARED');
  }

  private unchanged(request: shaka.extern.Request, receipt: Receipt, uri: string): void {
    this.active();
    if (receipt.uris !== JSON.stringify(request.uris) || receipt.headers !== JSON.stringify(Object.entries(request.headers)) ||
        !request.uris.includes(uri) || request.method !== 'GET' || request.body !== null) this.fail('UNDECLARED');
    this.retained(receipt);
  }

  private issue(request: shaka.extern.Request, receipt: Omit<Receipt, 'wireHeaders'>): void {
    if (this.admitted.has(request)) this.fail('UNDECLARED');
    const wireHeaders = Object.freeze({ ...request.headers });
    if (Object.values(wireHeaders).some((value) => typeof value !== 'string') ||
        receipt.headers !== JSON.stringify(Object.entries(wireHeaders))) this.fail('RESOURCE');
    this.admitted.add(request);
    this.receipts.set(request, { ...receipt, wireHeaders });
  }

  async admit(type: shaka.net.NetworkingEngine.RequestType, request: shaka.extern.Request,
    context?: shaka.extern.RequestContext): Promise<'manifest' | 'init' | 'media'> {
    this.active();
    const types = shaka.net.NetworkingEngine.RequestType;
    if (type !== types.MANIFEST && type !== types.SEGMENT) {
      if ([types.LICENSE, types.KEY, types.SERVER_CERTIFICATE].includes(type)) { this.counts.deniedDrm++; this.fail('PROTECTION'); }
      this.auxiliary('REQUEST_TYPE');
    }
    if (request.method !== 'GET' || request.body !== null || !request.uris.length) this.fail('RESOURCE');
    if (type === types.MANIFEST) {
      if (request.uris.some((uri) => uri !== this.manifest) || Object.keys(request.headers).length) this.fail('MANIFEST');
      this.manifestLoad();
      this.issue(request, { kind: 'manifest', uris: JSON.stringify(request.uris), headers: JSON.stringify(Object.entries(request.headers)), owners: [] });
      return 'manifest';
    }
    if (!context?.stream) this.fail('EARLY_INDEX');
    // Index construction must be network-free. Waiting on our own publication
    // here would deadlock a SegmentBase/index fetch rather than refusing it.
    if (this.indexing) this.fail('EARLY_INDEX');
    await this.settled();
    this.active();
    const advanced = shaka.net.NetworkingEngine.AdvancedRequestType;
    const kind = context.type === advanced.INIT_SEGMENT ? 'init' : context.type === advanced.MEDIA_SEGMENT ? 'media' : this.fail('RESOURCE');
    let start = 0, end: number | null = null;
    if (Object.keys(request.headers).length > 1) this.fail('RESOURCE');
    for (const [name, value] of Object.entries(request.headers)) {
      const range = /^bytes=([0-9]+)-([0-9]*)$/.exec(value);
      if (name.toLowerCase() !== 'range' || typeof value !== 'string' || !range) this.fail('RESOURCE');
      start = Number(range[1]); end = range[2] ? Number(range[2]) : null;
    }
    if (!Number.isSafeInteger(start) || start < 0 || end !== null && (!Number.isSafeInteger(end) || end < start)) this.fail('RESOURCE');
    const owners = request.uris.map((uri): Owner => {
      for (const snapshot of [this.current, this.previous]) {
        const index = snapshot.streams.get(context.stream!);
        const use = `${index} ${kind} ${start} ${end ?? ''}`;
        if (index !== undefined && declares(snapshot, uri, use)) return { snapshot, uri, use };
      }
      return this.fail('UNDECLARED');
    });
    this.issue(request, { kind, uris: JSON.stringify(request.uris), headers: JSON.stringify(Object.entries(request.headers)), owners,
      range: Object.keys(request.headers).length ? { start, end } : undefined });
    return kind;
  }

  // The core's load limits (#1276), for each attempt at the manifest, its
  // retries (#1279) included. A live manifest refreshes for the whole
  // session, so only its rate is bounded.
  private manifestLoad(): void {
    const limits = this.admission;
    if (!limits) this.fail('LIMIT');
    if (this.dynamicSource) {
      const now = this.now(); while (this.refreshes.length && this.refreshes[0] <= now - 60000) this.refreshes.shift();
      if (this.refreshes.push(now) > limits.liveLoadsPerMinute) this.fail('LIMIT');
    } else if (++this.manifests > limits.staticLoads) this.fail('LIMIT');
  }

  protected createMediaPlugin(fetcher = createClosedBrowserFetch((url, method) =>
    method === 'GET' && (url.href === this.manifest || this.admitMedia(url.href)))): shaka.extern.SchemePlugin {
    const plugin: shaka.extern.SchemePlugin = (uri, request, _type, progress, received) => {
      const cancel = new AbortController();
      let owned = false, unanswered = false, answered: number | undefined, bodyArrived = false;
      let receipt: Receipt | undefined, timer: MediaRequestTimer | undefined;
      // One attempt. A refusal of this policy latches as before; a failure
      // without an answer, or an answer other than 200 or 206, is left for
      // the retry rule.
      const attempt = async (receipt: Receipt): Promise<shaka.extern.Response> => {
        // The core's limits: the headers, then each part of the body.
        // Only a media segment's body may keep arriving past a route's
        // overall limit; a manifest or initialization segment's may not, as on Android.
        timer = new MediaRequestTimer(this.mediaTiming!, receipt.kind === 'media');
        let response: Response;
        try {
          response = await fetcher(uri, { method: 'GET', headers: receipt.wireHeaders,
            signal: AbortSignal.any([cancel.signal, this.lifetime.signal, timer.signal]) });
        } catch (error) { unanswered = true; throw error; }
        timer.progressed();
        this.unchanged(request, receipt, uri);
        if (Number.isSafeInteger(response.status) && response.status >= 100 && response.status <= 599) this.http = response.status;
        if (![200, 206].includes(response.status)) {
          answered = Number.isSafeInteger(response.status) && response.status >= 100 && response.status <= 599 ? response.status : 0;
          await response.body?.cancel(); throw new Error('Media answered');
        }
        const ranged = receipt.range;
        let rangedLength: number | undefined;
        if (ranged) {
          const receivedRange = /^bytes ([0-9]+)-([0-9]+)\/(?:[0-9]+|\*)$/.exec(response.headers.get('content-range') ?? '');
          if (response.status !== 206 || !receivedRange || Number(receivedRange[1]) !== ranged.start ||
              Number(receivedRange[2]) < Number(receivedRange[1]) || ranged.end !== null && Number(receivedRange[2]) !== ranged.end) {
            await response.body?.cancel(); this.fail('RESOURCE');
          }
          rangedLength = Number(receivedRange[2]) - Number(receivedRange[1]) + 1;
        } else if (response.status !== 200) { await response.body?.cancel(); this.fail('RESOURCE'); }
        if (receipt.kind === 'manifest' && !['application/dash+xml', 'application/xml', 'text/xml'].includes(
          (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase())) {
          await response.body?.cancel(); this.fail('MANIFEST');
        }
        const maximum = uri === this.manifest ? this.admission?.bytes ?? 0 : this.mediaTiming!.responseBytes;
        const declared = response.headers.get('content-length');
        if (declared !== null && (!/^[0-9]+$/.test(declared) || Number(declared) > maximum)) {
          await response.body?.cancel(); this.fail('LIMIT');
        }
        const reader = response.body?.getReader();
        if (!reader) this.fail('NETWORK');
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          for (;;) {
            let next: ReadableStreamReadResult<Uint8Array>;
            try { next = await reader.read(); } catch (error) { unanswered = true; throw error; }
            if (next.done) break;
            bodyArrived = true;
            timer.progressed();
            size += next.value.byteLength;
            if (!this.providerLifetime) this.bytes += next.value.byteLength;
            if (size > maximum || this.providerLifetime && chunks.length >= 4096 || !this.providerLifetime && this.bytes > 64 * 1024 * 1024) this.fail('LIMIT');
            chunks.push(next.value); progress(0, next.value.byteLength, 0);
          }
        } finally { timer.stop(); await reader.cancel().catch(() => {}); reader.releaseLock(); }
        let data = new Uint8Array(size); let offset = 0;
        for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.length; }
        if (rangedLength !== undefined && (!Number.isSafeInteger(rangedLength) || size !== rangedLength)) this.fail('RESOURCE');
        if (receipt.kind === 'manifest') { data = this.withoutClockSources(data); this.audit(data); this.counts.manifest++; }
        else {
          await this.settled();
          this.unchanged(request, receipt, uri);
          this.counts[receipt.kind === 'init' ? 'initialization' : 'segment']++;
          if (request.streamDataCallback) await request.streamDataCallback(data);
        }
        this.unchanged(request, receipt, uri);
        const responseHeaders = Object.fromEntries(response.headers.entries()); received(responseHeaders);
        return { data, headers: responseHeaders, uri, originalUri: uri, originalRequest: request, status: response.status };
      };
      const task = (async (): Promise<shaka.extern.Response> => {
        try {
          this.active();
          if (!this.mediaTiming) this.fail('RESOURCE');
          receipt = this.receipts.get(request);
          this.receipts.delete(request); // One dispatch per successful admission.
          if (!receipt) this.fail('UNDECLARED');
          if (receipt.kind !== 'manifest') await this.settled();
          this.unchanged(request, receipt, uri);
          if (_type !== (receipt.kind === 'manifest' ? shaka.net.NetworkingEngine.RequestType.MANIFEST : shaka.net.NetworkingEngine.RequestType.SEGMENT)) this.auxiliary('DISPATCH_TYPE');
          if (!this.providerLifetime && ++this.requests > 64) this.fail('LIMIT');
          owned = true;
          if (++this.activeRequests > 4) this.fail('LIMIT');
          this.inflight.add(receipt);
          // A failed attempt is tried again as the core's retry rule says
          // (#1279), each attempt with its own limits; the feed fails only
          // when the rule gives up.
          for (let failed = 1; ; failed++) {
            unanswered = false; answered = undefined; bodyArrived = false;
            try { return await attempt(receipt); } catch (error) {
              timer?.stop();
              const stopped = cancel.signal.aborted || this.lifetime.signal.aborted;
              const outcome: MediaAttemptOutcome = this.boundary !== 'NONE' ? { kind: 'refused' } : stopped ? { kind: 'cancelled' } :
                answered !== undefined ? { kind: 'answered', httpStatus: answered } :
                unanswered ? { kind: bodyArrived ? 'partialBody' : 'noAnswer' } : { kind: 'refused' };
              const wait = mediaRetryDelay(this.retry, receipt.kind === 'manifest' ? 'manifest' : 'media', outcome, failed);
              if (wait === undefined || !await retryWait(wait, AbortSignal.any([cancel.signal, this.lifetime.signal]))) {
                if (answered !== undefined && this.boundary === 'NONE') {
                  if (answered) this.mediaEnd = { failure: 'REFUSED', http: answered };
                  this.fail('HTTP');
                }
                throw error;
              }
              this.active();
              this.unchanged(request, receipt, uri);
              if (receipt.kind === 'manifest') this.manifestLoad();
              else if (!this.providerLifetime && ++this.requests > 64) this.fail('LIMIT');
            }
          }
        } catch {
          // A request that failed, or ran out of time, without a usable answer;
          // not one this page cancelled or a policy refusal.
          if (this.boundary === 'NONE' && unanswered && !cancel.signal.aborted) this.mediaEnd = { failure: 'NO_ANSWER', http: 0 };
          if (this.boundary === 'NONE') { try { this.fail('NETWORK'); } catch {} }
          throw new shaka.util.Error(shaka.util.Error.Severity.CRITICAL, shaka.util.Error.Category.NETWORK, shaka.util.Error.Code.HTTP_ERROR);
        } finally { timer?.stop(); if (receipt) this.inflight.delete(receipt); if (owned) this.activeRequests--; }
      })();
      return new shaka.util.AbortableOperation(task, () => { cancel.abort(); return Promise.resolve(); });
    };
    return plugin;
  }

  protected installNetworkPlugin(plugin: shaka.extern.SchemePlugin): void {
    for (const scheme of ['http', 'data', 'https']) shaka.net.NetworkingEngine.unregisterScheme(scheme);
    shaka.net.NetworkingEngine.registerScheme('https', plugin, shaka.net.NetworkingEngine.PluginPriority.APPLICATION, true);
    // Only local fixture tests install the same plugin for their owned HTTP origin.
    if (new URL(this.manifest).protocol === 'http:') shaka.net.NetworkingEngine.registerScheme('http', plugin, shaka.net.NetworkingEngine.PluginPriority.APPLICATION, true);
  }

  install(): void {
    this.installNetworkPlugin(this.createMediaPlugin());
  }
}

export function guardedDashFactory(policy: AbemaDashPolicy): shaka.extern.ManifestParser.Factory {
  return () => {
    const parser = new shaka.dash.DashParser();
    return {
      configure: (...args) => parser.configure(...args),
      banLocation: (uri) => parser.banLocation(uri),
      onExpirationUpdated: (...args) => parser.onExpirationUpdated(...args),
      onInitialVariantChosen: (variant) => parser.onInitialVariantChosen(variant),
      setMediaElement: (element) => parser.setMediaElement(element),
      start: async (uri, host) => {
        let initialFilterSeen = false;
        const wrapped: shaka.extern.ManifestParser.PlayerInterface = { ...host,
          filter: (model) => {
            initialFilterSeen = true;
            const filtered = policy.publish(model, () => host.filter(model));
            void filtered.catch(() => {
              // Refresh callers do not await filter. Abort is sticky and the
              // owned host also receives a closed SDK error for retirement.
              host.onError(new shaka.util.Error(shaka.util.Error.Severity.CRITICAL,
                shaka.util.Error.Category.MANIFEST, shaka.util.Error.Code.DASH_NO_SEGMENT_INFO));
            }).catch(() => {});
            return filtered;
          },
          onManifestUpdated: () => { void policy.settled().then(() => host.onManifestUpdated()).catch(() => {}); },
        };
        const current = await parser.start(uri, wrapped);
        // The pinned parser invokes filter for period refreshes, but not for
        // the initial MPD. Both paths need the same acceptance gate.
        if (!initialFilterSeen) wrapped.filter(current);
        await policy.settled();
        return current;
      },
      stop: () => parser.stop(), update: () => {
        const updated = parser.update().then(() => policy.settled());
        void updated.catch(() => {});
        return updated;
      },
    };
  };
}
