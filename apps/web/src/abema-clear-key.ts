// The shared core's Clear Key challenge rule (clear_key_request, #1373, from
// Android's ClearKeyRequestProbe.kt), for the ABEMA provider frame: its page
// runs the provider's pinned runtime and its policy does not let it compile
// the core's WebAssembly. tests/abema-protected-media-rules.spec.ts runs
// every one of the core's vectors (conformance/playback/clear-key-request.json)
// against it, so it cannot drift. Closed metadata only; no key IDs leave.
// No runtime imports: the playback protocol tests load it with plain Node.
export type ClearKeyRequestShape = 'standardKidsJson' | 'empty' | 'other' | 'oversized';
export interface ClearKeyRequest {
  shape: ClearKeyRequestShape;
  bytes: number;
  kidCount: number;
  sessionType: 'temporary' | 'absent' | 'unavailable';
  kidMatch: 'sameSet' | 'differentSet' | 'unavailable';
}

const KID = '[A-Za-z0-9_-]{21}[AQgw]', GAP = '[ \\t\\r\\n]*';
const ARRAY = `\\[${GAP}"${KID}"(?:${GAP},${GAP}"${KID}"){0,15}${GAP}\\]`;
const KIDS = `"kids"${GAP}:${GAP}(${ARRAY})`, TYPE = `"type"${GAP}:${GAP}"temporary"`;
const NORMAL = new RegExp(`^${GAP}\\{${GAP}${KIDS}(?:${GAP},${GAP}${TYPE})?${GAP}\\}${GAP}$`);
const REVERSED = new RegExp(`^${GAP}\\{${GAP}${TYPE}${GAP},${GAP}${KIDS}${GAP}\\}${GAP}$`);
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

// The core's licence exchange size bounds (clear_key_limits, #1497): the
// longest challenge, and the longest helper answer or licence. The same
// spec checks them against conformance/playback/clear-key-limits.json.
export const CLEAR_KEY_REQUEST_BYTES = 16384, CLEAR_KEY_RESPONSE_BYTES = 65536;

const closed = (shape: ClearKeyRequestShape, bytes: number): ClearKeyRequest =>
  ({ shape, bytes, kidCount: 0, sessionType: 'unavailable', kidMatch: 'unavailable' });

// A key ID's UUID as the unpadded base64url text a challenge names it by.
function uuidKid(uuid: string): string | undefined {
  if (!/^[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$/.test(uuid)) return undefined;
  const hex = uuid.replaceAll('-', '');
  let binary = '';
  for (let at = 0; at < 32; at += 2) binary += String.fromCharCode(parseInt(hex.slice(at, at + 2), 16));
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

// The challenge's bytes as standard base64, against the manifest's key IDs as UUIDs.
export function clearKeyRequest(body: string, expectedKids: readonly string[]): ClearKeyRequest {
  if (!BASE64.test(body)) return closed('other', 0);
  const binary = atob(body);
  // Only the one canonical encoding, as the core reads it.
  if (btoa(binary) !== body) return closed('other', 0);
  if (!binary.length) return closed('empty', 0);
  if (binary.length > CLEAR_KEY_REQUEST_BYTES) return closed('oversized', -1);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(binary, character => character.charCodeAt(0)));
  } catch { return closed('other', binary.length); }
  const matched = NORMAL.exec(text) ?? REVERSED.exec(text);
  if (!matched) return closed('other', binary.length);
  const kids = [...matched[1].matchAll(new RegExp(`"(${KID})"`, 'g'))].map(match => match[1]);
  if (new Set(kids).size !== kids.length) return closed('other', binary.length);
  const expected = new Set(expectedKids.map(uuidKid));
  const same = !expected.has(undefined) && expected.size === kids.length && kids.every(kid => expected.has(kid));
  return { shape: 'standardKidsJson', bytes: binary.length, kidCount: kids.length,
    sessionType: new RegExp(TYPE).test(text) ? 'temporary' : 'absent', kidMatch: same ? 'sameSet' : 'differentSet' };
}

// The shared core's Clear Key licence rule (reveal_clear_key_license, #1373,
// from Android's native-bootstrap.js and isolate-exchange.js): the standard
// licence of a helper's answer, for the challenge's key IDs (unpadded
// base64url). The answer is 1 to 64 KiB of UTF-8 JSON whose keys are 1 to 16
// objects with a string kid and k, each 22 base64url digits once trailing '='
// is removed, naming exactly the challenge's distinct key IDs; other fields
// are dropped. Undefined when anything is refused. Key material: in memory
// only, for the same fresh CDM; never logged or kept.
export function clearKeyLicense(answer: Uint8Array, kids: readonly string[]): Uint8Array | undefined {
  if (answer.byteLength < 1 || answer.byteLength > CLEAR_KEY_RESPONSE_BYTES || !kids.length) return undefined;
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(answer)); } catch { return undefined; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const answers = (value as { keys?: unknown }).keys;
  if (!Array.isArray(answers) || answers.length < 1 || answers.length > 16) return undefined;
  const text = (key: unknown, name: 'kid' | 'k') => {
    const field = key && typeof key === 'object' && !Array.isArray(key) ? (key as Record<string, unknown>)[name] : undefined;
    const trimmed = typeof field === 'string' ? field.replace(/=+$/, '') : undefined;
    return trimmed !== undefined && /^[A-Za-z0-9_-]{22}$/.test(trimmed) ? trimmed : undefined;
  };
  const keys: { kty: 'oct'; k: string; kid: string }[] = [];
  for (const key of answers) {
    const kid = text(key, 'kid'), k = text(key, 'k');
    if (kid === undefined || k === undefined) return undefined;
    keys.push({ kty: 'oct', k, kid });
  }
  if (new Set(keys.map(key => key.kid)).size !== keys.length || keys.length !== kids.length || keys.some(key => !kids.includes(key.kid))) return undefined;
  const licence = new TextEncoder().encode(JSON.stringify({ keys, type: 'temporary' }));
  return licence.byteLength <= CLEAR_KEY_RESPONSE_BYTES ? licence : undefined;
}

// A manifest key ID (UUID) as a challenge names it.
export const clearKeyKid = (uuid: string): string | undefined => uuidKid(uuid);
