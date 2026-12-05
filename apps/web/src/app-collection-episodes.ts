import type { AppConfiguredSource } from './app-config';
import { renderText } from './core-text';
import { AppEpisodesError, type AppEpisodeEntry, type AppEpisodePage, type AppEpisodesFailure } from './app-services';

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

// Android's collectionEpisodesFailureMessage.
export function collectionEpisodesFailureMessage(reason: AppEpisodesFailure): string {
  switch (reason) {
    case 'NOT_FOUND': return 'This collection was not found.';
    case 'RATE_LIMITED': return 'The provider is limiting requests. Try again shortly.';
    case 'UNSUPPORTED': case 'NOT_VERIFIED': return 'Episodes are not available for this collection now. Check its route in Providers.';
    // Includes a load interrupted by leaving the app.
    case 'ACCESS_REQUIRED': case 'TEMPORARY': case 'INVALID_INPUT': return 'Episodes could not be loaded.';
  }
}

// A listed length in the shared core's English (#991), as on Android:
// `1h 58m`, `45m`, or `40s` under a minute; minutes round to the nearest
// (conformance/catalog/duration.json). Nothing outside 1 second to 7 days.
export type DurationCore = Pick<typeof import('../../../build/core/web/tachiai_core_web.js'), 'catalogDuration' | 'catalogDurationText'>;
export function formatCatalogDuration(core: DurationCore, seconds: number): string | undefined {
  const duration = core.catalogDuration(seconds);
  return duration ? renderText(core.catalogDurationText(duration)) : undefined;
}

const resourceKey = (entry: AppEpisodeEntry) => [entry.resource.kind, entry.resource.identity, entry.resource.intent].join('|');

// Android's PickerCollectionEpisodes, without its account readiness check:
// the web lists through an anonymous guest, as its ABEMA playback prepares.
export class PickerCollectionEpisodes {
  private readonly states = new Map<string, CollectionEpisodesState>();
  private readonly cursors = new Map<string, string>();
  private readonly requests = new Map<string, { token: number; controller: AbortController }>();
  private generation = 0;
  constructor(
    private readonly browse: (source: AppConfiguredSource, group: string | undefined, cursor: string | undefined, signal: AbortSignal) => Promise<AppEpisodePage>,
    private readonly changed: () => void,
  ) {}
  private key(source: AppConfiguredSource) { return [source.instanceId, source.resource.kind, source.resource.identity].join('|'); }
  state(source: AppConfiguredSource): CollectionEpisodesState { return this.states.get(this.key(source)) ?? empty(); }
  // more = false (re)loads the current group from the newest page; true
  // appends the next page.
  load(source: AppConfiguredSource, more: boolean) { this.request(source, more, this.state(source).group); }
  // Lists another of the collection's groups from its newest page.
  selectGroup(source: AppConfiguredSource, group: string) {
    const current = this.state(source);
    if (group === current.group || !current.groups.some(item => item.id === group)) return;
    this.request(source, false, group);
  }
  private request(source: AppConfiguredSource, more: boolean, group: string | undefined) {
    const key = this.key(source), current = this.state(source);
    // A tab switch supersedes a pending load; anything else waits for it.
    if (current.loading && (more || group === current.group)) return;
    // A continuation is single use; a failed or missing one restarts from the newest page.
    const cursor = more ? this.cursors.get(key) : undefined;
    if (more && cursor === undefined) return;
    this.cursors.delete(key);
    const switching = group !== current.group;
    this.states.set(key, switching ? { ...current, entries: [], group, loading: true, more: false, failure: undefined } :
      { ...current, loading: true, failure: undefined });
    const previousRequest = this.requests.get(key); previousRequest?.controller.abort();
    const token = (previousRequest?.token ?? 0) + 1, controller = new AbortController(), local = this.generation;
    this.requests.set(key, { token, controller });
    const latest = () => local === this.generation && this.requests.get(key)?.token === token;
    this.changed();
    // A continuation already names its group.
    void Promise.resolve().then(() => this.browse(source, more ? undefined : group, cursor, controller.signal)).then(page => {
      if (!latest()) return;
      const previous = this.states.get(key) ?? empty();
      if (page.cursor !== undefined) this.cursors.set(key, page.cursor);
      const entries = [...(more ? previous.entries : []), ...page.entries], seen = new Set<string>();
      this.states.set(key, { entries: entries.filter(entry => { const id = resourceKey(entry); if (seen.has(id)) return false; seen.add(id); return true; }),
        loading: false, loaded: true, more: page.cursor !== undefined, groups: page.groups,
        group: page.group ?? (group !== undefined && page.groups.some(item => item.id === group) ? group : undefined) });
      this.changed();
    }, error => {
      if (!latest()) return;
      const previous = this.states.get(key) ?? empty();
      this.states.set(key, { ...previous, loading: false, loaded: true, more: false,
        failure: collectionEpisodesFailureMessage(error instanceof AppEpisodesError ? error.failure : 'TEMPORARY') });
      this.changed();
    });
  }
  // Ends every listing; loaded pages are discarded with the session.
  close() {
    this.generation++;
    for (const request of this.requests.values()) request.controller.abort();
    this.states.clear(); this.cursors.clear(); this.requests.clear();
  }
}
