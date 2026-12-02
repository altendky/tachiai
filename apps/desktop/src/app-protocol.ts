import { readFile, stat } from 'node:fs/promises';
import type { Session } from 'electron';
import { APP_ORIGIN, APP_SCHEME, contentType, providerFrameOf, resolveAppAsset } from './policy.js';

// A standard, secure scheme gives the app one stable origin (so IndexedDB
// survives restarts), a secure context for media keys and same-origin workers
// and frames, without running a local server.
export const APP_SCHEME_PRIVILEGES = {
  scheme: APP_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true },
} as const;

const refusal = (status: number) => new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });

// Serves only files under the built web root, read-only. `runtime` answers
// ABEMA's runtime files from verified bytes (abema-runtime.ts) before the web
// root is consulted.
export function installAppProtocol(session: Session, root: string,
  runtime?: (request: Request) => Promise<Response | undefined>): void {
  session.protocol.handle(APP_SCHEME, async request => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return refusal(405);
    const served = await runtime?.(request).catch(() => refusal(404));
    if (served) return served;
    const file = resolveAppAsset(root, request.url);
    if (!file) return refusal(404);
    try {
      if (!(await stat(file)).isFile()) return refusal(404);
      const body = request.method === 'HEAD' ? null : await readFile(file);
      return new Response(body, { status: 200, headers: {
        'Content-Type': contentType(file),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-cache',
        // Provider frames exist only inside the app; app pages are never framed.
        'Content-Security-Policy': `frame-ancestors ${providerFrameOf(request.url) ? APP_ORIGIN : "'none'"}`,
      } });
    } catch {
      return refusal(404);
    }
  });
}
