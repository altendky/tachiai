import type { AppProvider, AppStream } from './app-config';

// Android's former built-in Twitch live entries (PrototypeSource) named a
// login, not the catalog broadcaster identity configured playback requires,
// so they cannot play. Reading a saved setup drops them, as Android's
// ConfiguredSourceStore does (legacyTwitchLiveSource).
const TWITCH_LIVE = [['TWITCH_LIVE', 'izgonnabemei'], ['TWITCH_CHILLHOP_LIVE', 'chillhopradio'], ['TWITCH_VIRTUAL_JAPAN_LIVE', 'virtualjapan']] as const;

// MD5 (RFC 1321), only for Java's UUID.nameUUIDFromBytes below.
const SHIFTS = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const SINES = Array.from({ length: 64 }, (_, index) => Math.floor(Math.abs(Math.sin(index + 1)) * 2 ** 32) >>> 0);
function md5(input: Uint8Array): Uint8Array {
  const length = Math.ceil((input.length + 9) / 64) * 64, bytes = new Uint8Array(length);
  bytes.set(input); bytes[input.length] = 0x80;
  const view = new DataView(bytes.buffer);
  view.setUint32(length - 8, (input.length * 8) >>> 0, true); view.setUint32(length - 4, Math.floor(input.length / 2 ** 29), true);
  const state = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
  for (let block = 0; block < length; block += 64) {
    let [a, b, c, d] = state;
    for (let index = 0; index < 64; index++) {
      const round = index >> 4;
      const [f, word] = round === 0 ? [(b & c) | (~b & d), index] : round === 1 ? [(d & b) | (~d & c), (5 * index + 1) % 16] :
        round === 2 ? [b ^ c ^ d, (3 * index + 5) % 16] : [c ^ (b | ~d), (7 * index) % 16];
      const sum = (a + f + SINES[index] + view.getUint32(block + word * 4, true)) >>> 0, shift = SHIFTS[round * 4 + index % 4];
      [a, d, c] = [d, c, b]; b = (b + ((sum << shift) | (sum >>> (32 - shift)))) >>> 0;
    }
    state[0] = (state[0] + a) >>> 0; state[1] = (state[1] + b) >>> 0; state[2] = (state[2] + c) >>> 0; state[3] = (state[3] + d) >>> 0;
  }
  const digest = new Uint8Array(16), out = new DataView(digest.buffer);
  state.forEach((word, index) => out.setUint32(index * 4, word, true));
  return digest;
}

// Android's configuredLegacyId: a name-based (version 3) UUID of the
// instance and built-in source.
export function configuredLegacyId(instanceId: string, source: string): string {
  const digest = md5(new TextEncoder().encode(`tachiai:configured:v1:${instanceId}:${source}`));
  digest[6] = (digest[6] & 0x0f) | 0x30; digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

// Android's legacyTwitchLiveSource: a saved built-in Twitch live entry, by
// its instance's built-in id and its exact login resource.
export const legacyTwitchLiveSource = (provider: AppProvider, stream: AppStream) => provider.service === 'twitch' &&
  TWITCH_LIVE.some(([source, login]) => stream.id === configuredLegacyId(provider.id, source) &&
    stream.resource.kind === 'channel' && stream.resource.identity === login && stream.resource.intent === 'CHANNEL');
