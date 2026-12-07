// ABEMA's media, CDN and license URL rules are the shared core's (#991), as
// on Android. The app's guest loads them before its source and license
// checks; the provider frame, which cannot run the core, uses its checked
// copy (abema-media-rules.ts).
type Core = typeof import('../../../build/core/web/tachiai_core_web.js');
export type AbemaMediaCore = Pick<Core, 'abemaMediaSourceVerdict' | 'abemaReplaySourceBound' | 'abemaLicenseAllowed'>;
let loadingCore: Promise<AbemaMediaCore> | undefined;
export function loadAbemaMediaCore(): Promise<AbemaMediaCore> {
  const loading = loadingCore ??= (async () => {
    const core: Core = await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}core/tachiai_core_web.js`);
    await core.default(); return core;
  })();
  loading.catch(() => { if (loadingCore === loading) loadingCore = undefined; });
  return loading;
}
