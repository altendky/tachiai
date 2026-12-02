import type { AppProvider, AppResource, AppStream } from './app-config';
export type AppCatalogQuery = { collection: string } | { search: string } | { parent: AppResource };
export interface AppCatalogPage { entries: Omit<AppStream, 'id'>[]; cursor?: string }
// Android's CatalogAccess for a collection that needs separate access (ABEMA's
// My List on desktop). CHECKING: still being checked, like Android's loading
// capabilities; its tab waits. A collection without one is always browsable.
export type AppCatalogAccess = 'AVAILABLE' | 'AUTHORIZATION_REQUIRED' | 'RECONNECT_REQUIRED' | 'NOT_VERIFIED' | 'CHECKING';
// Android's CatalogFailure. A browse that rejects with one shows Android's
// explanation (catalogFailureExplanation); other failures keep the generic message.
export type AppCatalogFailure = 'ACCESS_REQUIRED' | 'NOT_VERIFIED' | 'INVALID_INPUT' | 'RATE_LIMITED' | 'TEMPORARY';
export class AppCatalogError extends Error {
  constructor(readonly failure: AppCatalogFailure, readonly retryAtMs?: number) { super('Catalogue unavailable.'); this.name = 'AppCatalogError'; }
}
export interface AppCatalogCapabilities {
  browse: { id: string; title: string };
  collections: { id: string; title: string; access?: AppCatalogAccess }[];
  initial: string;
  search: boolean;
  children?: { kind: string; label: string; heading: string };
}

export interface AppAccountView {
  status: string;
  busy: boolean;
  connected: boolean;
  saved?: boolean;
  canForget: boolean;
  canCancel?: boolean;
  challenge?: { code: string; url: string };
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
  canDiscover?(provider: AppProvider): boolean;
  browse?(provider: AppProvider, query: AppCatalogQuery, cursor: string | undefined, signal: AbortSignal): Promise<AppCatalogPage>;
  // Whether this query's entries are added as listed, without a metadata
  // refresh first, as Android adds every browsed entry.
  addsListed?(provider: AppProvider, query: AppCatalogQuery): boolean;
}
