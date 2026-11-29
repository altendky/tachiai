import { abemaAppExact } from './abema-app-json';
import { abemaAppEpisode } from './abema-app-scope';

export const ABEMA_APP_REPLAY = '394-72_s10_p8529';
export interface AbemaAppEligibility { metadata: Record<string, any>; arin: string; expiresAtMs: number }
export interface AbemaAppSelection extends Record<string, unknown> {
  nonce: string; episodeId: string; arin: string; expiresAtMs: number;
  browser: { name: string; major: string; os: string; engine: string };
  uri: string; licenseUri: string; streamIndex: number; manifestIndex: number;
  drm: 'CUSTOM' | 'WIDEVINE'; keySystem: 'CUSTOM' | 'WIDEVINE'; adMode: 'NONE' | 'CSAI' | 'ABEMA_DEFAULT'; gatewayCalls: 1;
}
const refused = (): never => { throw Error('ABEMA replay binding refused.'); };
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);
const arin = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_:.~-]{1,256}$/.test(value) && !['.', '..'].includes(value);
const modes = new Map<unknown, string>([[0, 'NONE'], [1, 'ABEMA_DEFAULT'], [4, 'CSAI'],
  ['AD_INSERTION_MODE_NONE', 'NONE'], ['AD_INSERTION_MODE_ABEMA_DEFAULT', 'ABEMA_DEFAULT'], ['AD_INSERTION_MODE_CSAI', 'CSAI']]);
const systems = { CUSTOM: '81376844-f976-481e-a84e-cc25d39b0b33', WIDEVINE: 'edef8ba9-79d6-4ace-a3c8-27dcd51d21ed' };

// Conservative free-window checks are independent of the unchanged DTO helper.
export function eligibleAbemaAppReplay(raw: unknown, now = Date.now(), episodeId = ABEMA_APP_REPLAY): AbemaAppEligibility {
  if (!abemaAppEpisode(episodeId) || !object(raw) || raw.id !== episodeId || !object(raw.playback) || !arin(raw.playback.arin) ||
    !object(raw.label) || raw.label.free !== true) return refused();
  if (raw.mediaStatus != null && (!object(raw.mediaStatus) || 'drm' in raw.mediaStatus && typeof raw.mediaStatus.drm !== 'boolean' ||
    'downloadOnlyDrm' in raw.mediaStatus && raw.mediaStatus.downloadOnlyDrm !== false)) return refused();
  if (['rentalInfo', 'precedenceTerm', 'deviceRestriction'].some(key => raw[key] != null)) return refused();
  if (raw.trialWatching != null && (!object(raw.trialWatching) || Object.keys(raw.trialWatching).some(key => key !== 'enabled') ||
    'enabled' in raw.trialWatching && raw.trialWatching.enabled !== false)) return refused();
  for (const [key, fields, extras] of [
    ['partnerService', ['id', 'name', 'logoUrl'], []],
    ['externalProvider', ['originalId', 'originalSeriesId', 'originalSeasonId', 'originalProgramId'], ['type']],
  ] as const) {
    const value = raw[key];
    if (value != null && (!object(value) || Object.keys(value).some(name => ![...fields, ...extras].includes(name as never)) ||
      fields.some(name => (Object.hasOwn(value, name) ? value[name] : '') !== '') || key === 'externalProvider' &&
      ![undefined, 0, 'EXTERNAL_PROVIDER_TYPE_UNKNOWN'].includes(value.type))) return refused();
  }
  const external = raw.externalContent;
  if (external != null) {
    if (!object(external) || Object.keys(external).some(key => !['link', 'linkText', 'buttonText', 'marks'].includes(key))) return refused();
    for (const [key, maximum] of [['link', 2048], ['linkText', 512], ['buttonText', 512]] as const)
      if (key in external && (typeof external[key] !== 'string' || external[key].length > maximum)) return refused();
    if (external.marks != null && (!object(external.marks) || Object.keys(external.marks).some(key => key !== 'gambling') ||
      'gambling' in external.marks && external.marks.gambling !== false)) return refused();
  }
  if ('partnerContentViewingAuthorities' in raw && (!Array.isArray(raw.partnerContentViewingAuthorities) || raw.partnerContentViewingAuthorities.length)) return refused();
  if (!Array.isArray(raw.terms) || raw.terms.length < 1 || raw.terms.length > 64) return refused();
  const ends = [raw.freeEndAt];
  for (const term of raw.terms) {
    if (!abemaAppExact(term, ['onDemandType', 'endAt']) || ![3, 'VIDEO_ON_DEMAND_TYPE_ADVERTISING'].includes(term.onDemandType as string | number)) return refused();
    ends.push(term.endAt);
  }
  if (ends.some(end => !Number.isSafeInteger(end) || end <= 0 || end >= 100000000000 || end * 1000 <= now)) return refused();
  return { metadata: raw, arin: raw.playback.arin, expiresAtMs: Math.min(...ends) * 1000 };
}

function query(text: string): Map<string, string> {
  const result = new Map<string, string>(); if (!text) return result;
  const parts = text.replace(/^\?/, '').split('&'); if (parts.length > 64) return refused();
  for (const part of parts) {
    const at = part.indexOf('='), name = part.slice(0, at);
    if (at < 1 || result.has(name) || decodeURIComponent(name.replace(/\+/g, ' ')) !== name) return refused();
    const value = decodeURIComponent(part.slice(at + 1).replace(/\+/g, ' '));
    if (!value || value.length > 8192 || /[\x00-\x20\x7f]/.test(value)) return refused(); result.set(name, value);
  }
  return result;
}
function media(text: unknown, episodeId: string): URL {
  if (typeof text !== 'string' || text.length < 1 || text.length > 2048 || /[\x00-\x20\\#]/.test(text)) return refused();
  const uri = new URL(text);
  if (uri.href !== text || uri.protocol !== 'https:' || uri.port || uri.username || uri.password || uri.hash ||
    !/^[a-z0-9][a-z0-9-]{0,54}-abematv\.akamaized\.net$/.test(uri.hostname) || !uri.pathname.endsWith('.mpd') ||
    !/^[A-Za-z0-9_./~$-]+$/.test(uri.pathname) || uri.pathname.split('/').some(part => ['.', '..'].includes(part)) ||
    !uri.pathname.split('/').some(part => part === episodeId || part.startsWith(episodeId + '.') && /^[A-Za-z0-9_-]+$/.test(part.slice(episodeId.length + 1)))) return refused();
  return uri;
}
function validateLicense(template: unknown, actual: unknown, token: string, episodeId: string): void {
  if (typeof template !== 'string' || typeof actual !== 'string' || [template, actual].some(value => value.length > 4096 || /[\x00-\x20\\#]/.test(value))) return refused();
  const expression = /\{([?&])([^{}]*)\}$/.exec(template); let prefix = template, variables: string[] = [];
  if (expression) {
    prefix = template.slice(0, expression.index); variables = expression[2].split(',');
    if (!variables.length || variables.length > 4 || new Set(variables).size !== variables.length || variables.some(key => !['t', 'pt', 'ct', 'cid'].includes(key)) ||
      /\{[?&]/.test(prefix) || expression[1] === '?' && prefix.includes('?') || expression[1] === '&' &&
      (!prefix.includes('?') || !prefix.split('?')[1] || prefix.endsWith('&'))) return refused();
  } else if (/\{[?&]/.test(template)) return refused();
  const shape = /^https:\/\/license\.p-c3-e\.abema-tv\.com(\/[^?]*)(?:\?(.*))?$/.exec(prefix);
  if (!shape) return refused();
  const path = shape[1].replaceAll('{ct}', 'program').replaceAll('{cid}', episodeId);
  if (!/^\/[A-Za-z0-9_./~-]{1,255}$/.test(path) || path.split('/').some(part => ['.', '..'].includes(part))) return refused();
  const expected = query(shape[2] ?? '');
  for (const key of variables) { if (expected.has(key)) return refused(); if (key !== 'pt') expected.set(key, '{' + key + '}'); }
  const replacements = new Map([['t', token], ['ct', 'program'], ['cid', episodeId]]);
  for (const [key, value] of expected) {
    if (!['t', 'ct', 'cid', 'tt', 'tk', 'dt'].includes(key) ||
      (replacements.has(key) ? value !== '{' + key + '}' : /[{}]/.test(value))) return refused();
  }
  for (const key of ['t', 'ct', 'cid']) {
    const inPath = key !== 't' && shape[1].includes('{' + key + '}');
    if (!inPath && expected.get(key) !== '{' + key + '}') return refused();
  }
  const uri = new URL(actual);
  if (uri.href !== actual || uri.origin !== 'https://license.p-c3-e.abema-tv.com' || uri.port || uri.username || uri.password || uri.hash || uri.pathname !== path) return refused();
  const actualQuery = query(uri.search);
  if (actualQuery.size !== expected.size || [...expected].some(([key, value]) => actualQuery.get(key) !== (replacements.get(key) ?? value))) return refused();
}

export function validateAbemaAppSelection(raw: unknown, eligibility: AbemaAppEligibility, nonce: string, gateway: unknown,
  token: string, expectedBrowser: { name: string; major: string; os: string; engine: string }, episodeId = ABEMA_APP_REPLAY): AbemaAppSelection {
  const keys = ['nonce', 'episodeId', 'arin', 'expiresAtMs', 'browser', 'uri', 'licenseUri', 'streamIndex', 'manifestIndex', 'drm', 'keySystem', 'adMode', 'gatewayCalls'];
  if (!abemaAppEpisode(episodeId) || eligibility.metadata.id !== episodeId || !abemaAppExact(raw, keys) || raw.nonce !== nonce || raw.episodeId !== episodeId || raw.arin !== eligibility.arin ||
    raw.expiresAtMs !== eligibility.expiresAtMs || !abemaAppExact(raw.browser, ['name', 'major', 'os', 'engine']) ||
    Object.entries(expectedBrowser).some(([key, value]) => (raw.browser as Record<string, unknown>)[key] !== value) ||
    !['CUSTOM', 'WIDEVINE'].includes(raw.drm as string) || raw.keySystem !== raw.drm || !['NONE', 'CSAI', 'ABEMA_DEFAULT'].includes(raw.adMode as string) ||
    raw.gatewayCalls !== 1 || !object(gateway) || !Array.isArray(gateway.streams) || gateway.streams.length < 1 || gateway.streams.length > 128 ||
    !Number.isSafeInteger(raw.streamIndex) || !Number.isSafeInteger(raw.manifestIndex)) return refused();
  const stream = gateway.streams[raw.streamIndex as number], manifest = stream?.manifests?.[raw.manifestIndex as number];
  if (!object(stream) || !object(manifest) || stream.drm?.systemId !== systems[raw.drm as keyof typeof systems] ||
    modes.get(manifest.adInsertion?.mode) !== raw.adMode || !arin(manifest.arin) ||
    gateway.streams.reduce((count: number, item: any) => count + (Array.isArray(item?.manifests) ? item.manifests.filter((candidate: any) => candidate?.arin === manifest.arin).length : 0), 0) !== 1) return refused();
  const original = media(manifest.url, episodeId), actual = media(raw.uri, episodeId), initial = query(original.search), selected = query(actual.search);
  if (['t', 'enc', 'dtid'].some(key => initial.has(key)) || actual.origin !== original.origin || actual.pathname !== original.pathname) return refused();
  const expected = new Map([...initial, ['t', token], ['enc', raw.drm === 'WIDEVINE' ? 'wv' : 'clear']]);
  if (expected.size !== selected.size || [...expected].some(([key, value]) => selected.get(key) !== value)) return refused();
  validateLicense(stream.drm.license?.urlTemplate, raw.licenseUri, token, episodeId);
  return structuredClone(raw) as unknown as AbemaAppSelection;
}
