import { protectedReplayBinding } from './abema-protected-binding';
import { mediaRequestTiming } from './media-request-timer';
import { DASH_ADMISSION_NAMES, dashAdmission } from './abema-dash-policy';
import { AbemaProtectedPlayback } from './abema-protected-playback';

declare global {
  interface Window {
    __episodeTakeFetch?: () => typeof fetch;
    __episodeOpaqueTransform?: (value: unknown, userId: string) => ArrayBuffer;
    abemaProtectedProof?: {
      prepare(value: unknown, limits: unknown): Promise<'ready' | 'refused'>;
      play(): Promise<'playing' | 'refused'>;
      evidence(): ReturnType<AbemaProtectedPlayback['evidence']> | null;
      close(): Promise<'confirmed' | 'unconfirmed'>;
    };
  }
}

let proof: AbemaProtectedPlayback | undefined, used = false, retired = false;
const api = Object.freeze({
  // limits: the shared core's limits, which the host reads and sends as the
  // app sends its player frame: requestMs for one ABEMA request (#1258),
  // media for each media request (#1263) and admission for what one manifest
  // may declare (#1276). This page has no core of its own:
  // its frozen runtime globals leave no fetch to load one.
  async prepare(value: unknown, limits: unknown): Promise<'ready' | 'refused'> {
    if (used || retired) return 'refused';
    used = true;
    try {
      if (!limits || typeof limits !== 'object' || Object.keys(limits).sort().join() !== 'admission,media,requestMs') return 'refused';
      const { requestMs, media, admission } = limits as { requestMs: unknown; media: unknown; admission: unknown };
      if (!Number.isSafeInteger(requestMs) || (requestMs as number) < 1 || (requestMs as number) > 120000) return 'refused';
      if (!media || typeof media !== 'object' || Object.keys(media).sort().join() !== 'headersMs,manifestBytes,responseBytes,stallMs') return 'refused';
      const mediaTiming = mediaRequestTiming(media as Parameters<typeof mediaRequestTiming>[0]);
      if (!admission || typeof admission !== 'object' || Object.keys(admission).sort().join() !== [...DASH_ADMISSION_NAMES].sort().join()) return 'refused';
      const declared = dashAdmission(admission as Parameters<typeof dashAdmission>[0]);
      const binding = protectedReplayBinding(value);
      const take = window.__episodeTakeFetch, transform = window.__episodeOpaqueTransform;
      if (typeof take !== 'function' || typeof transform !== 'function') return 'refused';
      const fetch = take();
      delete window.__episodeTakeFetch;
      proof = new AbemaProtectedPlayback(document.getElementById('surface')!, binding, { fetch, transform, requestMs: requestMs as number,
        media: mediaTiming, admission: declared });
      const result = await proof.prepare();
      (document.getElementById('play') as HTMLButtonElement).disabled = retired || result !== 'ready';
      return retired ? 'refused' : result;
    } catch { await proof?.close(); return 'refused'; }
  },
  play: async (): Promise<'playing' | 'refused'> => !retired && proof ? proof.play() : 'refused',
  evidence: () => proof?.evidence() ?? null,
  close: async (): Promise<'confirmed' | 'unconfirmed'> => {
    retired = true;
    (document.getElementById('play') as HTMLButtonElement).disabled = true;
    return proof ? proof.close() : 'confirmed';
  },
});
Object.defineProperty(window, 'abemaProtectedProof', { value: api });
document.getElementById('play')!.onclick = () => { void api.play(); };
window.addEventListener('pagehide', () => { void api.close(); });
