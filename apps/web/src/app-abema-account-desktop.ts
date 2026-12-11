import type { AppResource, AppStream } from './app-config';
import { renderText } from './core-text';
import { canonicalUuid } from './app-model';
import { loadedAppModel } from './app-model-loader';
import { appForeground, onAppForeground } from './app-lifecycle';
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
  // Finish connection (#1249).
  finish(instanceId: string): Promise<unknown>;
  check(instanceId: string): Promise<unknown>;
  forget(instanceId: string): Promise<unknown>;
  remove(instanceId: string): Promise<unknown>;
  myList(instanceId: string, cursor: string | null): Promise<unknown>;
  history(instanceId: string, cursor: string | null): Promise<unknown>;
  // Whether the app's page is shown (Android's foreground, #1245).
  foreground(visible: boolean): Promise<unknown>;
  subscribe(listener: () => void): () => void;
}

// Android's AbemaAccountStatus and AbemaAccountProgress, as far as desktop uses them.
// PAUSED: the page is hidden, as Android's account pauses in the background.
export type AbemaAccountStatus = 'MISSING' | 'UNVERIFIED' | 'PAUSED' | 'CONNECTED' | 'RECONNECT_REQUIRED' | 'NOT_VERIFIED' | 'TEMPORARY' | 'STORAGE_FAILED';
// RENEWING: main found the saved grant expired and renews it before the check (#969).
export type AbemaAccountProgress = 'IDLE' | 'READING' | 'PREPARING' | 'CHECKING' | 'RENEWING' | 'WAITING_APPROVAL' | 'FORGETTING';
// My List's or History's access, as main reports it (Android's CatalogAccess for the collection).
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
  history: AbemaMyListAccess;
  // Finish connection is offered (Android's canContinue, #1249).
  canContinue: boolean;
  // Main's count of returns to the foreground (#1249).
  returns: number;
}

const STATUSES: readonly AbemaAccountStatus[] = ['MISSING', 'UNVERIFIED', 'PAUSED', 'CONNECTED', 'RECONNECT_REQUIRED', 'NOT_VERIFIED', 'TEMPORARY', 'STORAGE_FAILED'];
const PROGRESS: readonly AbemaAccountProgress[] = ['IDLE', 'READING', 'PREPARING', 'CHECKING', 'RENEWING', 'WAITING_APPROVAL', 'FORGETTING'];
const MY_LIST: readonly AbemaMyListAccess[] = ['AVAILABLE', 'AUTHORIZATION_REQUIRED', 'RECONNECT_REQUIRED', 'NOT_VERIFIED', 'CHECKING'];
const KEYS = ['busy', 'canCancel', 'canContinue', 'canForget', 'connected', 'expired', 'history', 'myList', 'progress', 'returns', 'saved', 'status'];
// The model's canonical UUID; the app's entry loads the model first.
const uuid = (value: string) => canonicalUuid(loadedAppModel(), value);

function view(value: unknown): AbemaAccountView | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== KEYS.join(',')) return undefined;
  const item = value as Record<string, unknown>;
  if (!STATUSES.includes(item.status as AbemaAccountStatus) || !PROGRESS.includes(item.progress as AbemaAccountProgress) || !MY_LIST.includes(item.myList as AbemaMyListAccess) ||
    !MY_LIST.includes(item.history as AbemaMyListAccess) ||
    ['busy', 'canCancel', 'canContinue', 'canForget', 'connected', 'expired', 'saved'].some(key => typeof item[key] !== 'boolean') ||
    !Number.isSafeInteger(item.returns) || (item.returns as number) < 0) return undefined;
  return { status: item.status as AbemaAccountStatus, progress: item.progress as AbemaAccountProgress, busy: item.busy as boolean,
    connected: item.connected as boolean, saved: item.saved as boolean, expired: item.expired as boolean,
    canForget: item.canForget as boolean, canCancel: item.canCancel as boolean, myList: item.myList as AbemaMyListAccess,
    history: item.history as AbemaMyListAccess, canContinue: item.canContinue as boolean, returns: item.returns as number };
}

// My List's and History's entries as main sends them: Android's projection,
// public identity and title only (apps/desktop/src/abema-my-list.ts). Series
// and slot groups are only ever saved in My List, as on Android.
const MY_LIST_KINDS: Record<string, AppResource['intent']> = { episode: 'VIDEO', series: 'COLLECTION', slot: 'BROADCAST', slot_group: 'COLLECTION', live_event: 'BROADCAST' };
const HISTORY_KINDS: Record<string, AppResource['intent']> = { episode: 'VIDEO', slot: 'BROADCAST', live_event: 'BROADCAST' };
const FAILURES: readonly AppCatalogFailure[] = ['ACCESS_REQUIRED', 'INVALID_INPUT', 'RATE_LIMITED', 'TEMPORARY'];
const exactKeys = (value: unknown, keys: string[]): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const myListTitle = (value: unknown): value is string => typeof value === 'string' && value.length >= 1 && value.length <= 160 &&
  value === value.trim() && value !== '' && !/[\p{Cc}\p{Cf}]/u.test(value) &&
  !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value);
function myListEntry(value: unknown, kinds: Record<string, AppResource['intent']>): Omit<AppStream, 'id'> {
  if (!exactKeys(value, ['resource', 'title', 'availability']) || value.availability !== 'UNKNOWN' || !myListTitle(value.title) ||
    !exactKeys(value.resource, ['kind', 'identity', 'intent'])) throw Error('Refused');
  const { kind, identity, intent } = value.resource;
  const id = kind === 'slot' ? /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/ : /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
  if (typeof kind !== 'string' || !Object.hasOwn(kinds, kind) || kinds[kind] !== intent || typeof identity !== 'string' || !id.test(identity)) throw Error('Refused');
  return { resource: { kind, identity, intent: intent as AppResource['intent'] }, title: value.title, availability: 'UNKNOWN' };
}
function myListPage(value: unknown, kinds = MY_LIST_KINDS): AppCatalogPage {
  if (exactKeys(value, ['ok', 'failure', 'retryAtMs']) && value.ok === false && FAILURES.includes(value.failure as AppCatalogFailure) &&
    (value.retryAtMs === null || value.failure === 'RATE_LIMITED' && Number.isSafeInteger(value.retryAtMs) && (value.retryAtMs as number) >= 0))
    throw new AppCatalogError(value.failure as AppCatalogFailure, value.retryAtMs === null ? undefined : value.retryAtMs as number);
  if (!exactKeys(value, ['ok', 'entries', 'cursor']) || value.ok !== true || !Array.isArray(value.entries) || value.entries.length > 20 ||
    !(value.cursor === null || typeof value.cursor === 'string' && uuid(value.cursor))) throw new AppCatalogError('TEMPORARY');
  let entries: Omit<AppStream, 'id'>[];
  try { entries = value.entries.map(entry => myListEntry(entry, kinds)); } catch { throw new AppCatalogError('TEMPORARY'); }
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
    // Android's account section pauses while the app is in the background
    // and checks again when it returns (#1245, #1249): main hears of the
    // app's foreground (app-lifecycle.ts) and counts each return in the
    // account's state, which the shown section checks again on.
    const tell = (foreground: boolean) => { void Promise.resolve().then(() => bridge.foreground(foreground)).catch(() => {}); };
    onAppForeground(tell);
    if (!appForeground()) tell(false);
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
  finish(instanceId: string) { return this.act(() => this.bridge.finish(instanceId), instanceId, 'CHECKING'); }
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
  // One page of the account's History (#946), the same way.
  async history(instanceId: string, cursor: string | undefined): Promise<AppCatalogPage> {
    if (!uuid(instanceId) || cursor !== undefined && !uuid(cursor)) throw new AppCatalogError('INVALID_INPUT');
    let result: unknown;
    try { result = await this.bridge.history(instanceId, cursor ?? null); } catch { throw new AppCatalogError('TEMPORARY'); }
    return myListPage(result, HISTORY_KINDS);
  }
  // The provider instance was deleted: main ends any sign-in, deletes its
  // saved account and clears its sign-in browser.
  remove(instanceId: string) { this.views.delete(instanceId); this.acting.delete(instanceId); return this.act(() => this.bridge.remove(instanceId)); }
}

let accounts: DesktopAbemaAccounts | undefined;
export function desktopAbemaAccounts(): DesktopAbemaAccounts | undefined {
  if (accounts) return accounts;
  const bridge = (globalThis as { tachiaiDesktop?: { abemaAccount?: DesktopAbemaAccountBridge } }).tachiaiDesktop?.abemaAccount;
  if (!bridge || (['status', 'load', 'connect', 'signInAgain', 'cancel', 'finish', 'check', 'forget', 'remove', 'myList', 'history', 'foreground', 'subscribe'] as const)
    .some(name => typeof bridge[name] !== 'function')) return undefined;
  return accounts = new DesktopAbemaAccounts(bridge);
}

// Android's labels and messages (AbemaAccountConnectionScreen.kt) come from
// the shared core (#991), which writes their English once.
type Core = typeof import('../../../build/core/web/tachiai_core_web.js');
export type AbemaAccountTextCore = Pick<Core, 'abemaAccountCompact' | 'abemaAccountCompactText' | 'abemaAccountHelpText' | 'abemaAccountUnopenedStatus' |
  'abemaAccountForegroundAction' | 'abemaAccountReadinessText' | 'accountActionsPendingText' | 'abemaAccountDetailText' | 'abemaSignInFinishText'>;
// The page's names ('RECONNECT_REQUIRED') as the core's ('reconnectRequired').
const coreName = <T extends string>(name: string) => name.toLowerCase().replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()) as T;

// The account's one-line status beside its actions.
export const abemaCompactStatus = (core: AbemaAccountTextCore, state: AbemaAccountView, ready: boolean): string =>
  renderText(core.abemaAccountCompactText(core.abemaAccountCompact(coreName(state.status), coreName(state.progress), state.busy, ready)));

// The status when the section could not open the account (#1244): an
// invalid instance cannot be verified, else its storage could not be read.
export const abemaUnopenedStatus = (core: AbemaAccountTextCore, instanceId: string): AbemaAccountView['status'] =>
  core.abemaAccountUnopenedStatus(uuid(instanceId)).replace(/[A-Z]/g, letter => '_' + letter).toUpperCase() as AbemaAccountView['status'];

// The account's help: what each action does, then its status and progress.
export const abemaAccountHelp = (core: AbemaAccountTextCore, state: AbemaAccountView): string =>
  renderText(core.abemaAccountHelpText(coreName(state.status), coreName(state.progress)));

// Whether the account section, opened or back in the foreground, checks the
// saved account again (the core's rule, as Android's load and setForeground):
// not while a sign-in is in progress or Forget runs. Desktop verifies a
// returned sign-in's grant as its window closes, so none waits here.
export const abemaChecksOnForeground = (core: AbemaAccountTextCore, state: AbemaAccountView): boolean =>
  core.abemaAccountForegroundAction(false, state.canCancel, state.progress === 'FORGETTING') === 'check';

// While the check made on opening renews the saved grant, Android has not
// opened the account section yet: provider details show what Android's do
// before it opens, the pending account actions and the renewal (#1245).
export const abemaAccountOpening = (state: AbemaAccountView): boolean => state.progress === 'RENEWING';
export const abemaOpeningLines = (core: AbemaAccountTextCore): [string, string] =>
  [renderText(core.accountActionsPendingText(true)), renderText(core.abemaAccountReadinessText('handoff')!)];

// Android's Finish connection dialog (AbemaAccountConnectionFlow, #1249): its
// title, the account's detail line, its instructions and buttons, all the
// core's. Main decides when it is offered (canContinue).
export const abemaFinishDialog = (core: AbemaAccountTextCore, state: AbemaAccountView) => ({
  title: renderText(core.abemaSignInFinishText('title')),
  detail: renderText(core.abemaAccountDetailText(coreName(state.status), coreName(state.progress))),
  instructions: renderText(core.abemaSignInFinishText('instructions')),
  finish: renderText(core.abemaSignInFinishText('finish')),
  cancel: renderText(core.abemaSignInFinishText('cancel')),
});
