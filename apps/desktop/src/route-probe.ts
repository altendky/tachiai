import { connect, type Socket } from 'node:net';
import type { RouteTransportEvidence } from '../../../build/core/node/tachiai_core_web.js';

// Desktop's provider attempt for the route engine's startup walk (R2): can
// this saved route reach the provider? Main asks the route's own sidecar to
// open a tunnel to one of the provider's hosts, as the dispatcher does for
// the provider's traffic, and closes it at once; nothing is sent through it.
// The sidecar's answer is the evidence: an established tunnel admits the
// route, and a refused or failed one is the route's connect failure (D6). A
// provider's own answer (sign-in, region, entitlement) is left to the feed,
// which reports it with its own message.

const HEAD_LIMIT = 4096;

// The evidence when the route could not be reached at all, or refused the tunnel.
export const ROUTE_REFUSED: RouteTransportEvidence = { failure: 'connect', phase: 'connect', localCancellation: false };
export const ROUTE_TIMED_OUT: RouteTransportEvidence = { failure: 'timeout', phase: 'connect', localCancellation: false };
export const ROUTE_CANCELLED: RouteTransportEvidence = { failure: 'cancelled', phase: 'unknown', localCancellation: true };

// Opens a CONNECT tunnel to `target` (host:port) through a route sidecar on
// loopback and closes it; resolves undefined once the tunnel is established,
// or the evidence of why it was not.
export function probeRoute(port: number, authorization: string, target: string, timeoutMs: number,
  signal?: AbortSignal): Promise<RouteTransportEvidence | undefined> {
  return new Promise(resolve => {
    let socket: Socket | undefined, done = false, head = '';
    const finish = (result: RouteTransportEvidence | undefined) => {
      if (done) return;
      done = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      socket?.destroy(); resolve(result);
    };
    const abort = () => finish(ROUTE_CANCELLED);
    const timer = setTimeout(() => finish(ROUTE_TIMED_OUT), Math.max(0, timeoutMs));
    if (signal?.aborted) { finish(ROUTE_CANCELLED); return; }
    signal?.addEventListener('abort', abort, { once: true });
    try {
      socket = connect({ host: '127.0.0.1', port }, () => {
        socket!.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: ${authorization}\r\n\r\n`);
      });
    } catch { finish(ROUTE_REFUSED); return; }
    socket.setEncoding('latin1');
    socket.on('data', (chunk: string) => {
      head += chunk;
      if (head.length > HEAD_LIMIT) { finish(ROUTE_REFUSED); return; }
      if (!head.includes('\r\n')) return;
      finish(/^HTTP\/1\.[01] 200 /.test(head) ? undefined : ROUTE_REFUSED);
    });
    socket.on('error', () => finish(ROUTE_REFUSED));
    socket.on('close', () => finish(ROUTE_REFUSED));
  });
}
