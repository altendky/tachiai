import type { Session } from 'electron';
import { withAllowedOrigin, withoutOrigin, type CorsAdmission, type ProviderRequest } from './policy.js';

// Bounded so a runaway page cannot grow this table. Past the bound a request
// is left unchanged and fails its ordinary CORS check instead.
const MAX_ADMITTED = 512;

// A preflight only asks whether the browser may send the request. The server
// still decides the request itself, so an admitted preflight that the server
// answers outside 2xx (it no longer sees an Origin) is answered as allowed.
const PREFLIGHT_ALLOWED = 'HTTP/1.1 204 No Content';

// Installs the session's only header, completion and error listeners;
// Electron allows one per event, so `failed` hears every request's network
// error. `admit` decides each request. An admitted request loses its Origin,
// and its response (or its preflight's) gets exact grants (`withAllowedOrigin`)
// for the one origin `admit` admitted it from: the app's, or the provider
// frame's its rule names.
// An error status is granted too (#1185), so the page reads the provider's
// 403, 404 or 429 as Android does instead of a CORS failure without one.
export function installProviderCors(session: Session, origin: string, urls: readonly string[],
  admit: (request: ProviderRequest) => CorsAdmission | undefined, failed?: (details: { url: string; error: string }) => void): void {
  const admitted = new Map<number, CorsAdmission>();
  const filter = { urls: [...urls] };
  session.webRequest.onBeforeSendHeaders(filter, (details, callback) => {
    const admission = admitted.size >= MAX_ADMITTED ? undefined : admit({ url: details.url, method: details.method,
      resourceType: details.resourceType, requestHeaders: details.requestHeaders });
    if (!admission) { callback({}); return; }
    admitted.set(details.id, admission);
    callback({ requestHeaders: withoutOrigin(details.requestHeaders) });
  });
  session.webRequest.onHeadersReceived(filter, (details, callback) => {
    const admission = admitted.get(details.id);
    if (!admission) { callback({}); return; }
    const responseHeaders = withAllowedOrigin(details.responseHeaders ?? {}, admission.origin ?? origin, admission);
    if (admission.preflight) {
      const ok = details.statusCode >= 200 && details.statusCode < 300;
      callback(ok ? { responseHeaders } : { responseHeaders, statusLine: PREFLIGHT_ALLOWED });
      return;
    }
    callback({ responseHeaders });
  });
  const release = (details: { id: number }) => { admitted.delete(details.id); };
  session.webRequest.onCompleted(filter, release);
  session.webRequest.onErrorOccurred(details => { release(details); failed?.(details); });
}
