// Diagnostic events (#1206) as the core's structured fields: the shared
// core's diagnosticLine formats them as Android's logcat lines and redacts
// any value that is not a closed name, a bounded number or a flag. Hosts pass
// only closed values (enum names, HTTP statuses, ordinals, counts and
// durations), never URLs, tokens, account identifiers, titles or provider
// text.
//
// No DOM and no Node APIs: desktop main compiles this file too
// (tsconfig.shared.json) to log its own events and check the page's.
import type {
  DiagnosticField, DiagnosticKey, DiagnosticLimits, DiagnosticTag, DiagnosticValue, FeedSide, RouteDiagnostic, RouteService, RouteStartupProgress,
} from '../../../build/core/web/tachiai_core_web.js';

export type { DiagnosticField, DiagnosticKey, DiagnosticLimits, DiagnosticTag };

// A value as a host has it; null and undefined leave the field out.
export type DiagnosticInput = string | number | boolean | null | undefined;
export type DiagnosticEntries = readonly (readonly [DiagnosticKey, DiagnosticInput])[];

function value(input: string | number | boolean): DiagnosticValue {
  if (typeof input === 'boolean') return { kind: 'flag', value: input };
  if (typeof input === 'number') return Number.isSafeInteger(input) ? { kind: 'number', value: input } : { kind: 'name', value: '' };
  // Kebab-case values (some of the page's own reasons) read as camelCase.
  return { kind: 'name', value: input.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase()) };
}

// The fields in order, leaving out absent values. The core writes at most
// 16 of them and any name that is not closed REDACTED.
export function diagnosticFields(entries: DiagnosticEntries): DiagnosticField[] {
  const fields: DiagnosticField[] = [];
  for (const [key, input] of entries) {
    if (input === null || input === undefined) continue;
    fields.push({ key, value: value(input) });
  }
  return fields;
}

// The fields as the page sends them to the desktop app's main process,
// within the core's diagnostic_limits: the first `fields` of them, and a
// name too long to send as an empty one, which a line writes REDACTED as it
// would the long name.
export function diagnosticEventFields(limits: DiagnosticLimits, fields: readonly DiagnosticField[]): DiagnosticField[] {
  return fields.slice(0, limits.fields).map(field => field.value.kind === 'name' && field.value.value.length > limits.nameLength ?
    { key: field.key, value: { kind: 'name', value: '' } } : field);
}

// The route engine's closed route switch as Android's viewer writes it
// (#1380): the core picks the fields (viewer_route_switch_fields), written
// under ROUTE_SWITCH_TAG. A is the engine's feed 0 and B feed 1. Ordinals,
// slots and reasons, never route names.
export interface RouteSwitchCore {
  viewerRouteSwitchFields(diagnostic: RouteDiagnostic, slots: FeedSide[]): DiagnosticField[];
}
export const ROUTE_SWITCH_TAG: DiagnosticTag = 'viewer';
export function routeDiagnosticFields(core: RouteSwitchCore, diagnostic: RouteDiagnostic): DiagnosticField[] {
  const slots = diagnostic.feeds.flatMap((feed): FeedSide[] => feed === 0 ? ['a'] : feed === 1 ? ['b'] : []);
  return core.viewerRouteSwitchFields(diagnostic, slots);
}

// A route walk's step for one provider: the phase, the 1-based ordinal of
// the route last tried and the configured count, never the route's name.
export function routeProgressFields(service: RouteService, progress: RouteStartupProgress): DiagnosticField[] {
  return diagnosticFields([['provider', service], ['phase', progress.phase], ['route', progress.ordinal], ['count', progress.count],
    ['failure', progress.failure], ['exhausted', progress.exhausted || undefined]]);
}

// Whether a page's event has exactly the structured shape: one of `tags`
// (the core's diagnostic_page_tags) and, within the core's diagnostic_limits,
// fields of a key string and a name, a safe integer or a flag. The core
// checks the tag, the keys and every value again; nothing else, and never a
// free-text line, is accepted.
export function validDiagnosticEvent(limits: DiagnosticLimits, tags: readonly DiagnosticTag[], tag: unknown,
  fields: unknown): fields is DiagnosticField[] {
  if (typeof tag !== 'string' || !(tags as readonly string[]).includes(tag) || !Array.isArray(fields) || fields.length > limits.fields) return false;
  return fields.every(field => {
    if (!field || typeof field !== 'object' || Array.isArray(field)) return false;
    const { key, value } = field as Record<string, unknown>;
    if (Object.keys(field).length !== 2 || typeof key !== 'string' || key.length > limits.keyLength || !value || typeof value !== 'object') return false;
    const v = value as Record<string, unknown>;
    if (Object.keys(v).length !== 2) return false;
    return v.kind === 'name' ? typeof v.value === 'string' && v.value.length <= limits.nameLength
      : v.kind === 'number' ? Number.isSafeInteger(v.value)
      : v.kind === 'flag' && typeof v.value === 'boolean';
  });
}
