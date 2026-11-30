import workerSource from './abema-app-worker.ts?raw';
import { serveProviderFrame } from './provider-frame-channel';

export interface AbemaAppWorkerHost { createWorker(): Worker }
declare global { interface Window { abemaAppWorkerHost?: AbemaAppWorkerHost } }

// This document runs at ABEMA's own frame origin, never the app origin. The app
// sends each job over its port; this host relays it to a fresh worker and
// returns only the worker's single string reply.
// A Blob worker inherits this static document's connect-src 'none'. A worker
// fetched as a separate URL would instead need its own response CSP headers.
if (window.parent !== window && location.origin !== 'null' &&
    location.pathname.endsWith('/abema-app-worker-host.html')) {
  const policy = document.querySelector<HTMLMetaElement>('meta[http-equiv="Content-Security-Policy"]')?.content;
  if (policy && /(?:^|;)\s*connect-src\s+'none'\s*(?:;|$)/.test(policy) &&
      /(?:^|;)\s*worker-src\s+blob:\s*(?:;|$)/.test(policy)) {
    const host: AbemaAppWorkerHost = Object.freeze({ createWorker() {
      const url = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
      try { return new Worker(url); } finally { URL.revokeObjectURL(url); }
    } });
    Object.defineProperty(window, 'abemaAppWorkerHost', { value: host });
    let current: { stop(): void } | undefined;
    serveProviderFrame('abema', {
      run: message => new Promise<string | null>(resolve => {
        if (current) { resolve(null); return; }
        const artifacts = (message as { artifacts?: unknown } | null)?.artifacts;
        const transfer = Array.isArray(artifacts) ? artifacts.map(item => (item as { bytes?: unknown } | null)?.bytes)
          .filter((bytes): bytes is ArrayBuffer => bytes instanceof ArrayBuffer) : [];
        const worker = host.createWorker();
        const finish = (value: string | null) => {
          if (current !== job) return; current = undefined;
          worker.terminate(); worker.onmessage = worker.onerror = worker.onmessageerror = null; resolve(value);
        };
        const job = { stop: () => finish(null) }; current = job;
        worker.onmessage = event => finish(typeof event.data === 'string' ? event.data : null);
        worker.onerror = event => { event.preventDefault(); finish(null); };
        worker.onmessageerror = () => finish(null);
        try { worker.postMessage(message, transfer); } catch { finish(null); }
      }),
      cancel: () => { current?.stop(); },
    });
  }
}
