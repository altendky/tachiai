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
  if (binary.length > 16384) return closed('oversized', -1);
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
