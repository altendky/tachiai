// ABEMA's media, CDN and license URL rules are the shared core's (#991), as
// on Android. The app's guest loads them before its source and license
// checks; the provider frame, which cannot run the core, uses its checked
// copy (abema-protected-binding.ts).
type Core = typeof import('../../../build/core/web/tachiai_core_web.js');
export type AbemaMediaCore = Pick<Core, 'abemaMediaSourceVerdict' | 'abemaReplaySourceBound' | 'abemaReplayStreamAllowed' |
  'abemaLicenseAllowed' | 'abemaLivePlaylistUsable'>;
// One pair the provider's manifest-query builder adds to a replay's manifest.
export type AbemaQueryPair = Parameters<Core['abemaReplaySourceBound']>[4][number];
// ABEMA's request URLs and the answers the guest and series pages read are
// the shared core's too (#1300), as Android's runtime builds and reads them.
export type AbemaProviderCore = Pick<Core, 'abemaRequestUrl' | 'abemaRequestOperation' | 'abemaSeriesStructure' |
  'abemaSeriesSections' | 'abemaSeriesContents' | 'abemaLiveChannel' | 'abemaRegion' | 'abemaSlotPlan' | 'abemaReplayEligibility' |
  'abemaTimetable' | 'abemaSchedulePage' | 'abemaSearchModules' | 'abemaSearchRequest' | 'abemaSearchStep' | 'abemaReplayLengthSlot' |
  'abemaManifestSeconds' | 'abemaReplayLengthManifest' | 'dashManifestLimits' | 'abemaGuestProfileUserId' |
  'replayLengthLimits' | 'abemaSeriesLimits' | 'abemaSeriesParent' | 'abemaSeriesRequest' | 'abemaSeriesStep' | 'abemaSeriesChainStep' |
  'abemaReplayLengthRunsStart' | 'abemaReplayLengthRunsApply' | 'abemaSearchIntent' | 'abemaLookupRoute' | 'abemaResponseBytes' |
  'abemaBootstrapFeedFailure' | 'abemaAccountFeedFailure' | 'feedFailureLimits' | 'abemaIdentityValid' | 'abemaAppVersion' | 'abemaChannelAiring' |
  'abemaTimelineAnswerPrefix'>;
let loadingCore: Promise<Core> | undefined;
function loadCore(): Promise<Core> {
  const loading = loadingCore ??= (async () => {
    const core: Core = await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}core/tachiai_core_web.js`);
    await core.default(); return core;
  })();
  loading.catch(() => { if (loadingCore === loading) loadingCore = undefined; });
  return loading;
}
export const loadAbemaMediaCore = (): Promise<AbemaMediaCore> => loadCore();
export const loadAbemaProviderCore = (): Promise<AbemaProviderCore> => loadCore();
