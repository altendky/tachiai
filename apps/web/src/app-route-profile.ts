// Import policy mirrors Android's platform/network route protocols. Parsing
// never opens a socket, executes an option, or verifies a certificate/tunnel.
export const APP_ROUTE_LIMIT = 8192;
export type AppRouteKind = 'http-connect' | 'socks5' | 'wireguard' | 'openvpn' | 'openconnect';
export type AppRouteFailure = 'SIZE' | 'TEXT' | 'FORMAT' | 'OPTION' | 'PEERS' | 'VALUE' | 'STORAGE' | 'LIMIT' | 'NAME' | 'MISSING' | 'CONFLICT' | 'KIND';
const messages: Record<AppRouteFailure, string> = {
  SIZE: 'Configuration is too large. Maximum size is 8 KiB.', TEXT: 'Use a UTF-8 text configuration, not an archive or image.',
  FORMAT: 'Use a supported WireGuard, HTTP CONNECT, SOCKS5, OpenVPN or OpenConnect configuration.',
  OPTION: 'This configuration contains unsupported options. No commands or scripts are executed.',
  PEERS: 'This importer supports exactly one WireGuard peer.', VALUE: 'A required field is missing, duplicated or invalid. Nothing was saved.',
  STORAGE: 'Saved routes could not be read or saved. Nothing was replaced.', LIMIT: 'At most eight routes may be saved within 8 KiB.',
  NAME: 'Use a name of 1 to 48 characters without hidden control characters.', MISSING: 'The selected saved route is unavailable.',
  CONFLICT: 'Saved routes changed during this action. Read them again before retrying.',
  KIND: 'This kind of route is not available on this computer yet. Nothing was saved.',
};
export class AppRouteError extends Error {
  constructor(readonly category: AppRouteFailure) { super(messages[category]); this.name = 'AppRouteError'; }
}
export function failAppRoute(category: AppRouteFailure): never { throw new AppRouteError(category); }
function check(value: unknown): asserts value { if (!value) failAppRoute('VALUE'); }
const secret = new WeakMap<AppRouteImport, string>();
export class AppRouteImport {
  constructor(readonly kind: AppRouteKind, readonly endpoint: string, configuration: string) {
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
// A WireGuard route's public key, as `wg pubkey` prints it: a non-secret key
// to match against the provider's list. Null for other kinds or on failure.
// Derived where the private configuration already is (desktop main for saved
// desktop routes, otherwise this page) with WebCrypto X25519 of the base point.
const X25519_PKCS8_PREFIX = [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20];
export async function appRoutePublicKey(profile: AppRouteImport): Promise<string | null> {
  if (profile.kind !== 'wireguard') return null;
  const pkcs8 = new Uint8Array(48);
  try {
    const encoded = /^PrivateKey = (\S+)$/m.exec(privateAppRouteConfiguration(profile))?.[1], bytes = encoded ? atob(encoded) : '';
    if (bytes.length !== 32) return null;
    pkcs8.set(X25519_PKCS8_PREFIX); for (let index = 0; index < 32; index++) pkcs8[16 + index] = bytes.charCodeAt(index);
    const base = new Uint8Array(32); base[0] = 9;
    const subtle = globalThis.crypto.subtle, algorithm = { name: 'X25519' };
    const key = await subtle.importKey('pkcs8', pkcs8, algorithm, false, ['deriveBits']);
    const point = await subtle.importKey('raw', base, algorithm, false, []);
    return btoa(String.fromCharCode(...new Uint8Array(await subtle.deriveBits({ name: 'X25519', public: point }, key, 256))));
  } catch { return null; } finally { pkcs8.fill(0); }
}
export const appRouteTitle = (kind: AppRouteKind) => ({ 'http-connect': 'HTTP CONNECT proxy', socks5: 'SOCKS5 proxy',
  wireguard: 'WireGuard', openvpn: 'OpenVPN', openconnect: 'OpenConnect' })[kind];
export const validAppRouteName = (value: unknown): value is string => typeof value === 'string' && value === value.trim() &&
  value.length >= 1 && value.length <= 48 && !/[\p{Cc}\p{Cf}]/u.test(value);
const trimLine = (value: string) => value.replace(/^[ \t\r]+|[ \t\r]+$/g, '');
// Kotlin Char.isWhitespace includes Java space characters but not BOM or NEL.
const nativeTrim = (value: string) => value.replace(/^[\u0009-\u000D\u001C-\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+|[\u0009-\u000D\u001C-\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+$/g, '');
const byteLength = (value: string) => new TextEncoder().encode(value).byteLength;

function text(input: Uint8Array | string): string {
  let value: string;
  if (typeof input === 'string') {
    if (byteLength(input) > APP_ROUTE_LIMIT) failAppRoute('SIZE');
    value = input;
  } else {
    if (!(input instanceof Uint8Array)) failAppRoute('TEXT');
    if (input.byteLength > APP_ROUTE_LIMIT) failAppRoute('SIZE');
    try { value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input); } catch { failAppRoute('TEXT'); }
  }
  value = nativeTrim(value.replace(/^\uFEFF/, ''));
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/.test(value)) failAppRoute('TEXT');
  return value;
}
function ipv4(value: string): number[] | undefined {
  const parts = value.split('.');
  if (parts.length !== 4 || parts.some(part => !/^(0|[1-9][0-9]{0,2})$/.test(part) || Number(part) > 255)) return;
  return parts.map(Number);
}
function ipv6(value: string): number[] | undefined {
  if (value.length > 45 || !/^[0-9A-Fa-f:.]+$/.test(value)) return;
  const halves = value.split('::'); if (halves.length > 2) return;
  const words = (part: string, dotted: boolean): number[] | undefined => {
    if (!part) return [];
    const tokens = part.split(':'), result: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.includes('.')) {
        const bytes = ipv4(token); if (!dotted || i !== tokens.length - 1 || !bytes) return;
        result.push(bytes[0] * 256 + bytes[1], bytes[2] * 256 + bytes[3]);
      } else { if (!/^[0-9a-fA-F]{1,4}$/.test(token)) return; result.push(parseInt(token, 16)); }
    }
    return result;
  };
  const left = words(halves[0], halves.length === 1); if (!left) return;
  if (halves.length === 1) return left.length === 8 ? left : undefined;
  const right = words(halves[1], true); if (!right || left.length + right.length >= 8) return;
  return [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
}
const mapped = (words: number[]) => words.slice(0, 5).every(word => word === 0) && words[5] === 0xffff;
function literalIp(value: string): boolean {
  if (!value.includes(':')) return !!ipv4(value);
  const words = ipv6(value); return !!words && !mapped(words);
}
function endpointHost(value: string): boolean {
  return literalIp(value) || !value.includes(':') && value.length >= 1 && value.length <= 253 && !/^[0-9.]+$/.test(value) &&
    value.split('.').every(part => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(part));
}
function port(value: string, five = true): number {
  check((five ? /^[0-9]{1,5}$/ : /^[0-9]+$/).test(value)); const number = Number(value);
  check(Number.isInteger(number) && number >= 1 && number <= 65535); return number;
}
function credential(raw: string): string {
  check(/^(?:[A-Za-z0-9._~-]|%[0-9a-fA-F]{2})+$/.test(raw));
  let decoded: string; try { decoded = decodeURIComponent(raw); } catch { failAppRoute('VALUE'); }
  check(byteLength(decoded) >= 1 && byteLength(decoded) <= 255 && !/[\p{Cc}\p{Cf}]/u.test(decoded));
  return [...new TextEncoder().encode(decoded)].map(byte => /[A-Za-z0-9._~-]/.test(String.fromCharCode(byte)) ? String.fromCharCode(byte) : '%' + byte.toString(16).toUpperCase().padStart(2, '0')).join('');
}
function proxy(value: string, socks: boolean): AppRouteImport {
  const scheme = socks ? 'socks5' : 'http', match = new RegExp('^' + scheme + '://([^/?#]+)(/?)$').exec(value);
  check(match); const authority = match[1], pieces = authority.split('@'); check(pieces.length <= 2);
  const address = pieces.at(-1)!, hostMatch = /^(?:\[([^\]]+)\]|([^:]+)):([0-9]+)$/.exec(address); check(hostMatch);
  const host = socks ? (hostMatch[1] ?? hostMatch[2]).toLowerCase() : hostMatch[1] ?? hostMatch[2];
  check(endpointHost(host) && (host.includes(':') ? !!hostMatch[1] : !hostMatch[1]));
  const number = port(hostMatch[3], socks), endpoint = `${host.includes(':') ? '[' + host + ']' : host}:${number}`;
  let credentials = '';
  if (pieces.length === 2) {
    const raw = pieces[0]; check(raw.length && raw.indexOf(':') > 0);
    if (socks) {
      const pair = raw.split(':'); check(pair.length === 2); credentials = credential(pair[0]) + ':' + credential(pair[1]) + '@';
    } else {
      check(!/%(?![0-9A-Fa-f]{2})/.test(raw) && !/[\s\[\]\\]/u.test(raw));
      check([...raw].every(character => character.codePointAt(0)! > 127 || /^[A-Za-z0-9._~!$&'()*+,;=:%-]$/.test(character)));
      credentials = [...raw].map(character => character.codePointAt(0)! > 127 ? encodeURIComponent(character) : character).join('') + '@';
    }
  }
  const configuration = socks ? `socks5://${credentials}${endpoint}` : `http://${credentials}${address}${match[2]}`;
  return new AppRouteImport(socks ? 'socks5' : 'http-connect', endpoint, configuration);
}
function wireguard(value: string): AppRouteImport {
  let section = '', interfaces = 0, peers = 0;
  const fields = new Map<string, string>();
  for (const raw of value.split('\n')) {
    const line = nativeTrim(raw.split('#')[0]); if (!line) continue;
    if (line.startsWith('[')) {
      if (line === '[Interface]') { interfaces++; check(interfaces === 1 && peers === 0); section = 'Interface'; }
      else if (line === '[Peer]') { if (++peers !== 1) failAppRoute('PEERS'); check(interfaces === 1); section = 'Peer'; }
      else failAppRoute('OPTION');
    } else {
      const at = line.indexOf('='); check(at >= 0 && section); const name = nativeTrim(line.slice(0, at)), content = nativeTrim(line.slice(at + 1));
      if (!(section === 'Interface' ? ['PrivateKey', 'Address', 'DNS', 'MTU'] : ['PublicKey', 'PresharedKey', 'AllowedIPs', 'Endpoint', 'PersistentKeepalive']).includes(name)) failAppRoute('OPTION');
      const key = section + '.' + name; check(content && !fields.has(key)); fields.set(key, content);
    }
  }
  check(interfaces === 1); if (peers !== 1) failAppRoute('PEERS');
  const required = (key: string) => { const found = fields.get(key); check(found); return found; };
  const key = (content: string) => { try { const bytes = atob(content); return bytes.length === 32 && [...bytes].some(character => character.charCodeAt(0) !== 0) && btoa(bytes) === content; } catch { return false; } };
  check(key(required('Interface.PrivateKey')) && key(required('Peer.PublicKey')));
  if (fields.has('Peer.PresharedKey')) check(key(required('Peer.PresharedKey')));
  const list = (content: string) => { const values = content.split(',').map(nativeTrim); check(values.length <= 16 && values.every(Boolean)); return values; };
  const cidr = (content: string) => { const parts = content.split('/'); return parts.length === 2 && literalIp(parts[0]) && /^[+-]?[0-9]+$/.test(parts[1]) && Number(parts[1]) >= 0 && Number(parts[1]) <= (parts[0].includes(':') ? 128 : 32); };
  check(list(required('Interface.Address')).every(cidr) && list(required('Peer.AllowedIPs')).every(cidr));
  if (fields.has('Interface.DNS')) check(list(required('Interface.DNS')).every(literalIp));
  for (const [name, low, high] of [['Interface.MTU', 576, 9000], ['Peer.PersistentKeepalive', 0, 65535]] as const) {
    if (!fields.has(name)) continue; const content = required(name);
    if (name === 'Peer.PersistentKeepalive' && content === 'off') continue;
    check(/^[+-]?[0-9]+$/.test(content) && Number(content) >= low && Number(content) <= high);
  }
  const endpoint = required('Peer.Endpoint'), match = /^(?:\[([^\]]+)\]|([^:]+)):([0-9]+)$/.exec(endpoint); check(match);
  const host = match[1] ?? match[2], number = port(match[3], false); check(endpointHost(host));
  check(endpoint === `${host.includes(':') ? '[' + host + ']' : host}:${number}`);
  const configuration = ['Interface', 'Peer'].map(group => `[${group}]\n` + [...fields].filter(([name]) => name.startsWith(group + '.')).map(([name, content]) => `${name.slice(group.length + 1)} = ${content}`).join('\n')).join('\n\n');
  return new AppRouteImport('wireguard', endpoint, configuration);
}
function numericRemote(value: string): string | undefined {
  if (!value.includes(':')) {
    const bytes = ipv4(value); if (!bytes || bytes[0] === 0 || bytes[0] >= 224 && bytes[0] <= 239 || bytes.every(byte => byte === 255)) return;
    return bytes.join('.');
  }
  const words = ipv6(value); if (!words || mapped(words) || words.every(word => !word) || (words[0] & 0xff00) === 0xff00 || (words[0] & 0xffc0) === 0xfe80) return;
  let start = -1, length = 1;
  for (let i = 0; i < words.length;) {
    if (words[i]) { i++; continue; } const first = i; while (i < words.length && !words[i]) i++;
    if (i - first > length) { start = first; length = i - first; }
  }
  return start < 0 ? words.map(word => word.toString(16)).join(':') : words.slice(0, start).map(word => word.toString(16)).join(':') + '::' + words.slice(start + length).map(word => word.toString(16)).join(':');
}
function openvpn(value: string): AppRouteImport {
  const required = ['client', 'dev', 'proto', 'remote', 'remote-cert-tls', 'verify-x509-name', 'tls-version-min'], blockNames = ['ca', 'cert', 'key'];
  const seen = new Set<string>(), options = new Map<string, string>(), blocks = new Map<string, string[]>(); let block: string | undefined;
  for (const raw of value.split('\n')) {
    const line = trimLine(raw); if (!line) continue;
    if (block) {
      if (line === `</${block}>`) block = undefined;
      else { check(!line.includes('<') && !line.includes('ENCRYPTED')); blocks.get(block)!.push(line); }
      continue;
    }
    if (/^[#;]/.test(line)) continue;
    const tag = /^<(ca|cert|key)>$/.exec(line);
    if (tag) { check(!seen.has(tag[1])); seen.add(tag[1]); blocks.set(tag[1], []); block = tag[1]; continue; }
    const args = line.split(/[ \t\r]+/), name = args[0]; check(!seen.has(name)); seen.add(name);
    if (name === 'client' || name === 'nobind') check(args.length === 1);
    else if (name === 'dev') check(args.length === 2 && args[1] === 'tun');
    else if (name === 'proto') check(args.length === 2 && ['udp', 'tcp-client'].includes(args[1]));
    else if (name === 'remote') { const host = numericRemote(args[1] ?? ''); check(args.length === 3 && host); options.set(name, `remote ${host} ${port(args[2])}`); continue; }
    else if (name === 'remote-cert-tls') check(args.length === 2 && args[1] === 'server');
    else if (name === 'verify-x509-name') check(args.length === 3 && /^[A-Za-z0-9._:-]{1,253}$/.test(args[1]) && args[2] === 'name');
    else if (name === 'tls-version-min') check(args.length === 2 && ['1.2', '1.3'].includes(args[1]));
    else failAppRoute('OPTION');
    options.set(name, args.join(' '));
  }
  check(!block && required.every(name => options.has(name)) && blockNames.every(name => blocks.has(name)));
  const configuration = [...required.map(name => options.get(name)!), ...(options.has('nobind') ? [options.get('nobind')!] : []),
    ...blockNames.map(name => `<${name}>\n${blocks.get(name)!.join('\n')}\n</${name}>`)].join('\n');
  if (byteLength(configuration) > APP_ROUTE_LIMIT) failAppRoute('SIZE');
  const remote = options.get('remote')!.split(' '); return new AppRouteImport('openvpn', `${remote[1].includes(':') ? '[' + remote[1] + ']' : remote[1]}:${remote[2]}`, configuration);
}
function openconnect(value: string): AppRouteImport {
  const names = ['ca', 'cert', 'key'], options = new Map<string, string>(), blocks = new Map<string, string[]>();
  let header = false, block: string | undefined;
  for (const raw of value.split('\n')) {
    const line = trimLine(raw); if (!line) continue;
    if (block) { if (line === `</${block}>`) block = undefined; else blocks.get(block)!.push(line); continue; }
    if (/^[#;]/.test(line)) continue;
    if (line === '[OpenConnect]') { check(!header && !options.size && !blocks.size); header = true; continue; }
    check(header); const tag = /^<(ca|cert|key)>$/.exec(line);
    if (tag) { check(!blocks.has(tag[1])); blocks.set(tag[1], []); block = tag[1]; continue; }
    const at = line.indexOf('='); check(at > 0); const name = trimLine(line.slice(0, at));
    if (!['Server', 'Bootstrap'].includes(name)) failAppRoute('OPTION');
    check(!options.has(name)); options.set(name, trimLine(line.slice(at + 1)));
  }
  check(header && !block && options.size === 2 && names.every(name => blocks.has(name)));
  const original = options.get('Server')!, match = /^https:\/\/([^/]+)(\/.*)?$/.exec(original); check(original.length >= 10 && original.length <= 512 && /^[\x20-\x7e]+$/.test(original) && match);
  const authority = match[1].split(':'), host = authority[0]; check(authority.length <= 2 && !host.includes(':') && endpointHost(host));
  const number = port(authority[1] ?? '443'), path = match[2] ?? '/'; check(!path.includes('..') && /^\/[A-Za-z0-9/_.-]*$/.test(path));
  const server = `https://${host.toLowerCase()}:${number}${path}`; check(server.length <= 512);
  const bootstrap = ipv4(options.get('Bootstrap')!); check(bootstrap && bootstrap[0] !== 0 && !(bootstrap[0] >= 224 && bootstrap[0] <= 239) && !bootstrap.every(byte => byte === 255));
  const pem = (lines: string[], key: boolean): string => {
    check(lines.length); const types = key ? ['PRIVATE KEY', 'RSA PRIVATE KEY', 'EC PRIVATE KEY', 'DSA PRIVATE KEY'] : ['CERTIFICATE'];
    let position = 0, count = 0;
    while (position < lines.length) {
      const type = types.find(type => lines[position] === `-----BEGIN ${type}-----`); check(type); position++;
      const first = position; while (position < lines.length && /^[A-Za-z0-9+/]+={0,2}$/.test(lines[position])) position++;
      check(position > first && lines[position] === `-----END ${type}-----`); position++; count++;
    }
    check(!key || count === 1); return lines.join('\n');
  };
  const configuration = ['[OpenConnect]', `Server=${server}`, `Bootstrap=${bootstrap.join('.')}`,
    ...names.map(name => `<${name}>\n${pem(blocks.get(name)!, name === 'key')}\n</${name}>`)].join('\n');
  if (byteLength(configuration) > APP_ROUTE_LIMIT) failAppRoute('SIZE');
  return new AppRouteImport('openconnect', server.slice('https://'.length).split('/')[0], configuration);
}
export function parseAppRoute(input: Uint8Array | string): AppRouteImport {
  const value = text(input), lines = value.split('\n');
  const parsers = [
    { matches: value.startsWith('http://'), parse: (value: string) => proxy(value, false) },
    { matches: value.startsWith('socks5://'), parse: (value: string) => proxy(value, true) },
    { matches: lines.some(line => nativeTrim(line.split('#')[0]) === '[Interface]'), parse: wireguard },
    { matches: lines.some(line => trimLine(line) === 'client'), parse: openvpn },
    { matches: lines.some(line => trimLine(line) === '[OpenConnect]'), parse: openconnect },
  ].filter(parser => parser.matches);
  if (parsers.length !== 1) failAppRoute('FORMAT');
  try { return parsers[0].parse(value); } catch (error) { if (error instanceof AppRouteError) throw error; failAppRoute('VALUE'); }
}
