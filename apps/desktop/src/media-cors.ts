import type { Session } from 'electron';
import { withAllowedOrigin, withoutOrigin, type MediaRequest } from './policy.js';

// Bounded so a runaway page cannot grow this table. Past the bound a request
// is left unchanged and fails its ordinary CORS check instead.
const MAX_ADMITTED = 512;

// Installs the session's only header listeners. `admit` decides each request;
// the response of an admitted request (below 400) gets the exact origin.
export function installMediaCors(session: Session, origin: string, urls: readonly string[],
  admit: (request: MediaRequest) => boolean): void {
  const admitted = new Set<number>();
  const filter = { urls: [...urls] };
  session.webRequest.onBeforeSendHeaders(filter, (details, callback) => {
    const request = { url: details.url, method: details.method, resourceType: details.resourceType,
      requestHeaders: details.requestHeaders };
    if (admitted.size >= MAX_ADMITTED || !admit(request)) { callback({}); return; }
    admitted.add(details.id);
    callback({ requestHeaders: withoutOrigin(details.requestHeaders) });
  });
  session.webRequest.onHeadersReceived(filter, (details, callback) => {
    if (!admitted.has(details.id) || details.statusCode >= 400) { callback({}); return; }
    callback({ responseHeaders: withAllowedOrigin(details.responseHeaders ?? {}, origin) });
  });
  const release = (details: { id: number }) => { admitted.delete(details.id); };
  session.webRequest.onCompleted(filter, release);
  session.webRequest.onErrorOccurred(filter, release);
}
