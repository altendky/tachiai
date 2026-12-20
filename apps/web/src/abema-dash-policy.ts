import shaka from 'shaka-player/dist/shaka-player.compiled.debug';
import { abemaCdnReview, abemaDeclaredMediaVerdict } from './abema-protected-binding';
import { dashManifestLoad, type DashManifestLoadHistory } from './abema-dash-loads';
import { dashAttributeAllowed, dashBaseUrlElement, dashLocationAllowed, dashManifestShapeAllowed, dashRepresentationBaseUrlsAllowed,
  dashSegmentTimelineExpansion } from './abema-dash-model';
import { createClosedBrowserFetch } from './twitch-transport';
import { MediaRequestTimer, mediaRequestTiming, type MediaRequestTiming } from './media-request-timer';
import { mediaRetryDelay, retryWait, type MediaAttemptOutcome, type MediaRetryTable } from './media-retry';

export type AbemaBoundary = 'NONE' | 'EXPIRED' | 'CANCELLED' | 'MANIFEST' | 'PROTECTION' |
  'AUXILIARY' | 'EARLY_INDEX' | 'UNDECLARED' | 'RESOURCE' | 'LIMIT' | 'HTTP' | 'NETWORK';
export type AbemaAuxiliaryReason = 'CHANGED_LOCATION' | 'REQUEST_TYPE' | 'DISPATCH_TYPE';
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
type Receipt = { kind: 'manifest' | 'index' | 'init' | 'media'; uris: string; headers: string;
  wireHeaders: Readonly<Record<string, string>>; range?: { start: number; end: number | null };
  owners: Owner[] };
// These documented public reference properties are omitted by the pinned .d.ts.
type InitReference = shaka.media.InitSegmentReference & { getUris(): string[] };
type MediaReference = shaka.media.SegmentReference & { initSegmentReference?: InitReference | null };
// The shared core's limits on one manifest (#1276), as Android's player
// reads them: what it may declare (dash_admission_limits: media segments of
// one representation in the declared window, distinct files of the whole
// manifest, their URLs' characters and the references to them) and its document and loads
// (dash_manifest_limits).
const ADMISSION_MAXIMA = { segments: 1 << 20, files: 1 << 20, urlChars: 1 << 26, generatedReferences: 1 << 21, bytes: 1 << 26, elements: 1 << 22, depth: 1024,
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

type AdmissionCore = { dashAdmissionLimits(): { segments: number; files: number; urlChars: number; generatedReferences: number };
  dashManifestLimits(): Omit<Record<keyof typeof ADMISSION_MAXIMA, number>, 'segments' | 'files' | 'urlChars' | 'generatedReferences'> };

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

// The manifest Shaka parses, written out from the audited document (#1487).
// Shaka's XML reader (shaka.util.TXml) is not an XML parser: it skips any
// characters before an attribute's name (so `_r` is its `r`), finds
// namespaced attributes through one global prefix table, hoists processing
// instructions' contents, and leaves entities in attribute values, decoding
// them only in text and a few URL attributes. So only what it reads exactly
// as the audit read it is written:
// - elements, attributes and text, with no comments, processing
//   instructions, CDATA sections or namespace declarations of the source;
// - attribute names starting with an ASCII letter (Media3 reads no others);
// - prefixed names only where Media3 reads them by their written names, with
//   the namespaces Shaka finds them by declared on the root: none of them is
//   an XLink name, so no XLink can be found through the prefix table;
// - each attribute value as it is, quoted with a quote it does not contain;
//   text with `&` and `<` escaped, which Shaka decodes once.
// Features Media3 never reads are left out (#1375): UTCTiming, content
// steering, MPD patches, XInclude, a template's index, timeline patterns
// (which Shaka expands without the audit's bound), an index read from
// another file, and chunks (`k`, which Shaka splits each segment into).
// Callback events are left out too: Shaka requests each one's URL, and
// Media3 does nothing with them.
// Returns null for a manifest the core's attribute rule refuses (#1487),
// which the audit has already refused: a value with both quotes cannot be
// quoted, and Shaka would decode a URL attribute's entities again.
const MPD_NAMESPACE = 'urn:mpeg:dash:schema:mpd:2011';
const SHAKA_PREFIXES = [['cenc', 'urn:mpeg:cenc:2013'], ['scte214', 'urn:scte:dash:scte214-extensions']] as const;
const PREFIXED_NAMES = new Set(['cenc:default_KID', 'cenc:pssh', 'scte214:supplementalCodecs', 'scte214:supplementalProfiles']);
const IGNORED_ELEMENTS = new Set(['UTCTiming', 'ContentSteering', 'PatchLocation', 'Pattern', 'RepresentationIndex']);
const CALLBACK_EVENTS = 'urn:mpeg:dash:event:callback:2015';

export function shakaManifest(root: Element): string | null {
  const out: string[] = [];
  const kept = (element: Element) => !IGNORED_ELEMENTS.has(element.tagName) && element.namespaceURI !== 'http://www.w3.org/2001/XInclude' &&
    (!element.tagName.includes(':') || PREFIXED_NAMES.has(element.tagName)) &&
    !(element.tagName === 'EventStream' && element.getAttribute('schemeIdUri') === CALLBACK_EVENTS);
  const attributeKept = (element: Element, { name, namespaceURI }: Attr) => namespaceURI !== 'http://www.w3.org/2000/xmlns/' &&
    (name.includes(':') ? PREFIXED_NAMES.has(name) : /^[A-Za-z]/.test(name) &&
      !(name === 'index' && element.tagName === 'SegmentTemplate') && !(name === 'k' && ['S', 'SegmentTemplate'].includes(element.tagName)));
  const write = (element: Element, isRoot: boolean): boolean => {
    out.push('<', element.tagName);
    if (isRoot) {
      out.push(` xmlns="${MPD_NAMESPACE}"`);
      for (const [prefix, namespace] of SHAKA_PREFIXES) out.push(` xmlns:${prefix}="${namespace}"`);
    }
    for (const attribute of element.attributes) {
      if (!attributeKept(element, attribute)) continue;
      const value = attribute.value, quote = value.includes('"') ? "'" : '"';
      if (!dashAttributeAllowed(attribute.name, value)) return false;
      out.push(' ', attribute.name, '=', quote, value, quote);
    }
    const start = out.push('>');
    for (const node of element.childNodes) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        if (kept(node as Element) && !write(node as Element, false)) return false;
      } else if (node.nodeType === Node.TEXT_NODE || node.nodeType === Node.CDATA_SECTION_NODE) {
        out.push((node.nodeValue ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;'));
      }
    }
    if (out.length === start) out[start - 1] = '/>'; else out.push('</', element.tagName, '>');
    return true;
  };
  return root.tagName === 'MPD' && write(root, true) ? out.join('') : null;
}

const emptySnapshot = (): Snapshot => ({ files: new Map(), streams: new Map() });
// A single-file index read while its stream is indexed: the index of one of
// the stream's files, or for WebM its initialization's exact byte range.
const indexRead = (initialization: boolean, uris: string[], start: number | null, end: number | null) =>
  initialization ? `init ${start} ${end} ${JSON.stringify(uris)}` : `index ${JSON.stringify(uris)}`;
const declares = (snapshot: Snapshot, uri: string, use: string) => {
  const uses = snapshot.files.get(uri);
  return uses === use || typeof uses === 'object' && uses.has(use);
};

// A live feed's rewind buffer (#974), as the policy sees it: each audited
// live manifest before the player reads it, each publication it admitted, a
// held body for one of the player's own whole-segment requests (noting the
// request either way), and each whole body the player fetched.
export interface DashLiveRewind {
  normalize(root: Element): void;
  declare(model: shaka.extern.Manifest): void;
  serve(uri: string): Uint8Array | undefined;
  fetched(uri: string, body: Uint8Array): void;
}

export function abemaMediaUri(raw: string): boolean {
  try {
    const uri = new URL(raw);
    return raw.length <= 2048 && uri.href === raw && uri.protocol === 'https:' && !uri.port &&
      !uri.username && !uri.password && !uri.search && !uri.hash &&
      /^[a-z0-9][a-z0-9-]{0,54}-abematv\.akamaized\.net$/.test(uri.hostname) &&
      /^[A-Za-z0-9_./~$-]+$/.test(uri.pathname);
  } catch { return false; }
}

export class AbemaDashPolicy {
  boundary: AbemaBoundary = 'NONE';
  auxiliaryReason?: AbemaAuxiliaryReason;
  http?: number;
  publicationStage: 'IDLE' | 'STREAMS' | 'INDEX' | 'REFERENCES' | 'FILTER' | 'PUBLISH' = 'IDLE';
  readonly lifetime = new AbortController();
  private readonly deadline: number;
  private current = emptySnapshot();
  private previous = emptySnapshot();
  private publication: Promise<void> = Promise.resolve();
  // The window of the stream being indexed (#1487): the reads admitted in
  // it, each of which must turn out to be that stream's own.
  private indexing?: { admitted: number; reads: Set<string> };
  // The last manifest the audit admitted, as the SDK will read it.
  private audited?: { bytes: Uint8Array; document: Document };
  private bytes = 0;
  private requests = 0;
  // The source's manifest loads so far, by the core's rule (#1373).
  private manifestLoads: DashManifestLoadHistory | null = null;
  private activeRequests = 0;
  private readonly receipts = new WeakMap<shaka.extern.Request, Receipt>();
  private readonly admitted = new WeakSet<shaka.extern.Request>();
  private readonly inflight = new Set<Receipt>();
  readonly counts = { manifest: 0, index: 0, initialization: 0, segment: 0, deniedDrm: 0 };
  // How the first failure's media request (manifest or segment) ended, if it
  // was one: without a usable answer or out of time (Android's
  // REQUEST_FAILED), or refused with an HTTP status other than 200 or 206
  // (Android's HTTP_REJECTED with that status) (#1263).
  private mediaEnd: AbemaMediaOutcome = { failure: 'NONE', http: 0 };
  // Whether a declared file named an origin pending approval (#1553), as
  // Android's CDN review marks it: the feed's failure is then
  // MEDIA_APPROVAL_REQUIRED, whatever else failed.
  private approvalNeeded = false;
  private readonly mediaTiming?: MediaRequestTiming;
  protected readonly admission?: DashAdmission;
  // A live source's rewind buffer (#974), and the media transport it records through.
  private rewind?: DashLiveRewind;
  private mediaFetch?: (url: string, init: RequestInit) => Promise<Response>;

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

  // A live source's rewind buffer (#974), before the player loads.
  attachRewind(rewind: DashLiveRewind): void {
    if (!this.dynamicSource || this.rewind) throw new Error('Rewind refused');
    this.rewind = rewind;
  }
  mediaApprovalNeeded(): boolean { return this.approvalNeeded; }

  // A declared file, by the declared-media rule; one it refuses on an
  // origin the core's CDN review leaves pending is remembered (#1553).
  private admitDeclared(uri: string): boolean {
    if (this.admitMedia(uri)) return true;
    if (abemaCdnReview(uri, 'declaredMedia', Date.now())?.decision === 'pending') this.approvalNeeded = true;
    return false;
  }

  fail(boundary: AbemaBoundary): never {
    if (this.boundary === 'NONE') this.boundary = boundary;
    this.lifetime.abort();
    throw new Error('Playback policy refused');
  }

  private auxiliary(reason: AbemaAuxiliaryReason): never {
    if (this.boundary === 'NONE') this.auxiliaryReason = reason;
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
    // Media3 and Shaka both find the root by its written name.
    if (document.documentElement.tagName !== 'MPD' || document.documentElement.namespaceURI !== 'urn:mpeg:dash:schema:mpd:2011' ||
        document.getElementsByTagName('parsererror').length) this.fail('MANIFEST');
    // The core's document limits (#1276), counted as Android's preflight
    // counts them: elements, depth with the root at 1, and attributes
    // without namespace declarations. Each attribute as written, namespace
    // declarations too, by the core's attribute rule (#1487).
    const nodes: [Element, number][] = [[document.documentElement, 1]];
    let count = 0;
    while (nodes.length) {
      const [element, depth] = nodes.pop()!;
      if (++count > limits.elements || depth > limits.depth ||
          [...element.attributes].filter(a => a.namespaceURI !== 'http://www.w3.org/2000/xmlns/').length > limits.attributes) this.fail('LIMIT');
      if (![...element.attributes].every(a => dashAttributeAllowed(a.name, a.value))) this.fail('MANIFEST');
      this.checkProtectionElement(element);
      for (const child of element.children) nodes.push([child, depth + 1]);
    }
    this.auditModel(document.documentElement, limits);
    this.audited = { bytes, document };
  }

  // The core's model rules (#1375), on the elements Android's Media3 parser
  // reads, by their written names: its periods and representations, each
  // base URL, each segment timeline's elements, and a Location naming the
  // manifest itself.
  private auditModel(root: Element, limits: DashAdmission): void {
    const children = (element: Element, name: string) => [...element.children].filter(child => child.tagName === name);
    const segmentKinds = ['SegmentBase', 'SegmentList', 'SegmentTemplate'];
    type Base = { kind: string; timescale?: string };
    let timeline = 0, baseUrls = 0, periods = 0, representations = 0;
    // Each level's base URLs: one for each absolute BaseURL and one for each
    // inherited per relative one; the inherited ones without any.
    const level = (element: Element, inherited: number) => {
      let resolved = 0;
      for (const base of children(element, 'BaseURL')) {
        // Media3's UriUtil.isAbsolute: a colon before any '/', '?' or '#'.
        const url = base.textContent ?? '', colon = url.indexOf(':');
        const limit = Math.min(...['/', '?', '#'].map(mark => url.indexOf(mark)).filter(at => at >= 0), url.length);
        const count = colon >= 0 && colon <= limit ? 1 : inherited;
        baseUrls = dashBaseUrlElement(baseUrls, inherited, count, limits) ?? this.fail('LIMIT');
        resolved += count;
      }
      return resolved || inherited;
    };
    // A segment template or list, inheriting its timescale from the
    // enclosing level's of the same kind, and its timeline.
    const segment = (element: Element, parent: Base | undefined, periodDuration: string | null): Base => {
      const base = { kind: element.tagName,
        timescale: element.getAttribute('timescale') ?? (parent?.kind === element.tagName ? parent.timescale : undefined) };
      if (base.kind === 'SegmentBase') return base;
      for (const list of children(element, 'SegmentTimeline')) {
        const entries = children(list, 'S');
        const expansion = dashSegmentTimelineExpansion({ prior: timeline, periodDuration, timescale: base.timescale,
          entries: entries.map(entry => ({ t: entry.getAttribute('t'), d: entry.getAttribute('d'), r: entry.getAttribute('r') })) },
        limits) ?? this.fail('LIMIT');
        timeline = expansion.count;
        // Shaka would expand an open-ended entry from its own inputs, without
        // this bound: each is written out as the elements Media3 makes of it,
        // and one it makes none of is removed, the next entry keeping its start.
        entries.forEach((entry, index) => {
          const { elements, start, open } = expansion.entries[index];
          if (open) {
            if (elements) entry.setAttribute('r', String(elements - 1));
            else {
              const next = entries[index + 1];
              if (next && !next.hasAttribute('t')) next.setAttribute('t', String(start));
              entry.remove();
            }
          }
        });
      }
      return base;
    };
    const top = level(root, 1);
    for (const location of children(root, 'Location')) {
      if (location.children.length || !dashLocationAllowed(this.manifest, location.textContent ?? '')) this.auxiliary('CHANGED_LOCATION');
    }
    for (const period of children(root, 'Period')) {
      periods++;
      const duration = period.getAttribute('duration'), periodUrls = level(period, top);
      let periodBase: Base | undefined;
      for (const child of period.children) {
        if (segmentKinds.includes(child.tagName)) periodBase = segment(child, undefined, duration);
        if (child.tagName !== 'AdaptationSet') continue;
        const adaptationUrls = level(child, periodUrls);
        let adaptationBase = periodBase;
        for (const item of child.children) {
          if (segmentKinds.includes(item.tagName)) adaptationBase = segment(item, adaptationBase, duration);
          if (item.tagName !== 'Representation') continue;
          representations++;
          level(item, adaptationUrls);
          for (const part of item.children) if (segmentKinds.includes(part.tagName)) segment(part, adaptationBase, duration);
        }
      }
    }
    if (!dashManifestShapeAllowed(periods, representations, limits)) this.fail('LIMIT');
  }

  // The manifest Shaka parses is written out from the audited document, with
  // its timelines written out, so Shaka reads only what the audit read
  // (#1487). Features Android's Media3 parser never reads are left out
  // (#1375): it uses the device's clock for every manifest, and does not
  // follow XLink, content steering, MPD patches, XInclude, a template's index,
  // timeline patterns, an index elsewhere than its file, or chunks.
  private withoutIgnoredFeatures(bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
    const audited = this.audited;
    this.audited = undefined;
    if (audited?.bytes !== bytes) this.fail('MANIFEST');
    // A live source's rewind buffer keeps the entries the provider dropped
    // while it holds their media (#974); a timeline the core refuses refuses
    // the manifest, as on Android.
    if (this.rewind) {
      try { this.rewind.normalize(audited.document.documentElement); } catch { this.fail('MANIFEST'); }
    }
    this.shakaProtection(audited.document.documentElement);
    return new TextEncoder().encode(shakaManifest(audited.document.documentElement) ?? this.fail('MANIFEST'));
  }
  // The protection the manifest Shaka parses declares, beyond what the
  // audited document declares: none for a clear policy.
  protected shakaProtection(_root: Element): void {}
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
    // it serves) counts toward the references, as Android's generated URLs.
    const files = new Map<string, Uses>(), interned = new Map<string, string>();
    let characters = 0, uses = 0;
    const add = (index: number, ref: shaka.media.InitSegmentReference | shaka.media.SegmentReference, kind: 'init' | 'media') => {
      const start = ref.getStartByte(), end = ref.getEndByte();
      if (!Number.isSafeInteger(start) || start < 0 || end !== null && (!Number.isSafeInteger(end) || end < start)) this.fail('RESOURCE');
      const uris = (ref as InitReference).getUris();
      if (!dashRepresentationBaseUrlsAllowed(uris.length, limits)) this.fail('RESOURCE');
      const text = `${index} ${kind} ${start} ${end ?? ''}`;
      let use = interned.get(text);
      if (use === undefined) interned.set(text, use = text);
      for (const uri of uris) {
        const prior = files.get(uri);
        if (prior === use || typeof prior === 'object' && prior.has(use)) continue;
        if (++uses > limits.generatedReferences) this.fail('RESOURCE');
        if (prior === undefined) {
          if (files.size >= limits.files || (characters += uri.length) > limits.urlChars ||
              !known?.files.has(uri) && !this.current.files.has(uri) && !this.admitDeclared(uri)) this.fail('RESOURCE');
          files.set(uri, use);
        } else if (typeof prior === 'object') prior.add(use); else files.set(uri, new Set([prior, use]));
      }
    };
    for (const [stream, index] of streams) {
      this.checkProtectionStream(stream);
      this.publicationStage = 'INDEX';
      const indexed = this.indexing = { admitted: 0, reads: new Set<string>() };
      try { await stream.createSegmentIndex(); }
      finally { this.indexing = undefined; }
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
        if (indexed.reads.size) {
          indexed.reads.delete(indexRead(false, ref.getUris(), null, null));
          if (initialization) indexed.reads.delete(indexRead(true, initialization.getUris(), initialization.getStartByte(), initialization.getEndByte()));
        }
      }
      // A read admitted while this stream was indexed that is not its own
      // file's index or initialization (#1487).
      if (indexed.reads.size) this.fail('EARLY_INDEX');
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
      // What the rewind buffer may hold and record. A declaration it could
      // not read only narrows its window.
      try { this.rewind?.declare(model); } catch { /* The next publication declares again. */ }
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
    context?: shaka.extern.RequestContext): Promise<'manifest' | 'index' | 'init' | 'media'> {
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
    const advanced = shaka.net.NetworkingEngine.AdvancedRequestType;
    if (!context?.stream) {
      // A single-file (SegmentBase) representation's index, which Shaka
      // reads while this policy builds the stream's declared files (#1375).
      // Android declares that index with the stream's files; here it is
      // admitted as it is read, in the window of the stream being indexed:
      // at most an index and, for WebM, its initialization, each an explicit
      // byte range of files the provider's rule admits. Each must then be
      // that stream's own (#1487). Waiting on our own publication would
      // deadlock it.
      const indexed = this.indexing;
      if (!indexed || ++indexed.admitted > 2 || context?.type !== advanced.MEDIA_SEGMENT && context?.type !== advanced.INIT_SEGMENT ||
          Object.keys(request.headers).length !== 1) this.fail('EARLY_INDEX');
      const [[name, value]] = Object.entries(request.headers);
      const range = typeof value === 'string' ? /^bytes=([0-9]+)-([0-9]+)$/.exec(value) : null;
      if (name.toLowerCase() !== 'range' || !range || !Number.isSafeInteger(Number(range[1])) || !Number.isSafeInteger(Number(range[2])) ||
          Number(range[2]) < Number(range[1]) || request.uris.some(uri => !this.admitDeclared(uri))) this.fail('EARLY_INDEX');
      indexed.reads.add(indexRead(context.type === advanced.INIT_SEGMENT, request.uris, Number(range[1]), Number(range[2])));
      this.issue(request, { kind: 'index', uris: JSON.stringify(request.uris), headers: JSON.stringify(Object.entries(request.headers)),
        owners: [], range: { start: Number(range[1]), end: Number(range[2]) } });
      return 'index';
    }
    if (this.indexing) this.fail('EARLY_INDEX');
    await this.settled();
    this.active();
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

  // The core's load limits (#1276) and rule (#1373), for each attempt at the
  // manifest, its retries (#1279) included. A live manifest refreshes for
  // the whole session, so only its rate is bounded.
  private manifestLoad(): void {
    const limits = this.admission;
    if (!limits) this.fail('LIMIT');
    const step = dashManifestLoad(this.manifestLoads, this.dynamicSource, this.now(), limits);
    this.manifestLoads = step.loads;
    if (!step.admitted) this.fail('LIMIT');
  }

  protected createMediaPlugin(fetcher = createClosedBrowserFetch((url, method) =>
    method === 'GET' && (url.href === this.manifest || this.admitMedia(url.href)))): shaka.extern.SchemePlugin {
    this.mediaFetch = fetcher;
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
        // The core's limit for its kind (#1357): refused once the requested
        // range, the declared length or the bytes received are more, as on Android.
        const maximum = uri === this.manifest ? this.mediaTiming!.manifestBytes : this.mediaTiming!.responseBytes;
        const declared = response.headers.get('content-length');
        if (ranged?.end != null && ranged.end - ranged.start + 1 > maximum ||
            declared !== null && /^[0-9]+$/.test(declared) && Number(declared) > maximum) {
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
        if (receipt.kind === 'manifest') { this.audit(data); data = this.withoutIgnoredFeatures(data); this.counts.manifest++; }
        // An index is read during publication, which waits for it.
        else if (receipt.kind === 'index') this.counts.index++;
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
          if (receipt.kind !== 'manifest' && receipt.kind !== 'index') await this.settled();
          this.unchanged(request, receipt, uri);
          if (_type !== (receipt.kind === 'manifest' ? shaka.net.NetworkingEngine.RequestType.MANIFEST : shaka.net.NetworkingEngine.RequestType.SEGMENT)) this.auxiliary('DISPATCH_TYPE');
          // A whole segment the rewind buffer holds is served from memory,
          // exactly as it was fetched, without a request (#974).
          const whole = this.rewind && (receipt.kind === 'media' || receipt.kind === 'init') && !receipt.range;
          const held = whole ? this.rewind!.serve(uri) : undefined;
          if (held) {
            await this.settled();
            this.unchanged(request, receipt, uri);
            this.counts[receipt.kind === 'init' ? 'initialization' : 'segment']++;
            if (request.streamDataCallback) await request.streamDataCallback(held);
            this.unchanged(request, receipt, uri);
            return { data: held, headers: {}, uri, originalUri: uri, originalRequest: request, status: 200, fromCache: true };
          }
          if (!this.providerLifetime && ++this.requests > 64) this.fail('LIMIT');
          owned = true;
          if (++this.activeRequests > 4) this.fail('LIMIT');
          this.inflight.add(receipt);
          // A failed attempt is tried again as the core's retry rule says
          // (#1279), each attempt with its own limits; the feed fails only
          // when the rule gives up.
          for (let failed = 1; ; failed++) {
            unanswered = false; answered = undefined; bodyArrived = false;
            try {
              const response = await attempt(receipt);
              // Only a complete, unranged body enters the rewind buffer.
              if (whole && response.status === 200 && response.data instanceof Uint8Array) this.rewind!.fetched(uri, response.data);
              return response;
            } catch (error) {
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

  // Fetches a declared segment for the rewind buffer (#974) through the
  // player's own media transport, admission, limits and retry rule, as
  // Android records through its player's data source. Undefined when it was
  // not completed; a recording never fails the feed or counts as its failure.
  async record(uri: string, signal: AbortSignal): Promise<Uint8Array | undefined> {
    const fetcher = this.mediaFetch, timing = this.mediaTiming;
    const stopped = () => signal.aborted || this.lifetime.signal.aborted;
    try {
      this.active();
      if (!fetcher || !timing || !this.rewind || stopped() || ![this.current, this.previous].some(snapshot => snapshot.files.has(uri)) ||
        !this.admitMedia(uri)) return undefined;
      for (let failed = 1; ; failed++) {
        let outcome: MediaAttemptOutcome = { kind: 'noAnswer' }, arrived = false, response: Response | undefined;
        const timer = new MediaRequestTimer(timing, true);
        try {
          response = await fetcher(uri, { method: 'GET', headers: {}, signal: AbortSignal.any([signal, this.lifetime.signal, timer.signal]) });
          timer.progressed();
          if (response.status !== 200) {
            outcome = { kind: 'answered', httpStatus: Number.isSafeInteger(response.status) && response.status >= 100 && response.status <= 599 ? response.status : 0 };
            throw new Error('Recording answered');
          }
          const declared = response.headers.get('content-length');
          if (declared !== null && /^[0-9]+$/.test(declared) && Number(declared) > timing.responseBytes) return undefined;
          const reader = response.body?.getReader();
          if (!reader) return undefined;
          const chunks: Uint8Array[] = [];
          let size = 0;
          try {
            for (;;) {
              const next = await reader.read();
              if (next.done) break;
              arrived = true; timer.progressed();
              size += next.value.byteLength;
              if (size > timing.responseBytes || chunks.length >= 4096) return undefined;
              chunks.push(next.value);
            }
          } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
          const body = new Uint8Array(size);
          let offset = 0;
          for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.length; }
          return stopped() || !size ? undefined : body;
        } catch {
          if (stopped()) return undefined;
          if (outcome.kind === 'noAnswer' && arrived) outcome = { kind: 'partialBody' };
        } finally { timer.stop(); try { await response?.body?.cancel(); } catch {} }
        const wait = mediaRetryDelay(this.retry, 'media', outcome, failed);
        if (wait === undefined || !await retryWait(wait, AbortSignal.any([signal, this.lifetime.signal]))) return undefined;
        this.active();
      }
    } catch { return undefined; }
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
