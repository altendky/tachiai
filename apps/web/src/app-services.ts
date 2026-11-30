import type { AppProvider, AppResource, AppStream } from './app-config';
export type AppCatalogQuery = { collection: string } | { search: string } | { parent: AppResource };
export interface AppCatalogPage { entries: Omit<AppStream, 'id'>[]; cursor?: string }
export interface AppCatalogCapabilities {
  browse: { id: string; title: string };
  collections: { id: string; title: string }[];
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
}
