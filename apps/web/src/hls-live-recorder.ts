import type { HlsRecorderRefresh, HlsRecorderState } from '../../../build/core/web/tachiai_core_web.js';
import type { LiveSegment, LiveSegmentCache } from './live-rewind';

export type HlsRecorderCore = Pick<typeof import('../../../build/core/web/tachiai_core_web.js'),
  'hlsRecorderReferences' | 'hlsRecorderRewrite' | 'hlsRecorderBehindLive'>;

// HLS is one period, track and adaptation, with each media playlist a
// rendition, as on Android.
const HLS_PERIOD = 'hls';

// #974: the HLS recorder for a live feed's rewind buffer, as Android's
// NativeHlsLiveRecorder (#618). A live media playlist is a sliding window.
// This keeps the segments the provider has dropped in the playlist the player
// sees, while the feed's LiveSegmentCache holds their bodies. The rules and
// the recorder's state are the shared core's (hls_recorder_rewrite); this
// resolves segment references as the player does, keeps the state and
// publishes to the cache. Playlist and segment addresses can carry tokens:
// nothing here logs.
export class HlsLiveRecorder {
  private state: HlsRecorderState = { renditions: [], newestEndMs: null, uses: 0, renditionCount: 0 };
  // The last refresh, closed counts only, for tests and diagnostics.
  lastRefresh?: HlsRecorderRefresh;

  // behindLive: called when a refresh leaves the feed's player behind its
  // window, as the core says (hls_recorder_behind_live, #1874).
  constructor(private readonly core: HlsRecorderCore, private readonly cache: LiveSegmentCache,
    private readonly behindLive: () => void = () => {}) {}

  // Called with each admitted media playlist's text. Returns the text
  // unchanged when it is not a supported live shape.
  rewrite(playlistUri: string, text: string): string {
    try {
      const references = this.core.hlsRecorderReferences(text);
      if (!references) return text;
      const uris = references.map(reference => {
        const resolved = new URL(reference, playlistUri);
        if (!/^https?:$/.test(resolved.protocol)) throw new Error('Unresolved segment');
        return resolved.href;
      });
      const previous = this.state;
      const result = this.core.hlsRecorderRewrite({ state: previous, rendition: playlistUri, text, uris,
        cached: this.cache.cachedDeclared(), retentionSpanMs: this.cache.retentionSpanMs() });
      this.state = result.state;
      if (!result.publish) return text;
      // Listed segments are consecutive media sequence numbers.
      this.cache.publish(new Map(result.publish.segments.map(segment => [segment.uri, {
        periodKey: HLS_PERIOD, adaptationIndex: 0, track: 0, representationId: segment.rendition, bandwidth: 0,
        startUs: segment.startMs * 1000, absoluteStartMs: segment.startMs, absoluteEndMs: segment.endMs, initialization: false,
        sequence: segment.sequence,
      } satisfies LiveSegment])), result.publish.windowMs, playlistUri);
      if (result.refresh) {
        this.lastRefresh = { ...result.refresh };
        if (this.core.hlsRecorderBehindLive(previous, playlistUri, result.refresh)) this.behindLive();
      }
      return result.text ?? text;
    } catch { return text; }
  }
}
