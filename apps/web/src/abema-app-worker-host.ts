import workerSource from './abema-app-worker.ts?raw';

export interface AbemaAppWorkerHost { createWorker(): Worker }
declare global { interface Window { abemaAppWorkerHost?: AbemaAppWorkerHost } }

// A Blob worker inherits this static document's connect-src 'none'. A worker
// fetched as a separate URL would instead need its own response CSP headers.
if (window.parent !== window && location.origin !== 'null' &&
    location.pathname.endsWith('/abema-app-worker-host.html')) {
  const policy = document.querySelector<HTMLMetaElement>('meta[http-equiv="Content-Security-Policy"]')?.content;
  if (policy && /(?:^|;)\s*connect-src\s+'none'\s*(?:;|$)/.test(policy) &&
      /(?:^|;)\s*worker-src\s+blob:\s*(?:;|$)/.test(policy)) {
    Object.defineProperty(window, 'abemaAppWorkerHost', { value: Object.freeze({ createWorker() {
      const url = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
      try { return new Worker(url); } finally { URL.revokeObjectURL(url); }
    } }) });
  }
}
