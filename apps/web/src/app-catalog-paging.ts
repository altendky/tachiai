import type { CatalogEntrySource, CatalogListingKind, CatalogNavigationEvent, CatalogNavigationOutcome, CatalogPageEvent, CatalogPageFailure,
  CatalogPageOutcome, CatalogPageState, CatalogShownListing } from '../../../build/core/web/tachiai_core_web.js';
import type { AppProvider, AppStream } from './app-config';
import { renderText } from './core-text';
import type { AppCatalogAccess, AppCatalogFailure, AppCatalogQuery } from './app-services';

// Find streams' paging and navigation rules come from the shared core
// (#991), as on Android (CatalogPaging.kt): the 500-result rule,
// deduplication by full resource identity, the continuation guards, which
// failures clear discovery, the child-list depth and the kept tab listings.
// Discovery keeps the entries and frames.
export type CatalogCore = Pick<typeof import('../../../build/core/web/tachiai_core_web.js'),
  'catalogLimits' | 'catalogPageApply' | 'catalogNavigationApply' | 'catalogDuration' | 'catalogDurationText' | 'catalogAccessText' |
  'catalogFailureText' | 'catalogMetadataRefreshText' | 'catalogNoticeText' | 'catalogTruncatedText' | 'collectionEpisodesFailureText'>;
export type { CatalogPageState };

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

export const catalogPageState = (provider: AppProvider, entries: readonly Entry[], nextCursor: string | undefined, truncated: boolean): CatalogPageState =>
  ({ keys: pageKeys(provider, entries), nextCursor: nextCursor ?? null, truncated, rebuild: null });

export function catalogPage(core: CatalogCore, state: CatalogPageState | null, event: CatalogPageEvent): [CatalogPageState, CatalogPageOutcome] {
  const applied = core.catalogPageApply(state, [event]); return [applied.state, applied.outcomes[0]];
}
// A page answering a request that sent `cursor` (a rebuild's when `rebuild`).
export const catalogPageEvent = (provider: AppProvider, cursor: string | undefined, entries: readonly Entry[], nextCursor: string | undefined,
  rebuild = false): CatalogPageEvent => ({ kind: rebuild ? 'rebuildPage' : 'page', cursor: cursor ?? null, keys: pageKeys(provider, entries), nextCursor: nextCursor ?? null });

// The listed entries, from the list before the event and the event's page.
export const resolveEntries = (sources: readonly CatalogEntrySource[], previous: readonly Entry[], page: readonly Entry[]) =>
  sources.map(source => source.kind === 'previous' ? previous[source.index] : page[source.index]);

export const pageFailure = (failure: AppCatalogFailure) => failure.toLowerCase().replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase()) as CatalogPageFailure;
// Whether a failed request clears discovery: lost access, or a refused
// continuation of the shown listing (`cursor`). During a rebuild (`paging`
// holds it) only lost access does.
export const catalogFailureClears = (core: CatalogCore, failure: AppCatalogFailure, cursor?: string, paging: CatalogPageState | null = null) =>
  catalogPage(core, paging, { kind: 'failed', failure: pageFailure(failure), cursor: cursor ?? null })[1].kind === 'cleared';

export const catalogListingKind = (query: AppCatalogQuery): CatalogListingKind => 'parent' in query ? 'children' : 'search' in query ? 'search' : 'tab';
export const catalogShownListing = (tab: string | undefined, query: AppCatalogQuery, loading: boolean, hasEntries: boolean,
  root: AppCatalogQuery | undefined): CatalogShownListing =>
  ({ tab: tab ?? null, kind: catalogListingKind(query), loading, hasEntries, root: root ? catalogListingKind(root) : null });

export const catalogNavigation = (core: CatalogCore, childLists: number, tabs: Iterable<string>, event: CatalogNavigationEvent): CatalogNavigationOutcome =>
  core.catalogNavigationApply({ childLists, tabs: [...tabs] }, [event]).outcomes[0];

// Find streams' lines in the core's English (#991), as Android's
// catalogAccessExplanation, catalogFailureExplanation and
// metadataRefreshExplanation (StreamManagementScreen.kt). CHECKING reads as
// Android's access before it is checked: not verified for a list, none yet
// for Refresh metadata.
const coreAccess = (access: Exclude<AppCatalogAccess, 'CHECKING'>) =>
  access.toLowerCase().replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase()) as Parameters<CatalogCore['catalogAccessText']>[0];
export const catalogAccessExplanation = (core: CatalogCore, access: AppCatalogAccess) =>
  renderText(core.catalogAccessText(coreAccess(access === 'CHECKING' ? 'NOT_VERIFIED' : access)));
export const catalogFailureExplanation = (core: Pick<CatalogCore, 'catalogFailureText'>, failure: AppCatalogFailure, retryAtMs?: number) =>
  renderText(core.catalogFailureText(pageFailure(failure), retryAtMs ?? null));
export function metadataRefreshExplanation(core: Pick<CatalogCore, 'catalogMetadataRefreshText'>, access: AppCatalogAccess): string | undefined {
  const text = core.catalogMetadataRefreshText(access === 'CHECKING' ? null : coreAccess(access));
  return text ? renderText(text) : undefined;
}
