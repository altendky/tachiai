// The shared core's rules for what a DASH manifest's model may hold (#1375,
// from Android's BoundedDashManifestParser), for the provider frame, which
// cannot compile the core: its segment timelines, base URLs, periods,
// representations, Location and attribute values. tests/abema-protected-media-rules.spec.ts runs
// every one of the core's vectors (conformance/feed/dash-*.json) against it.
// Numbers are read as Java reads them, so the timeline's arithmetic is in
// 64-bit integers, wrapping where Java's does.
export type DashModelLimits = Readonly<{ files: number; periods: number; representations: number; baseUrls: number;
  baseUrlElements: number }>;
export type DashSegmentTimelineEntry = { t?: string | null; d?: string | null; r?: string | null };
export type DashSegmentTimelineInput = { prior: number; entries: readonly DashSegmentTimelineEntry[];
  periodDuration?: string | null; timescale?: string | null };

const LONG_MIN = -(2n ** 63n), LONG_MAX = 2n ** 63n - 1n, TIME_UNSET = LONG_MIN + 1n;
const wrap = (value: bigint) => BigInt.asIntN(64, value);
const saturate = (value: bigint) => value > LONG_MAX ? LONG_MAX : value < LONG_MIN ? LONG_MIN : value;
// Java's integer division and remainder truncate, as BigInt's do.
const javaDiv = (a: bigint, b: bigint) => wrap(a / b);
const javaRem = (a: bigint, b: bigint) => a % b;

// One more segment timeline element after `prior`: its duration positive and
// the manifest's elements at most `files`.
export function dashTimelineElement(prior: number, duration: number | bigint, limits: DashModelLimits): number | undefined {
  const count = prior + 1;
  return prior >= 0 && Number.isSafeInteger(count) && duration > 0 && count <= limits.files ? count : undefined;
}

// Java's Long.parseLong, ASCII digits only.
function javaLong(text: string): bigint | undefined {
  if (!/^[+-]?[0-9]+$/.test(text)) return undefined;
  const value = BigInt(text.startsWith('+') ? text.slice(1) : text);
  return value < LONG_MIN || value > LONG_MAX ? undefined : value;
}

// Java's Integer.parseInt, ASCII digits only.
function javaInt(text: string): number | undefined {
  const value = javaLong(text);
  return value === undefined || value < -(2n ** 31n) || value >= 2n ** 31n ? undefined : Number(value);
}

// Java's Double.parseDouble for decimal numbers; hexadecimal ones are refused.
function javaDouble(text: string): number | undefined {
  let at = 0, end = text.length;
  while (at < end && text.charCodeAt(at) <= 32) at++;
  while (end > at && text.charCodeAt(end - 1) <= 32) end--;
  const trimmed = text.slice(at, end);
  const sign = trimmed[0] === '-' || trimmed[0] === '+' ? trimmed[0] : '', body = trimmed.slice(sign.length);
  if (!trimmed.length) return undefined;
  let magnitude: number;
  if (body === 'NaN') magnitude = NaN;
  else if (body === 'Infinity') magnitude = Infinity;
  else {
    const number = /[fFdD]$/.test(body) ? body.slice(0, -1) : body;
    if (!/^([0-9]*)(\.[0-9]*)?([eE][+-]?[0-9]+)?$/.test(number) || !/[0-9]/.test(number.split(/[eE]/)[0])) return undefined;
    magnitude = Number(number);
  }
  return sign === '-' ? -magnitude : magnitude;
}

// A double converted to a long as Java converts it: NaN is 0, beyond is the bound.
function javaLongOf(value: number): bigint {
  if (Number.isNaN(value)) return 0n;
  if (value >= 2 ** 63) return LONG_MAX;
  if (value <= -(2 ** 63)) return LONG_MIN;
  return BigInt(Math.trunc(value));
}

// Media3's Util.parseXsDuration in milliseconds.
function xsDurationMs(text: string): bigint | undefined {
  const parts = /^(-)?P(([0-9]*)Y)?(([0-9]*)M)?(([0-9]*)D)?(T(([0-9]*)H)?(([0-9]*)M)?(([0-9.]*)S)?)?$/.exec(text);
  if (!parts || parts[0] !== text) {
    const hours = javaDouble(text);
    return hours === undefined ? undefined : javaLongOf(hours * 3600 * 1000);
  }
  let seconds = 0;
  for (const [index, unit] of [[3, 31556908.8], [5, 2629739], [7, 86400], [10, 3600], [12, 60], [14, 1]] as const) {
    if (parts[index] === undefined) continue;
    const value = javaDouble(parts[index]);
    if (value === undefined) return undefined;
    seconds += value * unit;
  }
  const ms = javaLongOf(seconds * 1000);
  return parts[1] ? wrap(-ms) : ms;
}

// Guava's LongMath.gcd, which refuses a negative operand.
function gcd(a: bigint, b: bigint): bigint | undefined {
  if (a < 0n || b < 0n) return undefined;
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}

// Media3's Util.scaleLargeValue rounding down; undefined where it throws.
function scaleLargeValue(value: bigint, multiplier: bigint, divisor: bigint): bigint | undefined {
  if (value === 0n || multiplier === 0n) return 0n;
  const divide = (numerator: bigint, by: bigint) => by === 0n ? undefined : javaDiv(numerator, by);
  if (divisor >= multiplier && javaRem(divisor, multiplier) === 0n) return divide(value, javaDiv(divisor, multiplier));
  if (divisor < multiplier && javaRem(multiplier, divisor) === 0n) return saturate(value * javaDiv(multiplier, divisor));
  if (divisor >= value && javaRem(divisor, value) === 0n) return divide(multiplier, javaDiv(divisor, value));
  if (divisor < value && javaRem(value, divisor) === 0n) return saturate(multiplier * javaDiv(value, divisor));
  let numerator = saturate(value * multiplier);
  if (numerator !== LONG_MAX && numerator !== LONG_MIN) return divide(numerator, divisor);
  const abs = (number: bigint) => wrap(number < 0n ? -number : number);
  let common = gcd(abs(multiplier), abs(divisor));
  if (common === undefined) return undefined;
  multiplier = javaDiv(multiplier, common); divisor = javaDiv(divisor, common);
  common = gcd(abs(value), abs(divisor));
  if (common === undefined) return undefined;
  value = javaDiv(value, common); divisor = javaDiv(divisor, common);
  numerator = saturate(value * multiplier);
  if (numerator !== LONG_MAX && numerator !== LONG_MIN) return divide(numerator, divisor);
  const result = Number(value) * (Number(multiplier) / Number(divisor));
  if (result > 2 ** 63) return LONG_MAX;
  if (result < -(2 ** 63)) return LONG_MIN;
  return Number.isFinite(result) && result < 2 ** 63 ? BigInt(Math.trunc(result)) : undefined;
}

// The manifest's elements after one segment timeline, its entries expanded
// as Media3's parseSegmentTimeline expands them and each counted by
// dashTimelineElement; undefined refuses the manifest.
export function dashSegmentTimeline(input: DashSegmentTimelineInput, limits: DashModelLimits): number | undefined {
  return dashSegmentTimelineExpansion(input, limits)?.count;
}

// Each entry's expansion: how many elements Media3 makes of it (none when
// at most zero) and the time it starts at.
export type DashSegmentTimelineEntryExpansion = { elements: number; start: bigint; open: boolean };

// dashSegmentTimeline, with each entry's expansion, so that a page can
// write out an open-ended entry (a negative `r`) as the elements Media3
// makes of it.
export function dashSegmentTimelineExpansion(input: DashSegmentTimelineInput, limits: DashModelLimits):
  { count: number; entries: DashSegmentTimelineEntryExpansion[] } | undefined {
  const timescale = input.timescale == null ? 1n : javaLong(input.timescale);
  const periodMs = input.periodDuration == null ? TIME_UNSET : xsDurationMs(input.periodDuration);
  if (timescale === undefined || periodMs === undefined) return undefined;
  let count: number | undefined = input.prior, elapsed = 0n;
  let previous: { duration: bigint; repeat: number } | undefined;
  const entries: DashSegmentTimelineEntryExpansion[] = [];
  const expand = (start: bigint, duration: bigint, repeat: number, end: bigint): bigint | undefined => {
    let elements: number;
    if (repeat >= 0) elements = (repeat + 1) | 0;
    else {
      if (duration === 0n) return undefined;
      elements = Number(BigInt.asIntN(32, javaDiv(wrap(wrap(wrap(end - start) + duration) - 1n), duration)));
    }
    entries.push({ elements: Math.max(elements, 0), start, open: repeat < 0 });
    let time = start;
    for (let index = 0; index < elements; index++) {
      count = dashTimelineElement(count!, duration, limits);
      if (count === undefined) return undefined;
      time = wrap(time + duration);
    }
    return time;
  };
  for (const entry of input.entries) {
    const start = entry.t == null ? TIME_UNSET : javaLong(entry.t);
    if (start === undefined) return undefined;
    if (previous) {
      const next = expand(elapsed, previous.duration, previous.repeat, start);
      if (next === undefined) return undefined;
      elapsed = next;
    }
    if (start !== TIME_UNSET) elapsed = start;
    const duration = entry.d == null ? TIME_UNSET : javaLong(entry.d);
    const repeat = entry.r == null ? 0 : javaInt(entry.r);
    if (duration === undefined || repeat === undefined) return undefined;
    previous = { duration, repeat };
  }
  if (previous) {
    const end = scaleLargeValue(periodMs, timescale, 1000n);
    if (end === undefined || expand(elapsed, previous.duration, previous.repeat, end) === undefined) return undefined;
  }
  return count === undefined ? undefined : { count, entries };
}

// One more BaseURL element after `prior`: the manifest's at most
// baseUrlElements, and the base URLs it resolves against and to at most baseUrls.
export function dashBaseUrlElement(prior: number, inherited: number, resolved: number, limits: DashModelLimits): number | undefined {
  const count = prior + 1;
  return prior >= 0 && count <= limits.baseUrlElements && inherited >= 0 && inherited <= limits.baseUrls &&
    resolved >= 0 && resolved <= limits.baseUrls ? count : undefined;
}

// Whether a manifest may hold this many periods and representations.
export function dashManifestShapeAllowed(periods: number, representations: number, limits: DashModelLimits): boolean {
  return periods >= 1 && periods <= limits.periods && representations >= 0 && representations <= limits.representations;
}

// Whether a representation, or a segment it serves, may have this many base URLs.
export function dashRepresentationBaseUrlsAllowed(count: number, limits: DashModelLimits): boolean {
  return count >= 1 && count <= limits.baseUrls;
}

// Whether a manifest may hold one attribute (#1487), its name as written and
// its value as XML decodes it: not both `"` and `'`, and no character
// reference Shaka's htmlUnescape decodes left in a media, initialization or
// sourceURL value.
const URL_ATTRIBUTES = new Set(['media', 'initialization', 'sourceURL']);
const CHARACTER_REFERENCE = /&(?:amp|lt|gt|quot|apos|nbsp|lrm|rlm|#[xX]?[0-9a-fA-F]+);/;
export function dashAttributeAllowed(name: string, value: string): boolean {
  return !(value.includes('"') && value.includes("'") || URL_ATTRIBUTES.has(name) && CHARACTER_REFERENCE.test(value));
}

type UriParts = { scheme?: string; authority?: string; path: string; query?: string; fragment?: string };

// RFC 3986 appendix B.
function uriParts(text: string): UriParts {
  const hash = text.indexOf('#'), beforeFragment = hash < 0 ? text : text.slice(0, hash);
  const question = beforeFragment.indexOf('?'), rest0 = question < 0 ? beforeFragment : beforeFragment.slice(0, question);
  const colon = rest0.indexOf(':');
  const schemed = colon > 0 && !rest0.slice(0, colon).includes('/');
  const rest = schemed ? rest0.slice(colon + 1) : rest0;
  let authority: string | undefined, path = rest;
  if (rest.startsWith('//')) {
    const after = rest.slice(2), slash = after.indexOf('/'), end = slash < 0 ? after.length : slash;
    authority = after.slice(0, end); path = after.slice(end);
  }
  return { scheme: schemed ? rest0.slice(0, colon) : undefined, authority, path,
    query: question < 0 ? undefined : beforeFragment.slice(question + 1), fragment: hash < 0 ? undefined : text.slice(hash + 1) };
}

// RFC 3986 section 5.2.4.
function removeDotSegments(path: string): string {
  let input = path;
  const output: string[] = [];
  while (input.length) {
    if (input.startsWith('../')) input = input.slice(3);
    else if (input.startsWith('./')) input = input.slice(2);
    else if (input.startsWith('/./')) input = input.slice(2);
    else if (input === '/.') input = '/';
    else if (input.startsWith('/../') || input === '/..') { input = input === '/..' ? '/' : input.slice(3); output.pop(); }
    else if (input === '.' || input === '..') input = '';
    else {
      const start = input.startsWith('/') ? 1 : 0, slash = input.indexOf('/', start), end = slash < 0 ? input.length : slash;
      output.push(input.slice(0, end)); input = input.slice(end);
    }
  }
  return output.join('');
}

// RFC 3986 section 5.2.2, strictly.
function resolve(base: UriParts, reference: UriParts): UriParts {
  if (reference.scheme !== undefined || reference.authority !== undefined) {
    return { scheme: reference.scheme ?? base.scheme, authority: reference.authority, path: removeDotSegments(reference.path),
      query: reference.query, fragment: reference.fragment };
  }
  let path: string, query = reference.query;
  if (!reference.path) { path = base.path; query = reference.query ?? base.query; }
  else if (reference.path.startsWith('/')) path = removeDotSegments(reference.path);
  else {
    const merged = base.authority !== undefined && !base.path ? '/' + reference.path :
      base.path.slice(0, base.path.lastIndexOf('/') + 1) + reference.path;
    path = removeDotSegments(merged);
  }
  return { scheme: base.scheme, authority: base.authority, path, query, fragment: reference.fragment };
}

// RFC 3986 section 5.3.
const uriText = (parts: UriParts) => (parts.scheme !== undefined ? parts.scheme + ':' : '') +
  (parts.authority !== undefined ? '//' + parts.authority : '') + parts.path +
  (parts.query !== undefined ? '?' + parts.query : '') + (parts.fragment !== undefined ? '#' + parts.fragment : '');

// Characters Java's URI accepts.
function javaUriText(text: string): boolean {
  for (let index = 0; index < text.length;) {
    const point = text.codePointAt(index)!, character = String.fromCodePoint(point);
    if (character === '%') {
      if (!/^[0-9A-Fa-f]{2}$/.test(text.slice(index + 1, index + 3))) return false;
    } else if ('"<>\\^`{|}'.includes(character)) return false;
    else if (point < 0x80) { if (point <= 0x20 || point === 0x7f) return false; }
    else if (/^[\p{Cc}\p{White_Space}]$/u.test(character)) return false;
    index += character.length;
  }
  return true;
}

// A key equal for URIs Java's URI.equals finds equal.
function javaUriKey(text: string): string {
  const parts = uriParts(text);
  const escapes = (part: string) => part.replace(/%(.{0,2})/gs, (_, hex: string) => '%' + hex.toUpperCase());
  let authority = '';
  if (parts.authority !== undefined) {
    const at = parts.authority.lastIndexOf('@');
    authority = escapes(parts.authority.slice(0, at + 1)) + parts.authority.slice(at + 1).toLowerCase();
  }
  return [escapes(parts.path), (parts.scheme ?? '').toLowerCase(), authority, escapes(parts.query ?? ''), escapes(parts.fragment ?? '')]
    .join('|');
}

// Whether a manifest's Location names the manifest itself.
export function dashLocationAllowed(manifest: string, location: string): boolean {
  const base = uriParts(manifest);
  if (base.scheme === undefined || !javaUriText(manifest)) return false;
  const resolved = uriText(resolve(base, uriParts(location)));
  return javaUriText(resolved) && javaUriKey(resolved) === javaUriKey(manifest);
}
