import type { CatalogLabels, CatalogPageFailure, CatalogPageState, CatalogPageTail } from '../../../build/core/web/tachiai_core_web.js';
import type { AppResource } from './app-config';
import type { AppCatalogAccess, AppCatalogCapabilities, AppCatalogFailure } from './app-services';
import { renderText } from './core-text';

// Find streams' rules come from the shared core (#991), as on Android
// (CatalogPaging.kt); its session (#1555) keeps the listings and their pages.
export type CatalogCore = Pick<typeof import('../../../build/core/web/tachiai_core_web.js'),
  'catalogLimits' | 'playbackLimits' | 'catalogPageApply' | 'catalogPageTail' | 'catalogPageEndText' | 'catalogNavigationApply' | 'catalogDuration' |
  'catalogDurationText' | 'catalogFailureNotice' | 'catalogFailureText' | 'collectionEpisodesFailure' | 'collectionEpisodesFailureText' |
  'catalogAccessText' | 'catalogMetadataRefreshText' | 'catalogNoticeText' | 'catalogEntryDetailsText' | 'settingsText' |
  'replayLengthNext' | 'replayLengthAccepted' | 'replayLengthFinish' | 'replayLengthLimits' | 'twitchCatalogLabels' |
  'catalogListingKind' | 'catalogBackLine' | 'catalogChildHeadingText' | 'catalogRetryLine' | 'twitchUncheckedVideoTitle' |
  'catalogAccessFailure' | 'catalogListingAccess' | 'catalogRetryAction' | 'catalogSearchInput' | 'findStreamsStart' | 'findStreamsNext' |
  'abemaChannelLookupId'>;
export type { CatalogPageFailure, CatalogPageState, CatalogPageTail };

let loading: Promise<CatalogCore> | undefined;
export function loadCatalogCore(): Promise<CatalogCore> {
  return loading ??= (async () => {
    const core: typeof import('../../../build/core/web/tachiai_core_web.js') =
      await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}core/tachiai_core_web.js`);
    await core.default(); return core;
  })();
}

// Discovery's failure as the core names it.
export const pageFailure = (failure: AppCatalogFailure) => failure.toLowerCase().replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase()) as CatalogPageFailure;
// A provider catalog's Find streams tabs and child lists, with the shared
// core's labels (abema_catalog_labels, twitch_catalog_labels, #1382) as on
// Android. `browse` is this app's collection for the browse tab, which is
// shown first unless the provider names another. `collections` gives each
// collection's access (undefined: the instance's), or false when this app
// does not list it.
export function catalogCapabilities(labels: CatalogLabels, browse: string,
  collections: (id: string) => AppCatalogAccess | undefined | false): AppCatalogCapabilities {
  return { browse: { id: browse, title: labels.browseTitle },
    collections: labels.collections.flatMap(({ id, title }) => {
      const access = collections(id);
      return access === false ? [] : [{ id, title, ...(access ? { access } : {}) }];
    }),
    initial: labels.initialCollection ?? browse, search: true, lookup: true,
    children: labels.children.map(({ kind, intent, label, headingPrefix }) =>
      ({ kind, intent: intent.toUpperCase() as AppResource['intent'], label, heading: headingPrefix })) };
}

// A failed request in Find streams and a collection's episode listing
// failure, in the shared core's English (#991) as on Android; a retry time
// in the device's medium date and time.
export const catalogFailureExplanation = (core: Pick<CatalogCore, 'catalogFailureNotice' | 'catalogFailureText'>, failure: AppCatalogFailure, retryAtMs?: number): string =>
  pageFailureExplanation(core, pageFailure(failure), retryAtMs);
export const pageFailureExplanation = (core: Pick<CatalogCore, 'catalogFailureNotice' | 'catalogFailureText'>, failure: CatalogPageFailure, retryAtMs?: number): string =>
  renderText(core.catalogFailureText(core.catalogFailureNotice(failure, retryAtMs ?? null)));
export const collectionEpisodesFailureMessage = (core: CatalogCore, failure: AppCatalogFailure): string =>
  renderText(core.collectionEpisodesFailureText(core.collectionEpisodesFailure(pageFailure(failure))));
// Find streams' access lines in the core's English (#991), as Android's
// catalogAccessExplanation and metadataRefreshExplanation
// (StreamManagementScreen.kt). CHECKING reads as Android's access before it
// is checked: not verified for a list, none yet for Refresh metadata.
const coreAccess = (access: Exclude<AppCatalogAccess, 'CHECKING'>) =>
  access.toLowerCase().replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase()) as Parameters<CatalogCore['catalogAccessText']>[0];
export const catalogAccessExplanation = (core: Pick<CatalogCore, 'catalogAccessText'>, access: AppCatalogAccess) =>
  renderText(core.catalogAccessText(coreAccess(access === 'CHECKING' ? 'NOT_VERIFIED' : access)));
export function metadataRefreshExplanation(core: Pick<CatalogCore, 'catalogMetadataRefreshText'>, access: AppCatalogAccess): string | undefined {
  const text = core.catalogMetadataRefreshText(access === 'CHECKING' ? null : coreAccess(access));
  return text ? renderText(text) : undefined;
}
