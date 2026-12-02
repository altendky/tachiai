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
  subscribe(listener: () => void): () => void;
}

// Android's AbemaAccountStatus and AbemaAccountProgress, as far as desktop uses them.
export type AbemaAccountStatus = 'MISSING' | 'UNVERIFIED' | 'CONNECTED' | 'RECONNECT_REQUIRED' | 'NOT_VERIFIED' | 'TEMPORARY' | 'STORAGE_FAILED';
export type AbemaAccountProgress = 'IDLE' | 'READING' | 'PREPARING' | 'CHECKING' | 'WAITING_APPROVAL' | 'FORGETTING';
export interface AbemaAccountView {
  status: AbemaAccountStatus;
  progress: AbemaAccountProgress;
  busy: boolean;
  connected: boolean;
  saved: boolean;
  expired: boolean;
  canForget: boolean;
  canCancel: boolean;
}

const STATUSES: readonly AbemaAccountStatus[] = ['MISSING', 'UNVERIFIED', 'CONNECTED', 'RECONNECT_REQUIRED', 'NOT_VERIFIED', 'TEMPORARY', 'STORAGE_FAILED'];
const PROGRESS: readonly AbemaAccountProgress[] = ['IDLE', 'READING', 'PREPARING', 'CHECKING', 'WAITING_APPROVAL', 'FORGETTING'];
const KEYS = ['busy', 'canCancel', 'canForget', 'connected', 'expired', 'progress', 'saved', 'status'];
const uuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);

function view(value: unknown): AbemaAccountView | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== KEYS.join(',')) return undefined;
  const item = value as Record<string, unknown>;
  if (!STATUSES.includes(item.status as AbemaAccountStatus) || !PROGRESS.includes(item.progress as AbemaAccountProgress) ||
    ['busy', 'canCancel', 'canForget', 'connected', 'expired', 'saved'].some(key => typeof item[key] !== 'boolean')) return undefined;
  return { status: item.status as AbemaAccountStatus, progress: item.progress as AbemaAccountProgress, busy: item.busy as boolean,
    connected: item.connected as boolean, saved: item.saved as boolean, expired: item.expired as boolean,
    canForget: item.canForget as boolean, canCancel: item.canCancel as boolean };
}

export class DesktopAbemaAccounts {
  private readonly views = new Map<string, AbemaAccountView | 'failed'>();
  private readonly reading = new Set<string>();
  // Changed while being read: read again once that read ends.
  private readonly stale = new Set<string>();
  private readonly listeners = new Set<() => void>();
  constructor(private readonly bridge: DesktopAbemaAccountBridge) {
    bridge.subscribe(() => { for (const id of new Set([...this.views.keys(), ...this.reading])) this.read(id); });
  }
  private notify() { for (const listener of this.listeners) { try { listener(); } catch {} } }
  subscribe(changed: () => void): () => void { this.listeners.add(changed); return () => { this.listeners.delete(changed); }; }
  private read(instanceId: string) {
    if (this.reading.has(instanceId)) { this.stale.add(instanceId); return; }
    this.reading.add(instanceId);
    void Promise.resolve().then(() => this.bridge.status(instanceId)).then(value => view(value), () => undefined).then(value => {
      this.reading.delete(instanceId);
      this.views.set(instanceId, value ?? 'failed'); this.notify();
      if (this.stale.delete(instanceId)) this.read(instanceId);
    });
  }
  // The latest state main reported, or undefined until the first arrives.
  // 'failed' means the bridge could not answer.
  observe(instanceId: string): AbemaAccountView | 'failed' | undefined {
    if (!uuid(instanceId)) return 'failed';
    if (!this.views.has(instanceId)) this.read(instanceId);
    return this.views.get(instanceId);
  }
  private async act(run: Promise<unknown>): Promise<boolean> {
    try { const result = await run; return !!result && typeof result === 'object' && (result as { ok?: unknown }).ok === true; }
    catch { return false; }
  }
  // The check made when the account section opens (Android's load).
  load(instanceId: string) { return this.act(this.bridge.load(instanceId)); }
  connect(instanceId: string) { return this.act(this.bridge.connect(instanceId)); }
  signInAgain(instanceId: string) { return this.act(this.bridge.signInAgain(instanceId)); }
  cancel(instanceId: string) { return this.act(this.bridge.cancel(instanceId)); }
  check(instanceId: string) { return this.act(this.bridge.check(instanceId)); }
  forget(instanceId: string) { return this.act(this.bridge.forget(instanceId)); }
  // The provider instance was deleted: main ends any sign-in, deletes its
  // saved account and clears its sign-in browser.
  remove(instanceId: string) { this.views.delete(instanceId); return this.act(this.bridge.remove(instanceId)); }
}

let accounts: DesktopAbemaAccounts | undefined;
export function desktopAbemaAccounts(): DesktopAbemaAccounts | undefined {
  if (accounts) return accounts;
  const bridge = (globalThis as { tachiaiDesktop?: { abemaAccount?: DesktopAbemaAccountBridge } }).tachiaiDesktop?.abemaAccount;
  if (!bridge || (['status', 'load', 'connect', 'signInAgain', 'cancel', 'check', 'forget', 'remove', 'subscribe'] as const)
    .some(name => typeof bridge[name] !== 'function')) return undefined;
  return accounts = new DesktopAbemaAccounts(bridge);
}

// Android's labels and messages (AbemaAccountConnectionScreen.kt), unchanged.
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
  WAITING_APPROVAL: 'Complete email sign-in in ABEMA, then return here.',
  FORGETTING: 'Forgetting ABEMA account…',
} as const)[progress];
