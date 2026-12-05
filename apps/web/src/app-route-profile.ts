import { modelError, wellFormed, withHandle, type TachiaiModel } from './app-model.js';

// Route profiles are parsed by the shared model (packages/model), with
// Android's rules: new imports are admitted (including WireGuard's DNS and
// MTU rules), and stored profiles are restored with parse rules only.
// Parsing never opens a socket, executes an option, or verifies a
// certificate/tunnel.
export const APP_ROUTE_LIMIT = 8192;
export type AppRouteKind = 'http-connect' | 'socks5' | 'wireguard' | 'openvpn' | 'openconnect';
export type AppRouteFailure = 'SIZE' | 'TEXT' | 'FORMAT' | 'OPTION' | 'PEERS' | 'VALUE' | 'DNS' | 'STORAGE' | 'LIMIT' | 'NAME' | 'MISSING' | 'CONFLICT' | 'KIND';
const messages: Record<AppRouteFailure, string> = {
  SIZE: 'Configuration is too large. Maximum size is 8 KiB.', TEXT: 'Use a UTF-8 text configuration, not an archive or image.',
  FORMAT: 'Use a supported WireGuard, HTTP CONNECT, SOCKS5, OpenVPN or OpenConnect configuration.',
  OPTION: 'This configuration contains unsupported options. No commands or scripts are executed.',
  PEERS: 'This importer supports exactly one WireGuard peer.', VALUE: 'A required field is missing, duplicated or invalid. Nothing was saved.',
  // Android's text (WireGuardRouteProtocol.admitImport).
  DNS: 'WireGuard needs DNS servers routed through the peer for its interface addresses. Nothing was saved.',
  STORAGE: 'Saved routes could not be read or saved. Nothing was replaced.', LIMIT: 'At most eight routes may be saved within 8 KiB.',
  NAME: 'Use a name of 1 to 48 characters without hidden control characters.', MISSING: 'The selected saved route is unavailable.',
  CONFLICT: 'Saved routes changed during this action. Read them again before retrying.',
  KIND: 'This kind of route is not available on this computer yet. Nothing was saved.',
};
export class AppRouteError extends Error {
  constructor(readonly category: AppRouteFailure) { super(messages[category]); this.name = 'AppRouteError'; }
}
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
type ModelRouteError = { kind: 'refused'; category: string; detail: string };
export const APP_ROUTE_KINDS: readonly AppRouteKind[] = ['http-connect', 'socks5', 'wireguard', 'openvpn', 'openconnect'];
const modelKind = (kind: AppRouteKind): ModelRouteKind => (kind === 'http-connect' ? { kind: 'httpConnect' } : { kind });
// The app's spelling of a model route kind; undefined for a kind it does not run.
export const appKind = (kind: ModelRouteKind): AppRouteKind | undefined => {
  const value = kind.kind === 'httpConnect' ? 'http-connect' : kind.kind;
  return (APP_ROUTE_KINDS as readonly string[]).includes(value) ? value as AppRouteKind : undefined;
};
// The model's import categories as the existing messages; WireGuard's admit
// detail has Android's own text.
function routeFailure(error: unknown): AppRouteFailure {
  const refused = modelError<ModelRouteError>(error, 'RouteImportError');
  if (!refused) return 'VALUE';
  if (refused.detail === 'wireGuardDnsNotRouted') return 'DNS';
  const category = refused.category.toUpperCase();
  return (['SIZE', 'TEXT', 'FORMAT', 'OPTION', 'PEERS', 'VALUE', 'KIND'] as const).find(known => known === category) ?? 'VALUE';
}
function bytes(input: Uint8Array | string): Uint8Array {
  if (typeof input !== 'string') { if (!(input instanceof Uint8Array)) failAppRoute('TEXT'); return input; }
  // The binding would replace a lone surrogate; refuse it as text instead.
  if (!wellFormed(input)) failAppRoute('TEXT');
  return new TextEncoder().encode(input);
}
type ParsedRoute = ReturnType<TachiaiModel['admitRouteImport']>;
// A parsed route's public part and private configuration; the caller frees the handle.
export function appRouteFromParsed(model: TachiaiModel, handle: ParsedRoute): AppRouteImport {
  const info = model.parsedRouteInfo(handle), kind = appKind(info.kind);
  if (!kind) failAppRoute('KIND');
  return new AppRouteImport(kind, info.endpoint, info.publicKey, model.revealRouteConfiguration(handle));
}
function route(model: TachiaiModel, parse: () => ParsedRoute): AppRouteImport {
  let parsed: ParsedRoute;
  try { parsed = parse(); } catch (error) { failAppRoute(routeFailure(error)); }
  return withHandle(parsed, handle => appRouteFromParsed(model, handle));
}
// The model's parsed route of a new import, for a store to save; the caller frees it.
export function admitAppRoute(model: TachiaiModel, input: Uint8Array | string, offered: readonly AppRouteKind[] = APP_ROUTE_KINDS): ParsedRoute {
  const data = bytes(input);
  try { return model.admitRouteImport(data, offered.map(modelKind)); }
  catch (error) { return failAppRoute(routeFailure(error)); }
  finally { if (data !== input) data.fill(0); }
}
// A new import: Android's import and admit rules, then whether this host
// runs its kind (`offered`, all kinds unless a host offers fewer).
export function parseAppRoute(model: TachiaiModel, input: Uint8Array | string, offered: readonly AppRouteKind[] = APP_ROUTE_KINDS): AppRouteImport {
  const data = bytes(input);
  try { return route(model, () => model.admitRouteImport(data, offered.map(modelKind))); }
  finally { if (data !== input) data.fill(0); }
}
// A stored profile of `kind`: parse rules only, so a profile saved before a
// rule tightened (or in an older canonical spelling) stays usable.
export function restoreAppRoute(model: TachiaiModel, kind: AppRouteKind, configuration: string): AppRouteImport {
  const data = bytes(configuration);
  try { return route(model, () => model.restoreRoute(modelKind(kind), data)); } finally { data.fill(0); }
}
export const appRouteTitle = (kind: AppRouteKind) => ({ 'http-connect': 'HTTP CONNECT proxy', socks5: 'SOCKS5 proxy',
  wireguard: 'WireGuard', openvpn: 'OpenVPN', openconnect: 'OpenConnect' })[kind];
export const validAppRouteName = (value: unknown): value is string => typeof value === 'string' && value === value.trim() &&
  value.length >= 1 && value.length <= 48 && !/[\p{Cc}\p{Cf}]/u.test(value);
