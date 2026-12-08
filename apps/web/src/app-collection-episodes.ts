import type { AppConfiguredSource } from './app-config';
import { BEFORE_CORE, renderText } from './core-text';
import { collectionEpisodesFailureMessage, loadCatalogCore } from './app-catalog-paging';
import { AppEpisodesError, type AppEpisodeEntry, type AppEpisodePage } from './app-services';
import type { CollectionEpisodesEvent, CollectionEpisodesOutcome, CollectionEpisodesPaging } from '../../../build/core/web/tachiai_core_web.js';

// One collection's episode list on the main picker (#550), newest first in the
// provider's own order, as Android's CollectionEpisodes. Pages already loaded
// stay for the session. groups are the provider's episode groups (tabs, #622)
// in its order, and group the one listed; both stay empty/undefined for
// collections without groups.
export interface CollectionEpisodesState {
  entries: AppEpisodeEntry[];
  loading: boolean;
  loaded: boolean;
  more: boolean;
  failure?: string;
  groups: { id: string; title: string }[];
  group?: string;
}
const empty = (): CollectionEpisodesState => ({ entries: [], loading: false, loaded: false, more: false, groups: [] });

// A listed length in the shared core's English (#991), as on Android:
// `1h 58m`, `45m`, or `40s` under a minute; minutes round to the nearest
// (conformance/catalog/duration.json). Nothing outside 1 second to 7 days.
export type DurationCore = Pick<typeof import('../../../build/core/web/tachiai_core_web.js'), 'catalogDuration' | 'catalogDurationText'>;
export function formatCatalogDuration(core: DurationCore, seconds: number): string | undefined {
  const duration = core.catalogDuration(seconds);
  return duration ? renderText(core.catalogDurationText(duration)) : undefined;
}

// The shared core's paging rules (#991), as Android's: collection_episodes_apply.
export type EpisodesCore = Pick<typeof import('../../../build/core/web/tachiai_core_web.js'), 'collectionEpisodesApply'>;

// Android's PickerCollectionEpisodes, without its account readiness check:
// the web lists through an anonymous guest, as its ABEMA playback prepares.
// The shared core decides each read, its single-use continuation, a group
// switch replacing a pending read and which episodes are listed; this keeps
// the entries and makes the requests.
export class PickerCollectionEpisodes {
  private readonly states = new Map<string, CollectionEpisodesState>();
  private readonly pagings = new Map<string, CollectionEpisodesPaging>();
  private readonly requests = new Map<string, AbortController>();
  private generation = 0;
  constructor(
    private readonly browse: (source: AppConfiguredSource, group: string | undefined, cursor: string | undefined, signal: AbortSignal) => Promise<AppEpisodePage>,
    private readonly changed: () => void,
    // The picker's core, loaded before any collection is listed.
    private readonly core: () => EpisodesCore | undefined,
  ) {}
  private key(source: AppConfiguredSource) { return [source.instanceId, source.resource.kind, source.resource.identity].join('|'); }
  state(source: AppConfiguredSource): CollectionEpisodesState { return this.states.get(this.key(source)) ?? empty(); }
  // more = false (re)loads the current group from the newest page; true
  // appends the next page.
  load(source: AppConfiguredSource, more: boolean) { this.request(source, { kind: 'load', more }); }
  // Lists another of the collection's groups from its newest page.
  selectGroup(source: AppConfiguredSource, group: string) { this.request(source, { kind: 'selectGroup', group }); }
  private apply(core: EpisodesCore, key: string, event: CollectionEpisodesEvent): CollectionEpisodesOutcome {
    const applied = core.collectionEpisodesApply(this.pagings.get(key) ?? null, [event]);
    this.pagings.set(key, applied.state); return applied.outcomes[0];
  }
  private request(source: AppConfiguredSource, event: CollectionEpisodesEvent) {
    const core = this.core();
    if (!core) return;
    const key = this.key(source), read = this.apply(core, key, event);
    if (read.kind !== 'read') return;
    const current = this.state(source), paging = this.pagings.get(key)!;
    this.states.set(key, { ...current, ...(read.cleared ? { entries: [] } : {}), group: paging.group ?? undefined, loading: true, more: paging.more, failure: undefined });
    this.requests.get(key)?.abort();
    const controller = new AbortController(), local = this.generation;
    this.requests.set(key, controller);
    const latest = () => local === this.generation && this.pagings.get(key)?.request === read.request;
    this.changed();
    const keyOf = (entry: AppEpisodeEntry) => ({ provider: source.service, kind: entry.resource.kind, identity: entry.resource.identity, intent: entry.resource.intent });
    void Promise.resolve().then(() => this.browse(source, read.group ?? undefined, read.cursor ?? undefined, controller.signal)).then(page => {
      if (local !== this.generation) return;
      const previous = this.states.get(key) ?? empty();
      const listed = this.apply(core, key, { kind: 'page', request: read.request, keys: page.entries.map(keyOf), nextCursor: page.cursor ?? null,
        groups: page.groups.map(group => group.id), group: page.group ?? null });
      if (listed.kind !== 'listed') return;
      const paging = this.pagings.get(key)!;
      this.states.set(key, { entries: listed.entries.map(from => from.kind === 'previous' ? previous.entries[from.index] : page.entries[from.index]),
        loading: false, loaded: true, more: paging.more, groups: page.groups, ...(paging.group !== null ? { group: paging.group } : {}) });
      this.changed();
    }, async error => {
      // Android's collectionEpisodesFailureMessage: the shared core's rule
      // and English (#991), loaded with the picker.
      const reason = error instanceof AppEpisodesError ? error.failure : 'TEMPORARY';
      const failure = await loadCatalogCore().then(core => collectionEpisodesFailureMessage(core, reason), () => BEFORE_CORE.episodesUnloaded);
      if (!latest() || this.apply(core, key, { kind: 'failed', request: read.request }).kind !== 'failureShown') return;
      const previous = this.states.get(key) ?? empty();
      this.states.set(key, { ...previous, loading: false, loaded: true, more: false, failure });
      this.changed();
    });
  }
  // Ends every listing; loaded pages are discarded with the session.
  close() {
    this.generation++;
    for (const request of this.requests.values()) request.abort();
    this.states.clear(); this.pagings.clear(); this.requests.clear();
  }
}
