import { modelError, wellFormed, withHandle, type TachiaiModel } from './app-model.js';
import { renderText } from './core-text.js';

// Route profiles are parsed by the shared model (packages/model), with
// Android's rules: new imports are admitted (including WireGuard's DNS and
// MTU rules), and stored profiles are restored with parse rules only.
// Parsing never opens a socket, executes an option, or verifies a
// certificate/tunnel.
export type AppRouteKind = 'http-connect' | 'socks5' | 'wireguard' | 'openvpn' | 'openconnect';
export type AppRouteFailure = 'SIZE' | 'TEXT' | 'FORMAT' | 'OPTION' | 'PEERS' | 'VALUE' | 'DNS' | 'STORAGE' | 'LIMIT' | 'NAME' | 'MISSING' | 'CONFLICT' | 'KIND';
// A refused import carries the model's English (route_import_failure_text,
// or route_kind_unavailable_text for a kind this desktop build does not run).
// A store failure carries only its category: the Routes screen shows
// Android's save, read or delete failure for it.
export class AppRouteError extends Error {
  constructor(readonly category: AppRouteFailure, message: string = category) { super(message); this.name = 'AppRouteError'; }
}
// A kind this desktop build does not run (UX-016), in the model's English.
export const appRouteKindUnavailable = (model: TachiaiModel) => new AppRouteError('KIND', renderText(model.routeKindUnavailableText()));
// A configuration that could not be read at all (Android's): the model's
// route_import_unreadable_text, which the Routes screen shows once the model
// has loaded. This copy, which a test compares, is for when it could not load.
export const APP_ROUTE_UNREADABLE = 'Could not read the configuration. Try sharing the downloaded file again, or use Import file.';
export function failAppRoute(category: AppRouteFailure): never { throw new AppRouteError(category); }
const secret = new WeakMap<AppRouteImport, string>();
// publicKey: a WireGuard route's public key, as `wg pubkey` prints it: a
// non-secret key to match against the provider's list. Null for other kinds.
export class AppRouteImport {
  constructor(readonly kind: AppRouteKind, readonly endpoint: string, readonly publicKey: string | null, configuration: string) {
    secret.set(this, configuration); Object.freeze(this);
  }
  toJSON() { return { kind: this.kind, endpoint: this.endpoint }; }
  toString() { return `AppRouteImport(${this.kind}, secrets hidden)`; }
}
// Private adapter/store boundary only. Never place this result in public app
// configuration, UI state, messages, URLs or diagnostics.
export function privateAppRouteConfiguration(profile: AppRouteImport): string {
  const value = secret.get(profile); if (value === undefined) failAppRoute('VALUE'); return value;
}

type ModelRouteKind = ReturnType<TachiaiModel['routeKinds']>[number];
type ModelImportText = Parameters<TachiaiModel['routeImportFailureText']>;
type ModelRouteError = { kind: 'refused'; category: ModelImportText[0]; detail: ModelImportText[1] };
// The model's kinds (route_kinds), by their tokens, in its order; a test
// compares the two, so the list is there before the model loads.
export const APP_ROUTE_KINDS: readonly AppRouteKind[] = ['wireguard', 'http-connect', 'socks5', 'openvpn', 'openconnect'];
// A kind's model value from its token (route_kind_from_token).
const modelKind = (model: TachiaiModel, kind: AppRouteKind): ModelRouteKind => model.routeKindFromToken(kind)!;
// The app's spelling of a model route kind, its token (route_kind_token);
// undefined for a kind it does not run.
export const appKind = (model: TachiaiModel, kind: ModelRouteKind): AppRouteKind | undefined => {
  const value = model.routeKindToken(kind);
  return (APP_ROUTE_KINDS as readonly string[]).includes(value) ? value as AppRouteKind : undefined;
};
const modelKinds = (model: TachiaiModel, kinds: readonly AppRouteKind[]) => kinds.map(kind => modelKind(model, kind));
// A refused import with the core's English (Android's wording) for the
// offered kinds.
function refusal(model: TachiaiModel, category: ModelImportText[0], detail: ModelImportText[1], offered: readonly AppRouteKind[]): AppRouteError {
  const failure = detail === 'wireGuardDnsNotRouted' ? 'DNS' :
    (['SIZE', 'TEXT', 'FORMAT', 'OPTION', 'PEERS', 'VALUE'] as const).find(known => known === category.toUpperCase()) ?? 'VALUE';
  return new AppRouteError(failure, renderText(model.routeImportFailureText(category, detail, modelKinds(model, offered))));
}
// A configuration refused before the model reads it: too large, or not text.
export function appRouteRefusal(model: TachiaiModel, category: 'size' | 'text', offered: readonly AppRouteKind[] = APP_ROUTE_KINDS): AppRouteError {
  return refusal(model, category, 'general', offered);
}
// The model's refusal. A kind this desktop build does not run keeps its own
// message (UX-016).
function routeFailure(model: TachiaiModel, error: unknown, offered: readonly AppRouteKind[]): AppRouteError {
  const refused = modelError<ModelRouteError>(error, 'RouteImportError');
  if (!refused) return refusal(model, 'value', 'general', offered);
  return refused.category === 'kind' ? appRouteKindUnavailable(model) : refusal(model, refused.category, refused.detail, offered);
}
function bytes(model: TachiaiModel, input: Uint8Array | string, offered: readonly AppRouteKind[]): Uint8Array {
  if (typeof input !== 'string') { if (!(input instanceof Uint8Array)) throw appRouteRefusal(model, 'text', offered); return input; }
  // The binding would replace a lone surrogate; refuse it as text instead.
  if (!wellFormed(input)) throw appRouteRefusal(model, 'text', offered);
  return new TextEncoder().encode(input);
}
type ParsedRoute = ReturnType<TachiaiModel['admitRouteImport']>;
// A parsed route's public part and private configuration; the caller frees the handle.
export function appRouteFromParsed(model: TachiaiModel, handle: ParsedRoute): AppRouteImport {
  const info = model.parsedRouteInfo(handle), kind = appKind(model, info.kind);
  if (!kind) throw appRouteKindUnavailable(model);
  return new AppRouteImport(kind, info.endpoint, info.publicKey, model.revealRouteConfiguration(handle));
}
function route(model: TachiaiModel, offered: readonly AppRouteKind[], parse: () => ParsedRoute): AppRouteImport {
  let parsed: ParsedRoute;
  try { parsed = parse(); } catch (error) { throw routeFailure(model, error, offered); }
  return withHandle(parsed, handle => appRouteFromParsed(model, handle));
}
// The model's parsed route of a new import, for a store to save; the caller frees it.
export function admitAppRoute(model: TachiaiModel, input: Uint8Array | string, offered: readonly AppRouteKind[] = APP_ROUTE_KINDS): ParsedRoute {
  const data = bytes(model, input, offered);
  try { return model.admitRouteImport(data, modelKinds(model, offered)); }
  catch (error) { throw routeFailure(model, error, offered); }
  finally { if (data !== input) data.fill(0); }
}
// A new import: Android's import and admit rules, then whether this host
// runs its kind (`offered`, all kinds unless a host offers fewer).
export function parseAppRoute(model: TachiaiModel, input: Uint8Array | string, offered: readonly AppRouteKind[] = APP_ROUTE_KINDS): AppRouteImport {
  const data = bytes(model, input, offered);
  try { return route(model, offered, () => model.admitRouteImport(data, modelKinds(model, offered))); }
  finally { if (data !== input) data.fill(0); }
}
// A stored profile of `kind`: parse rules only, so a profile saved before a
// rule tightened (or in an older canonical spelling) stays usable.
export function restoreAppRoute(model: TachiaiModel, kind: AppRouteKind, configuration: string): AppRouteImport {
  const data = bytes(model, configuration, APP_ROUTE_KINDS);
  try { return route(model, APP_ROUTE_KINDS, () => model.restoreRoute(modelKind(model, kind), data)); } finally { data.fill(0); }
}
// The core's route text (Android's): a kind's title, the import field's
// label and the Routes help, for the kinds this host offers.
export const appRouteTitle = (model: TachiaiModel, kind: AppRouteKind) => renderText(model.routeKindTitle(modelKind(model, kind)));
export const appRouteLabel = (model: TachiaiModel, offered: readonly AppRouteKind[]) => renderText(model.routeImportLabelText(modelKinds(model, offered)));
export const appRouteHelp = (model: TachiaiModel, offered: readonly AppRouteKind[]) => renderText(model.routeImportHelpText(modelKinds(model, offered)));
// A route name: the model's text rule up to its route-name limit (Android's
// validConnectionName), shared by the web app and desktop main.
export const validAppRouteName = (model: TachiaiModel, value: unknown): value is string => typeof value === 'string' && wellFormed(value) &&
  model.textProblem(value, model.modelLimits().maxRouteName) === null;
