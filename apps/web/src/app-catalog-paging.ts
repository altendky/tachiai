import type { CatalogEntrySource, CatalogLabels, CatalogListingKind, CatalogNavigationEvent, CatalogNavigationOutcome, CatalogPageEvent, CatalogPageFailure,
  CatalogPageOutcome, CatalogPageState, CatalogPageTail, CatalogShownListing } from '../../../build/core/web/tachiai_core_web.js';
import type { AppProvider, AppResource, AppStream } from './app-config';
import type { AppCatalogAccess, AppCatalogCapabilities, AppCatalogFailure, AppCatalogQuery } from './app-services';
import { renderText } from './core-text';

// Find streams' paging and navigation rules come from the shared core
// (#991), as on Android (CatalogPaging.kt): the 500-result rule,
// deduplication by full resource identity, the continuation guards, which
// failures clear discovery, the child-list depth, the kept tab listings and
// when the next page is read as the user nears the end (#1179). Discovery
// keeps the entries and frames.
export type CatalogCore = Pick<typeof import('../../../build/core/web/tachiai_core_web.js'),
  'catalogLimits' | 'playbackLimits' | 'catalogPageApply' | 'catalogPageTail' | 'catalogPageEndText' | 'catalogNavigationApply' | 'catalogDuration' |
  'catalogDurationText' | 'catalogFailureNotice' | 'catalogFailureText' | 'collectionEpisodesFailure' | 'collectionEpisodesFailureText' |
  'catalogAccessText' | 'catalogMetadataRefreshText' | 'catalogNoticeText' | 'catalogEntryDetailsText' | 'settingsText' |
  'replayLengthNext' | 'replayLengthAccepted' | 'replayLengthFinish' | 'replayLengthLimits' | 'twitchCatalogLabels' |
  'catalogListingKind' | 'catalogBackLine' | 'catalogChildHeadingText' | 'catalogRetryLine' | 'twitchUncheckedVideoTitle' |
  'catalogAccessFailure' | 'catalogListingAccess' | 'catalogRetryAction' | 'catalogSearchInput'>;
export type { CatalogPageFailure, CatalogPageState, CatalogPageTail };

let loading: Promise<CatalogCore> | undefined;
export function loadCatalogCore(): Promise<CatalogCore> {
  return loading ??= (async () => {
    const core: typeof import('../../../build/core/web/tachiai_core_web.js') =
      await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}core/tachiai_core_web.js`);
    await core.default(); return core;
  })();
}

type Entry = Omit<AppStream, 'id'>;
// An entry's full public identity: the provider with its resource's kind, identity and intent.
const pageKeys = (provider: AppProvider, entries: readonly Entry[]) =>
  entries.map(({ resource }) => ({ provider: provider.service, kind: resource.kind, identity: resource.identity, intent: resource.intent }));

export const catalogPageState = (provider: AppProvider, entries: readonly Entry[], nextCursor: string | undefined, truncated: boolean,
  requested?: string, failed?: CatalogPageFailure): CatalogPageState =>
  ({ keys: pageKeys(provider, entries), nextCursor: nextCursor ?? null, truncated, rebuild: null, requested: requested ?? null, failed: failed ?? null });

export function catalogPage(core: CatalogCore, state: CatalogPageState | null, event: CatalogPageEvent): [CatalogPageState, CatalogPageOutcome] {
  const applied = core.catalogPageApply(state, [event]); return [applied.state, applied.outcomes[0]];
}
// A page answering a request that sent `cursor` (a rebuild's when `rebuild`).
export const catalogPageEvent = (provider: AppProvider, cursor: string | undefined, entries: readonly Entry[], nextCursor: string | undefined,
  rebuild = false): CatalogPageEvent => ({ kind: rebuild ? 'rebuildPage' : 'page', cursor: cursor ?? null, keys: pageKeys(provider, entries), nextCursor: nextCursor ?? null });

// The listed entries, from the list before the event and the event's page.
export const resolveEntries = (sources: readonly CatalogEntrySource[], previous: readonly Entry[], page: readonly Entry[]) =>
  sources.map(source => source.kind === 'previous' ? previous[source.index] : page[source.index]);

// The core's failure as discovery names it.
const appFailure = (failure: CatalogPageFailure) => failure.replace(/[A-Z]/g, letter => '_' + letter).toUpperCase() as AppCatalogFailure;
export const pageFailure = (failure: AppCatalogFailure) => failure.toLowerCase().replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase()) as CatalogPageFailure;
// Whether a failed request clears discovery: lost access, or a refused
// continuation of the shown listing (`cursor`). During a rebuild (`paging`
// holds it) only lost access does.
export const catalogFailureClears = (core: CatalogCore, failure: AppCatalogFailure, cursor?: string, paging: CatalogPageState | null = null) =>
  catalogPage(core, paging, { kind: 'failed', failure: pageFailure(failure), cursor: cursor ?? null })[1].kind === 'cleared';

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

// What a listing lists, by the shared core's rule (Android's catalogListingKind).
export const catalogListingKind = (core: CatalogCore, query: AppCatalogQuery): CatalogListingKind =>
  core.catalogListingKind('parent' in query, false, 'search' in query);
export const catalogShownListing = (core: CatalogCore, tab: string | undefined, query: AppCatalogQuery, loading: boolean, hasEntries: boolean,
  root: AppCatalogQuery | undefined): CatalogShownListing =>
  ({ tab: tab ?? null, kind: catalogListingKind(core, query), loading, hasEntries, root: root ? catalogListingKind(core, root) : null });

export const catalogNavigation = (core: CatalogCore, childLists: number, tabs: Iterable<string>, event: CatalogNavigationEvent): CatalogNavigationOutcome =>
  core.catalogNavigationApply({ childLists, tabs: [...tabs] }, [event]).outcomes[0];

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
// Find streams' refusal of a list before any request, the shared core's
// (Android's StreamManagementController access and unavailable, #1555):
// `access` is the list's access, undefined when the capabilities do not name
// it (unsupported). Before the capabilities are known (`known` false, or the
// list's access still CHECKING) every list is not verified. Undefined when
// the list may be read.
export function catalogRefusal(core: Pick<CatalogCore, 'catalogListingAccess' | 'catalogAccessFailure'>, known: boolean,
  access: AppCatalogAccess | undefined): AppCatalogFailure | undefined {
  const checked = known && access !== 'CHECKING';
  const failure = core.catalogAccessFailure(core.catalogListingAccess(checked, checked && access ? coreAccess(access as Exclude<AppCatalogAccess, 'CHECKING'>) : null));
  return failure == null ? undefined : appFailure(failure);
}
export const catalogAccessExplanation = (core: Pick<CatalogCore, 'catalogAccessText'>, access: AppCatalogAccess) =>
  renderText(core.catalogAccessText(coreAccess(access === 'CHECKING' ? 'NOT_VERIFIED' : access)));
export function metadataRefreshExplanation(core: Pick<CatalogCore, 'catalogMetadataRefreshText'>, access: AppCatalogAccess): string | undefined {
  const text = core.catalogMetadataRefreshText(access === 'CHECKING' ? null : coreAccess(access));
  return text ? renderText(text) : undefined;
}
