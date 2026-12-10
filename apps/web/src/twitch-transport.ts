// Actual browser Fetch boundary. Playwright routing can distort CORS behavior.
export function createClosedBrowserFetch(
  admit: (url: URL, method: string) => boolean | Promise<boolean>,
): typeof fetch {
  return async (input, options = {}) => {
    if (typeof input !== 'string' && !(input instanceof URL)) throw new Error('Request refused');
    const url = new URL(String(input));
    const method = options.method ?? 'GET';
    if (url.username || url.password || url.hash) throw new Error('Request refused');
    // A synchronous admission starts the fetch at once, as before; only an
    // asynchronous one (the account's Helix guard, which loads the core) waits.
    const admitted = admit(url, method);
    if (!(typeof admitted === 'boolean' ? admitted : await admitted)) throw new Error('Request refused');
    return globalThis.fetch(url.href, {
      ...options, mode: 'cors', credentials: 'omit', redirect: 'error', cache: 'no-store',
    });
  };
}

export type TwitchApiCore = Pick<typeof import('../../../build/core/web/tachiai_core_web.js'), 'twitchApiRequestAdmitted'>;
// Twitch's authorization and GraphQL requests a page may send: the shared
// core's allowlist (twitch_api_request_admitted, #1372).
export function admittedTwitchApi(core: TwitchApiCore, url: URL, method: string): boolean {
  try { return core.twitchApiRequestAdmitted(method, url.href); } catch { return false; }
}
