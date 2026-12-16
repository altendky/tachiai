import type { AppProvider, AppResource, AppStream } from './app-config';
// A parent's listing may name one of its provider groups (#622).
export type AppCatalogQuery = { collection: string } | { search: string } | { parent: AppResource; group?: string };
// A listed entry; a broadcast may carry its scheduled times for its row (#1754).
export type AppCatalogEntry = Omit<AppStream, 'id'> & { broadcastTimes?: { startEpochMs: number; endEpochMs: number } };
// A parent's page also carries its provider groups and the one listed.
export interface AppCatalogPage { entries: AppCatalogEntry[]; cursor?: string; groups?: { id: string; title: string }[]; group?: string }
// Android's CatalogAccess for a collection that needs separate access (ABEMA's
// My List on desktop). CHECKING: still being checked, like Android's loading
// capabilities; its tab waits. A collection without one is always browsable.
export type AppCatalogAccess = 'AVAILABLE' | 'AUTHORIZATION_REQUIRED' | 'RECONNECT_REQUIRED' | 'NOT_VERIFIED' | 'CHECKING';
// Android's CatalogFailure. A browse that rejects with one shows Android's
// explanation (catalogFailureExplanation); other failures keep the generic message.
export type AppCatalogFailure = 'ACCESS_REQUIRED' | 'UNSUPPORTED' | 'NOT_VERIFIED' | 'NOT_FOUND' | 'INVALID_INPUT' | 'RATE_LIMITED' | 'TEMPORARY';
export class AppCatalogError extends Error {
  constructor(readonly failure: AppCatalogFailure, readonly retryAtMs?: number) { super('Catalogue unavailable.'); this.name = 'AppCatalogError'; }
}
// A list without its own access uses the instance's account access
// (AppAccounts.access). lookup: whether a link or channel can be looked up
// (Android's lookup capability), which offers Add link. children: Android's
// childCapabilities, each kind's child listing (its action and heading).
export interface AppCatalogCapabilities {
  browse: { id: string; title: string; access?: AppCatalogAccess };
  collections: { id: string; title: string; access?: AppCatalogAccess }[];
  initial: string;
  search: boolean;
  lookup?: boolean;
  children?: { kind: string; intent: AppResource['intent']; label: string; heading: string }[];
}

// One page of a saved collection's episodes (Android's CatalogPage for a
// parent): children newest first in the provider's order, the provider's
// episode groups (#622) in its order and the group listed. A known length is
// whole seconds, display only (#608).
export interface AppEpisodeEntry { resource: AppResource; title: string; durationSeconds?: number }
export interface AppEpisodePage { entries: AppEpisodeEntry[]; cursor?: string; groups: { id: string; title: string }[]; group?: string }
// A listed broadcast's real replay length in whole seconds (#672), display
// metadata only.
export interface AppReplayLength { resource: AppResource; seconds: number }
// Android's CatalogFailure, as the picker's Episodes page explains it.
export type AppEpisodesFailure = 'NOT_FOUND' | 'RATE_LIMITED' | 'UNSUPPORTED' | 'NOT_VERIFIED' | 'ACCESS_REQUIRED' | 'TEMPORARY' | 'INVALID_INPUT';
export class AppEpisodesError extends Error {
  // retryAtMs: when a rate-limited read may be tried again, as Android's catalog failure states it.
  constructor(readonly failure: AppEpisodesFailure, readonly retryAtMs?: number) { super('Episodes unavailable.'); this.name = 'AppEpisodesError'; }
}

export interface AppAccountView {
  status: string;
  // Below the actions: the sign-in's progress line and the last action's
  // message (Android's account section, #1244).
  progress?: string;
  message?: string;
  busy: boolean;
  connected: boolean;
  saved?: boolean;
  canForget: boolean;
  canCancel?: boolean;
  // The account section's enabled actions, from the shared core as Android
  // enables them (twitch_account_controls, #1491).
  controls?: { connect: boolean; validate: boolean; forget: boolean; cancel: boolean };
  // `qr`: how the activation link is drawn as a QR code (the core's).
  challenge?: { code: string; url: string; qr: { margin: number; errorCorrection: 'L' | 'M' | 'Q' | 'H' } };
}
export interface AppAccounts {
  sync(providers: readonly AppProvider[]): void;
  suspend?(): void;
  observe(provider: AppProvider): AppAccountView | undefined;
  connectionStatus?(provider: AppProvider): string;
  connect(provider: AppProvider): Promise<void>;
  validate(provider: AppProvider): Promise<void>;
  cancel(provider: AppProvider): void;
  forget(provider: AppProvider): Promise<void>;
  subscribe(changed: () => void): () => void;
  lookup?(provider: AppProvider, input: string, signal: AbortSignal): Promise<Omit<AppStream, 'id'>>;
  refresh?(provider: AppProvider, resource: AppResource, signal: AbortSignal): Promise<Omit<AppStream, 'id'>>;
  catalog?(provider: AppProvider): AppCatalogCapabilities | undefined;
  // A capability read, when Find streams loads an instance: a capability
  // whose access needs a proof proves it again (Android's load()).
  readCatalog?(provider: AppProvider): void;
  canDiscover?(provider: AppProvider): boolean;
  // Why discovery is unavailable, as Android's catalog access names it.
  access?(provider: AppProvider): AppCatalogAccess;
  browse?(provider: AppProvider, query: AppCatalogQuery, cursor: string | undefined, signal: AbortSignal): Promise<AppCatalogPage>;
  // A collection's episodes, newest first: its first page (of a group, or the
  // first group), or the page a cursor continues.
  episodes?(provider: AppProvider, parent: AppResource, group: string | undefined, cursor: string | undefined, signal: AbortSignal): Promise<AppEpisodePage>;
  // The real lengths of 1 to 20 listed broadcasts of a collection's episodes
  // (#672), as Android's ProviderCatalog.replayLengths: those read, which
  // may be none; it rejects with an AppEpisodesError when none were read.
  replayLengths?(provider: AppProvider, resources: AppResource[], signal: AbortSignal): Promise<AppReplayLength[]>;
  // The picker's live status (#1223): which of a Twitch instance's
  // broadcasters (at most 100) are live now, and a saved login alias's
  // broadcaster ID (undefined when Twitch has no such user).
  liveIds?(provider: AppProvider, ids: string[], signal: AbortSignal): Promise<string[]>;
  liveLogin?(provider: AppProvider, login: string, signal: AbortSignal): Promise<string | undefined>;
}
