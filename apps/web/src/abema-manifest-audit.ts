// The shared core's ABEMA protected manifest audits (#1375,
// packages/core/src/provider/abema/manifest_audit.rs), for the ABEMA provider
// frame: its page runs the provider's pinned runtime and its policy does not
// let it compile the core's WebAssembly. Android calls the core.
// tests/abema-protected-media-rules.spec.ts runs every one of the core's vectors
// (conformance/provider/abema) against these, so they cannot drift.
//
// The document is read with the browser's XML parser. After a parse error the
// elements read before it are still visited in order, as the core's reader
// visits them, and an earlier refusal keeps its reason. Key IDs are never
// printed; nothing here reads an opaque payload or a licence URL.

export type AbemaInitializationReason = 'accepted' | 'noDefaultId' | 'declaration' | 'byteLimit' | 'elementLimit' | 'depthLimit' |
  'attributeLimit' | 'rootOrHierarchy' | 'protectionNamespaceOrScope' | 'schemeOrCipher' | 'idFormat' | 'zeroId' |
  'sameScopeConflict' | 'idLimit' | 'xmlMalformed';
export type AbemaInitialization = { reason: AbemaInitializationReason; periods: number; adaptationSets: number; protections: number;
  defaultIdDeclarations: number; cencProtections: number; cbcsProtections: number; otherProtections: number; kids: string[] };
export type AbemaProtectionShape = { namespace: string; scope: string; scheme: string; value: string | null };
export type AbemaProtectionMarker = { attribute: boolean; namespace: string; name: string; scopeNamespace: string; scope: string };
export type AbemaManifestTransitionVerdict = 'initialProtected' | 'sameProtection' | 'noDeclarations' | 'xmlRefused' |
  'protectionRefused' | 'idSetChanged' | 'protectedStartRequired';
export type AbemaManifestTransitions = { expectedKids: string[]; baseline: AbemaProtectionShape[] | null;
  baselineMarkers: AbemaProtectionMarker[]; verdict: AbemaManifestTransitionVerdict };
export type AbemaManifestTransition = { accepted: boolean; transitions: AbemaManifestTransitions };
// The core's dash_manifest_limits, which the frame receives.
export type AbemaManifestLimits = { bytes: number; elements: number; depth: number; attributes: number; keyIds: number };

const MPD = 'urn:mpeg:dash:schema:mpd:2011';
const CENC = 'urn:mpeg:cenc:2013';
const COMMON_SCHEME = 'urn:mpeg:dash:mp4protection:2011';
const XMLNS = 'http://www.w3.org/2000/xmlns/';
const XHTML = 'http://www.w3.org/1999/xhtml';
const ZERO_ID = '00000000-0000-0000-0000-000000000000';
const MAX_SHAPES = 32, MAX_MARKERS = 64, MAX_MARKER_UNITS = 256, MAX_SCHEME_UNITS = 256, MAX_VALUE_UNITS = 64;
// Java's \s, and Kotlin's whitespace for trim.
const JAVA_SPACE = /[ \t\n\x0b\f\r]/;
const KOTLIN_SPACE = /[\t\n\x0b\f\r\x1c-\x1f \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/;
const encoder = new TextEncoder();

// A `<!DOCTYPE` or `<!ENTITY` declaration anywhere, in any case, as
// Android's `<!\s*(?:DOCTYPE|ENTITY)\b` finds it.
function declaration(document: string): boolean {
  for (let at = document.indexOf('<!'); at >= 0; at = document.indexOf('<!', at + 1)) {
    let next = at + 2;
    while (next < document.length && JAVA_SPACE.test(document[next])) next++;
    for (const word of ['doctype', 'entity']) {
      if (document.slice(next, next + word.length).toLowerCase() !== word) continue;
      const after = document.slice(next + word.length).codePointAt(0);
      if (after === undefined || !/[\p{L}\p{N}_]/u.test(String.fromCodePoint(after))) return true;
    }
  }
  return false;
}

function canonicalUuid(text: string): string | undefined {
  return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(text) ? text.toLowerCase() : undefined;
}

function kotlinTrim(text: string): string {
  let start = 0, end = text.length;
  while (start < end && KOTLIN_SPACE.test(text[start])) start++;
  while (end > start && KOTLIN_SPACE.test(text[end - 1])) end--;
  return text.slice(start, end);
}

// Code point order, as the core compares strings.
function compare(a: string, b: string): number {
  const left = [...a], right = [...b];
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const difference = left[index].codePointAt(0)! - right[index].codePointAt(0)!;
    if (difference) return difference;
  }
  return left.length - right.length;
}

type Start = { namespace: string; local: string; attributes: { namespace: string; local: string; value: string }[];
  plain: (local: string) => string | undefined };
type Visit = { start?: Start; end?: true };

// The document's elements in order, as starts and ends, and whether it is well
// formed. A document after a parse error yields what was read before it.
function* read(document: string): Generator<Visit, boolean> {
  const parsed = new DOMParser().parseFromString(document, 'application/xml');
  const failed = parsed.getElementsByTagNameNS(XHTML, 'parsererror').length > 0;
  // A document whose root was never read is wrapped in the browser's own
  // error page: nothing of it was read.
  const root = failed && parsed.documentElement?.namespaceURI === XHTML ? null : parsed.documentElement;
  const stack: { element: Element; open: boolean }[] = root ? [{ element: root, open: false }] : [];
  while (stack.length) {
    const top = stack.pop()!;
    if (top.open) { yield { end: true }; continue; }
    const element = top.element;
    if (element.namespaceURI === XHTML && element.localName === 'parsererror') continue;
    const attributes = [...element.attributes].filter(attribute => attribute.namespaceURI !== XMLNS)
      .map(attribute => ({ namespace: attribute.namespaceURI ?? '', local: attribute.localName, value: attribute.value }));
    // Two attributes with one expanded name are not well formed, though a
    // browser may keep both.
    if (attributes.some((attribute, index) => attributes.slice(0, index)
      .some(earlier => earlier.namespace === attribute.namespace && earlier.local === attribute.local))) return false;
    yield { start: { namespace: element.namespaceURI ?? '', local: element.localName, attributes,
      plain: local => attributes.find(attribute => !attribute.namespace && attribute.local === local)?.value } };
    stack.push({ element, open: true });
    for (const child of [...element.children].reverse()) stack.push({ element: child, open: false });
  }
  return !failed && !!root;
}

class Refusal { readonly reason: AbemaInitializationReason; constructor(reason: AbemaInitializationReason) { this.reason = reason; } }

// A manifest's request initialization (the core's abema_request_initialization).
export function abemaRequestInitialization(document: string, limits: AbemaManifestLimits): AbemaInitialization {
  const counts = { periods: 0, adaptationSets: 0, protections: 0, defaultIdDeclarations: 0, cencProtections: 0, cbcsProtections: 0, otherProtections: 0 };
  const finish = (reason: AbemaInitializationReason, kids: string[] = []): AbemaInitialization => ({ reason, ...counts, kids });
  if (encoder.encode(document).length > limits.bytes) return finish('byteLimit');
  if (declaration(document)) return finish('declaration');
  const frames: { namespace: string; local: string; declared?: Set<string> }[] = [], kids: string[] = [];
  let elements = 0;
  const reader = read(document);
  try {
    for (let next = reader.next(); ; next = reader.next()) {
      if (next.done) {
        if (!next.value) return finish('xmlMalformed');
        return kids.length ? finish('accepted', kids) : finish('noDefaultId');
      }
      if (next.value.end) { frames.pop(); continue; }
      const element = next.value.start!;
      if (++elements > limits.elements) throw new Refusal('elementLimit');
      if (frames.length >= limits.depth) throw new Refusal('depthLimit');
      if (element.attributes.length > limits.attributes) throw new Refusal('attributeLimit');
      const dash = element.namespace === MPD;
      if (dash) {
        if (element.local === 'Period') counts.periods++;
        if (element.local === 'AdaptationSet') counts.adaptationSets++;
        if (element.local === 'ContentProtection') {
          counts.protections++;
          const scheme = element.plain('schemeIdUri'), value = element.plain('value');
          if (scheme === COMMON_SCHEME && value === 'cenc') counts.cencProtections++;
          else if (scheme === COMMON_SCHEME && value === 'cbcs') counts.cbcsProtections++;
          else counts.otherProtections++;
        }
      }
      const parent = frames.at(-1);
      const parentIs = (...names: string[]) => !!parent && parent.namespace === MPD && names.includes(parent.local);
      if (!parent) {
        if (!dash || element.local !== 'MPD') throw new Refusal('rootOrHierarchy');
      } else if (dash) {
        if (element.local === 'MPD' || element.local === 'Period' && !parentIs('MPD') ||
            element.local === 'AdaptationSet' && !parentIs('Period') ||
            element.local === 'Representation' && !parentIs('AdaptationSet')) throw new Refusal('rootOrHierarchy');
        if (element.local === 'ContentProtection' && !parentIs('AdaptationSet', 'Representation')) throw new Refusal('protectionNamespaceOrScope');
      }
      const ids = element.attributes.filter(attribute => attribute.local === 'default_KID');
      if (ids.length) {
        counts.defaultIdDeclarations = Math.min(counts.defaultIdDeclarations + ids.length, limits.elements);
        if (ids.length !== 1 || ids[0].namespace !== CENC || !dash || element.local !== 'ContentProtection' ||
            !parentIs('AdaptationSet', 'Representation')) throw new Refusal('protectionNamespaceOrScope');
        if (element.plain('schemeIdUri') !== COMMON_SCHEME || element.plain('value') !== 'cenc') throw new Refusal('schemeOrCipher');
        const raw = kotlinTrim(ids[0].value);
        const values = raw ? raw.split(JAVA_SPACE).filter(Boolean) : [''];
        if (values.length < 1 || values.length > limits.keyIds) throw new Refusal('idLimit');
        const declared = values.map(canonicalUuid);
        if (declared.some(kid => kid === undefined)) throw new Refusal('idFormat');
        if (declared.includes(ZERO_ID)) throw new Refusal('zeroId');
        const set = new Set(declared as string[]);
        const earlier = parent!.declared;
        if (earlier && (earlier.size !== set.size || [...set].some(kid => !earlier.has(kid)))) throw new Refusal('sameScopeConflict');
        parent!.declared = set;
        for (const kid of declared as string[]) if (!kids.includes(kid)) kids.push(kid);
        if (kids.length > limits.keyIds) throw new Refusal('idLimit');
      }
      frames.push({ namespace: element.namespace, local: element.local });
    }
  } catch (error) {
    if (error instanceof Refusal) return finish(error.reason);
    throw error;
  }
}

type Audit = { shapes: AbemaProtectionShape[]; markers: AbemaProtectionMarker[]; marked: boolean };
const shapeKey = (shape: AbemaProtectionShape) => JSON.stringify([shape.namespace, shape.scope, shape.scheme, shape.value]);
const markerKey = (marker: AbemaProtectionMarker) =>
  JSON.stringify([marker.attribute, marker.namespace, marker.name, marker.scopeNamespace, marker.scope]);
const compareShapes = (a: AbemaProtectionShape, b: AbemaProtectionShape) => compare(a.namespace, b.namespace) ||
  compare(a.scope, b.scope) || compare(a.scheme, b.scheme) ||
  (a.value === b.value ? 0 : a.value === null ? -1 : b.value === null ? 1 : compare(a.value, b.value));
const compareMarkers = (a: AbemaProtectionMarker, b: AbemaProtectionMarker) => Number(a.attribute) - Number(b.attribute) ||
  compare(a.namespace, b.namespace) || compare(a.name, b.name) || compare(a.scopeNamespace, b.scopeNamespace) || compare(a.scope, b.scope);

// Every protection shape and DRM marker, with MPD lookalikes in other
// namespaces refused. Undefined refuses the manifest.
function protectionAudit(document: string, limits: AbemaManifestLimits): Audit | undefined {
  if (encoder.encode(document).length > limits.bytes || declaration(document)) return undefined;
  const frames: [string, string][] = [], shapes = new Map<string, AbemaProtectionShape>(), markers = new Map<string, AbemaProtectionMarker>();
  let marked = false;
  const units = (text: string) => text.length;
  const reader = read(document);
  for (let next = reader.next(); ; next = reader.next()) {
    if (next.done) return next.value ? { shapes: [...shapes.values()].sort(compareShapes), markers: [...markers.values()].sort(compareMarkers), marked } : undefined;
    if (next.value.end) { frames.pop(); continue; }
    const element = next.value.start!, { namespace, local } = element;
    if (frames.length >= limits.depth) return undefined;
    if (['MPD', 'Period', 'AdaptationSet', 'Representation'].includes(local) && namespace !== MPD) return undefined;
    if (local === 'ContentProtection') {
      marked = true;
      const parent = frames.at(-1);
      if (!parent || namespace !== MPD || parent[0] !== MPD || !['AdaptationSet', 'Representation'].includes(parent[1])) return undefined;
      const scheme = element.plain('schemeIdUri'), value = element.plain('value');
      if (scheme === undefined || !scheme || units(scheme) > MAX_SCHEME_UNITS || value !== undefined && units(value) > MAX_VALUE_UNITS) return undefined;
      const shape = { namespace, scope: parent[1], scheme, value: value ?? null };
      shapes.set(shapeKey(shape), shape);
      if (shapes.size > MAX_SHAPES) return undefined;
    }
    const marker = (attribute: boolean, markerNamespace: string, name: string, scope: [string, string]): boolean => {
      if ([markerNamespace, name, ...scope].some(part => units(part) > MAX_MARKER_UNITS)) return false;
      marked = true;
      const value = { attribute, namespace: markerNamespace, name, scopeNamespace: scope[0], scope: scope[1] };
      markers.set(markerKey(value), value);
      return markers.size <= MAX_MARKERS;
    };
    if (namespace === CENC || ['pssh', 'pro', 'laurl', 'license', 'protectionheader'].includes(local.toLowerCase())) {
      if (!marker(false, namespace, local, frames.at(-1) ?? ['', ''])) return undefined;
    }
    for (const attribute of element.attributes) {
      const lowered = attribute.local.toLowerCase();
      if ((lowered === 'default_kid' || lowered === 'kid' || attribute.namespace === CENC) &&
          !marker(true, attribute.namespace, attribute.local, [namespace, local])) return undefined;
    }
    frames.push([namespace, local]);
  }
}

// Transitions bound to these key IDs (the core's abema_manifest_transitions).
export function abemaManifestTransitions(expectedKids: string[], limits: AbemaManifestLimits): AbemaManifestTransitions | undefined {
  const kids = expectedKids.map(canonicalUuid);
  if (kids.some(kid => kid === undefined)) return undefined;
  const set = [...new Set(kids as string[])].sort(compare);
  if (!set.length || set.length > limits.keyIds || set.includes(ZERO_ID)) return undefined;
  return { expectedKids: set, baseline: null, baselineMarkers: [], verdict: 'protectedStartRequired' };
}

// Whether a live manifest refresh may replace the one playing (the core's
// abema_manifest_transition).
export function abemaManifestTransition(transitions: AbemaManifestTransitions, document: string,
  limits: AbemaManifestLimits): AbemaManifestTransition {
  const next: AbemaManifestTransitions = { ...transitions };
  const decide = (verdict: AbemaManifestTransitionVerdict, accepted: boolean): AbemaManifestTransition => {
    next.verdict = verdict; return { accepted, transitions: next };
  };
  const initialization = abemaRequestInitialization(document, limits);
  if (initialization.reason !== 'accepted' && initialization.reason !== 'noDefaultId') return decide('xmlRefused', false);
  const audit = protectionAudit(document, limits);
  if (!audit) return decide('protectionRefused', false);
  if (initialization.reason === 'noDefaultId') {
    if (audit.marked) return decide('protectionRefused', false);
    if (!transitions.baseline) return decide('protectedStartRequired', false);
    return decide('noDeclarations', true);
  }
  const kids = new Set(initialization.kids);
  if (kids.size !== transitions.expectedKids.length || transitions.expectedKids.some(kid => !kids.has(kid))) return decide('idSetChanged', false);
  if (transitions.baseline) {
    const shapes = new Set(transitions.baseline.map(shapeKey)), markers = new Set(transitions.baselineMarkers.map(markerKey));
    const known = audit.shapes.every(shape => shapes.has(shapeKey(shape))) && audit.markers.every(marker => markers.has(markerKey(marker)));
    return known ? decide('sameProtection', true) : decide('protectionRefused', false);
  }
  next.baseline = audit.shapes; next.baselineMarkers = audit.markers;
  return decide('initialProtected', true);
}

// The standard version-1 common-system PSSH for these key IDs, as lowercase
// hexadecimal (the core's abema_common_pssh_hex).
export function abemaCommonPsshHex(kids: string[], limits: AbemaManifestLimits): string | undefined {
  const canonical = kids.map(canonicalUuid);
  if (canonical.some(kid => kid === undefined)) return undefined;
  const distinct = new Set(canonical as string[]);
  if (!canonical.length || canonical.length > limits.keyIds || distinct.size !== canonical.length || distinct.has(ZERO_ID)) return undefined;
  const hex32 = (value: number) => value.toString(16).padStart(8, '0');
  return hex32(36 + 16 * canonical.length) + '70737368' + '01000000' + '1077efecc0b24d02ace33c1e52e2fb4b' + hex32(canonical.length) +
    (canonical as string[]).map(kid => kid.replaceAll('-', '')).join('') + hex32(0);
}
