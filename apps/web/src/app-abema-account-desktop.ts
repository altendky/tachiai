import type { AppResource, AppStream } from './app-config';
import { AppCatalogError, type AppCatalogAccess, type AppCatalogFailure, type AppCatalogPage } from './app-services';

// The desktop app's ABEMA account bridge (apps/desktop/src/preload.cts). The
// desktop main process runs ABEMA's email sign-in in its own window over the
// provider's route, verifies and keeps the account; this page only ever
// receives the finite UI state below. In a browser there is no bridge.
interface DesktopAbemaAccountBridge {
  status(instanceId: string): Promise<unknown>;
  load(instanceId: string): Promise<unknown>;
  connect(instanceId: string): Promise<unknown>;
  signInAgain(instanceId: string): Promise<unknown>;
  cancel(instanceId: string): Promise<unknown>;
  check(instanceId: string): Promise<unknown>;
  forget(instanceId: string): Promise<unknown>;
  remove(instanceId: string): Promise<unknown>;
  myList(instanceId: string, cursor: string | null): Promise<unknown>;
  subscribe(listener: () => void): () => void;
}

// Android's AbemaAccountStatus and AbemaAccountProgress, as far as desktop uses them.
export type AbemaAccountStatus = 'MISSING' | 'UNVERIFIED' | 'CONNECTED' | 'RECONNECT_REQUIRED' | 'NOT_VERIFIED' | 'TEMPORARY' | 'STORAGE_FAILED';
// RENEWING: main found the saved grant expired and renews it before the check (#969).
export type AbemaAccountProgress = 'IDLE' | 'READING' | 'PREPARING' | 'CHECKING' | 'RENEWING' | 'WAITING_APPROVAL' | 'FORGETTING';
// My List's access, as main reports it (Android's CatalogAccess for the collection).
export type AbemaMyListAccess = AppCatalogAccess;
export interface AbemaAccountView {
  status: AbemaAccountStatus;
  progress: AbemaAccountProgress;
  busy: boolean;
  connected: boolean;
  saved: boolean;
  expired: boolean;
  canForget: boolean;
  canCancel: boolean;
  myList: AbemaMyListAccess;
}

const STATUSES: readonly AbemaAccountStatus[] = ['MISSING', 'UNVERIFIED', 'CONNECTED', 'RECONNECT_REQUIRED', 'NOT_VERIFIED', 'TEMPORARY', 'STORAGE_FAILED'];
const PROGRESS: readonly AbemaAccountProgress[] = ['IDLE', 'READING', 'PREPARING', 'CHECKING', 'RENEWING', 'WAITING_APPROVAL', 'FORGETTING'];
const MY_LIST: readonly AbemaMyListAccess[] = ['AVAILABLE', 'AUTHORIZATION_REQUIRED', 'RECONNECT_REQUIRED', 'NOT_VERIFIED', 'CHECKING'];
const KEYS = ['busy', 'canCancel', 'canForget', 'connected', 'expired', 'myList', 'progress', 'saved', 'status'];
const uuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);

function view(value: unknown): AbemaAccountView | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== KEYS.join(',')) return undefined;
  const item = value as Record<string, unknown>;
  if (!STATUSES.includes(item.status as AbemaAccountStatus) || !PROGRESS.includes(item.progress as AbemaAccountProgress) || !MY_LIST.includes(item.myList as AbemaMyListAccess) ||
    ['busy', 'canCancel', 'canForget', 'connected', 'expired', 'saved'].some(key => typeof item[key] !== 'boolean')) return undefined;
  return { status: item.status as AbemaAccountStatus, progress: item.progress as AbemaAccountProgress, busy: item.busy as boolean,
    connected: item.connected as boolean, saved: item.saved as boolean, expired: item.expired as boolean,
    canForget: item.canForget as boolean, canCancel: item.canCancel as boolean, myList: item.myList as AbemaMyListAccess };
}

// My List's entries as main sends them: Android's projection, public identity
// and title only (apps/desktop/src/abema-my-list.ts).
const MY_LIST_KINDS: Record<string, AppResource['intent']> = { episode: 'VIDEO', series: 'COLLECTION', slot: 'BROADCAST', slot_group: 'COLLECTION', live_event: 'BROADCAST' };
const FAILURES: readonly AppCatalogFailure[] = ['ACCESS_REQUIRED', 'INVALID_INPUT', 'RATE_LIMITED', 'TEMPORARY'];
const exactKeys = (value: unknown, keys: string[]): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const myListTitle = (value: unknown): value is string => typeof value === 'string' && value.length >= 1 && value.length <= 160 &&
  value === value.trim() && value !== '' && !/[\p{Cc}\p{Cf}]/u.test(value) &&
  !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value);
function myListEntry(value: unknown): Omit<AppStream, 'id'> {
  if (!exactKeys(value, ['resource', 'title', 'availability']) || value.availability !== 'UNKNOWN' || !myListTitle(value.title) ||
    !exactKeys(value.resource, ['kind', 'identity', 'intent'])) throw Error('Refused');
  const { kind, identity, intent } = value.resource;
  const id = kind === 'slot' ? /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/ : /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
  if (typeof kind !== 'string' || !Object.hasOwn(MY_LIST_KINDS, kind) || MY_LIST_KINDS[kind] !== intent || typeof identity !== 'string' || !id.test(identity)) throw Error('Refused');
  return { resource: { kind, identity, intent: intent as AppResource['intent'] }, title: value.title, availability: 'UNKNOWN' };
}
function myListPage(value: unknown): AppCatalogPage {
  if (exactKeys(value, ['ok', 'failure', 'retryAtMs']) && value.ok === false && FAILURES.includes(value.failure as AppCatalogFailure) &&
    (value.retryAtMs === null || value.failure === 'RATE_LIMITED' && Number.isSafeInteger(value.retryAtMs) && (value.retryAtMs as number) >= 0))
    throw new AppCatalogError(value.failure as AppCatalogFailure, value.retryAtMs === null ? undefined : value.retryAtMs as number);
  if (!exactKeys(value, ['ok', 'entries', 'cursor']) || value.ok !== true || !Array.isArray(value.entries) || value.entries.length > 20 ||
    !(value.cursor === null || typeof value.cursor === 'string' && uuid(value.cursor))) throw new AppCatalogError('TEMPORARY');
  let entries: Omit<AppStream, 'id'>[];
  try { entries = value.entries.map(myListEntry); } catch { throw new AppCatalogError('TEMPORARY'); }
  return { entries, ...(value.cursor === null ? {} : { cursor: value.cursor as string }) };
}

export class DesktopAbemaAccounts {
  private readonly views = new Map<string, AbemaAccountView | 'failed'>();
  private readonly reading = new Set<string>();
  // Changed while being read: read again once that read ends.
  private readonly stale = new Set<string>();
  // An action asked of main, shown at once as busy with the progress main
  // publishes when it admits that action (Android publishes it synchronously),
  // until a state read begun after main answered arrives. Until then the page
  // offers no action main would refuse.
  private readonly acting = new Map<string, { progress: AbemaAccountProgress; answered?: number }>();
  private reads = 0;
  private readonly listeners = new Set<() => void>();
  constructor(private readonly bridge: DesktopAbemaAccountBridge) {
    bridge.subscribe(() => { for (const id of new Set([...this.views.keys(), ...this.reading])) this.read(id); });
  }
  private notify() { for (const listener of this.listeners) { try { listener(); } catch {} } }
  subscribe(changed: () => void): () => void { this.listeners.add(changed); return () => { this.listeners.delete(changed); }; }
  private read(instanceId: string) {
    if (this.reading.has(instanceId)) { this.stale.add(instanceId); return; }
    this.reading.add(instanceId);
    const read = ++this.reads;
    void Promise.resolve().then(() => this.bridge.status(instanceId)).then(value => view(value), () => undefined).then(value => {
      this.reading.delete(instanceId);
      const action = this.acting.get(instanceId);
      if (action?.answered !== undefined && read > action.answered) this.acting.delete(instanceId);
      this.views.set(instanceId, value ?? 'failed'); this.notify();
      if (this.stale.delete(instanceId)) this.read(instanceId);
    });
  }
  // The latest state main reported, or undefined until the first arrives.
  // 'failed' means the bridge could not answer.
  observe(instanceId: string): AbemaAccountView | 'failed' | undefined {
    if (!uuid(instanceId)) return 'failed';
    if (!this.views.has(instanceId)) this.read(instanceId);
    const value = this.views.get(instanceId), action = this.acting.get(instanceId);
    return action && value && value !== 'failed' ? { ...value, progress: action.progress, busy: true } : value;
  }
  private async act(run: () => Promise<unknown>, instanceId?: string, progress?: AbemaAccountProgress): Promise<boolean> {
    const action: { progress: AbemaAccountProgress; answered?: number } | undefined =
      instanceId !== undefined && progress !== undefined && uuid(instanceId) ? { progress } : undefined;
    if (action) { this.acting.set(instanceId!, action); this.notify(); }
    try { const result = await run(); return !!result && typeof result === 'object' && (result as { ok?: unknown }).ok === true; }
    catch { return false; }
    finally { if (action && this.acting.get(instanceId!) === action) { action.answered = this.reads; this.read(instanceId!); } }
  }
  // The check made when the account section opens (Android's load).
  load(instanceId: string) { return this.act(() => this.bridge.load(instanceId), instanceId, 'READING'); }
  connect(instanceId: string) { return this.act(() => this.bridge.connect(instanceId), instanceId, 'PREPARING'); }
  signInAgain(instanceId: string) { return this.act(() => this.bridge.signInAgain(instanceId), instanceId, 'PREPARING'); }
  cancel(instanceId: string) { return this.act(() => this.bridge.cancel(instanceId)); }
  check(instanceId: string) { return this.act(() => this.bridge.check(instanceId), instanceId, 'CHECKING'); }
  forget(instanceId: string) { return this.act(() => this.bridge.forget(instanceId), instanceId, 'FORGETTING'); }
  // One page of the account's My List; main makes the request over ABEMA's
  // route with the saved account, which never comes here.
  async myList(instanceId: string, cursor: string | undefined): Promise<AppCatalogPage> {
    if (!uuid(instanceId) || cursor !== undefined && !uuid(cursor)) throw new AppCatalogError('INVALID_INPUT');
    let result: unknown;
    try { result = await this.bridge.myList(instanceId, cursor ?? null); } catch { throw new AppCatalogError('TEMPORARY'); }
    return myListPage(result);
  }
  // The provider instance was deleted: main ends any sign-in, deletes its
  // saved account and clears its sign-in browser.
  remove(instanceId: string) { this.views.delete(instanceId); this.acting.delete(instanceId); return this.act(() => this.bridge.remove(instanceId)); }
}

let accounts: DesktopAbemaAccounts | undefined;
export function desktopAbemaAccounts(): DesktopAbemaAccounts | undefined {
  if (accounts) return accounts;
  const bridge = (globalThis as { tachiaiDesktop?: { abemaAccount?: DesktopAbemaAccountBridge } }).tachiaiDesktop?.abemaAccount;
  if (!bridge || (['status', 'load', 'connect', 'signInAgain', 'cancel', 'check', 'forget', 'remove', 'myList', 'subscribe'] as const)
    .some(name => typeof bridge[name] !== 'function')) return undefined;
  return accounts = new DesktopAbemaAccounts(bridge);
}

// Android's labels and messages (AbemaAccountConnectionScreen.kt), unchanged.
// Its renewal message is the one every Android screen shows while a check
// waits for a renewal (AbemaAccountReadinessMessages.kt).
export const ABEMA_ACCOUNT_RENEWING_MESSAGE = 'Renewing the remembered ABEMA account…';
export const ABEMA_ACCOUNT_HELP = 'Connect your existing account using ABEMA’s email sign-in. Enter your email address and emailed code only on ABEMA’s pages.\n\n' +
  'ABEMA uses this provider’s selected connection. If Account management already shows your email, return to Tachiai. Otherwise choose Switch account → Email address and sign in. Tachiai verifies the account when you return.\n\n' +
  'Open account uses the same provider-controlled browser and verifies the account when you return.\n\n' +
  'Sign in again clears only ABEMA’s sign-in browser session. Saved accounts, routes and streams are retained until a new connection completes.\n\n' +
  'Check connection validates the saved account. Forget disconnects this provider’s saved account access. Configured streams, routes, other provider instances and browser login are retained.\n\n';

export function abemaCompactStatus(state: AbemaAccountView, ready: boolean): string {
  if (!ready && state.progress !== 'READING') return 'Unavailable';
  switch (state.progress) {
    case 'READING': return 'Reading…';
    case 'PREPARING': return 'Opening sign-in…';
    case 'CHECKING': return 'Checking…';
    case 'RENEWING': return ABEMA_ACCOUNT_RENEWING_MESSAGE;
    case 'FORGETTING': return 'Forgetting…';
    case 'WAITING_APPROVAL': return 'Sign-in in progress';
    default: break;
  }
  if (state.busy) return 'Working…';
  return ({ MISSING: 'Not connected', UNVERIFIED: 'Check connection', CONNECTED: 'Connected', RECONNECT_REQUIRED: 'Reconnect needed',
    NOT_VERIFIED: 'Not verified', TEMPORARY: 'Connection unavailable', STORAGE_FAILED: 'Storage unavailable' } as const)[state.status];
}

export const abemaStatusMessage = (status: AbemaAccountStatus) => ({
  MISSING: 'No ABEMA account is connected.',
  UNVERIFIED: 'Saved ABEMA account needs fresh validation.',
  CONNECTED: 'ABEMA account validated for this instance.',
  RECONNECT_REQUIRED: 'ABEMA account needs reconnection.',
  NOT_VERIFIED: 'ABEMA authorization could not be verified. No new account was saved.',
  TEMPORARY: 'ABEMA could not be reached or the action was cancelled.',
  STORAGE_FAILED: 'ABEMA account storage could not be confirmed. Retry validation or Forget.',
} as const)[status];

export const abemaProgressMessage = (progress: AbemaAccountProgress) => ({
  IDLE: '',
  READING: 'Reading protected account setup…',
  PREPARING: 'Opening ABEMA email sign-in…',
  CHECKING: 'Checking ABEMA authorization…',
  RENEWING: ABEMA_ACCOUNT_RENEWING_MESSAGE,
  WAITING_APPROVAL: 'Complete email sign-in in ABEMA, then return here.',
  FORGETTING: 'Forgetting ABEMA account…',
} as const)[progress];
