import './app-style.css';
import { AppConfigStore, assignChoice, assignEpisode, choiceEpisode, configuredSources, createProvider, defaultAppConfig, isDefaultProvider, providerName,
  providerNames, resolveChoice, resolvedChanged, resolvedIn, sameEpisode, serviceTitle, streamTitle, validName, type AppChoice, type AppConfig, type AppConfiguredSource,
  type AppEpisodeChoice, type AppProvider, type AppService, type AppSide, type AppStream } from './app-config';
import { localPublicLink, samePublicResource } from './app-public-links';
import { AppEpisodesError, type AppAccounts } from './app-services';
import { formatCatalogDuration, PickerCollectionEpisodes } from './app-collection-episodes';
import { toCanvas } from 'qrcode';
import { AppStreamDiscovery, CLOSE, entryDetails, icon, metadataRefreshExplanation, REFRESH } from './app-discovery';
import { AppRouteSettings } from './app-route-settings';
import { desktopAppRoutes } from './app-route-desktop';
import { desktopAppUpdates, type DesktopAppUpdates } from './app-updates-desktop';
import { desktopAppRestart } from './app-recovery-desktop';
import { ABEMA_ACCOUNT_HELP, abemaCompactStatus, abemaProgressMessage, abemaStatusMessage, desktopAbemaAccounts, type AbemaAccountView,
  type DesktopAbemaAccounts } from './app-abema-account-desktop';

// One route step of Watch's startup, for Android's route startup status
// (providerStartupStatus): the provider's first route is tried, of count
// configured. routes-differ: one provider's feeds use different routes.
export type AppWatchProgress = { phase: 'trying' | 'selected' | 'failed'; service: AppService; route: string; count: number } |
  { phase: 'routes-differ'; service: AppService };
// From Watch until the viewer covers the picker (Android's startingPlayback).
// Stop aborts the signal; exited reports the viewer closed while its cleanup
// still runs.
export interface AppWatchStartup {
  readonly signal: AbortSignal;
  progress(step: AppWatchProgress): void;
  entered(): void;
  exited(): void;
}
// Supplied by a trusted entry module once normal playback is implemented.
// Public setup is never interpreted as account, routing or playback authority.
export interface AppPlayback {
  // Whether this app plays the configured resource at all (Android's
  // UNSUPPORTED rule). Accounts and routes are checked after Watch.
  available(source: AppConfiguredSource): boolean;
  // A or B may be null: one feed plays alone, as on Android (#888).
  watch(selection: Record<AppSide, AppChoice | null>, sources: readonly AppConfiguredSource[], startup?: AppWatchStartup): Promise<void>;
  // Android's recovery category once playback cleanup was not confirmed.
  recovery?(): string | undefined;
  subscribe?(changed: () => void): () => void;
  configChanged?(sources: readonly AppConfiguredSource[] | undefined): void;
}
// Android's picker texts (PrototypeSourcePicker.kt, PrototypeActivity.kt).
const SETUP_UNREADABLE = 'Provider, stream setup or quality preferences could not be read. Nothing was replaced or routed through a fallback. Close and reopen to retry.';
const AB_UNSAVED = 'A/B choices could not be saved. Your current choices remain selected.';
const SELECTION = {
  missing: 'Choose at least one configured stream before opening the viewer.',
  stale: 'A selected item was removed. Choose another configured stream.',
  route: 'Choose the selected provider\'s route in Providers before playback.',
  unavailable: 'A selected item is not available now. It stays configured for later.',
  collection: 'A collection is selected. Choose a playable item in Providers.',
  episode: 'Choose an episode for the selected collection with Episodes ›.',
  unsupported: 'Playback for a selected item is not supported yet. It stays configured.',
};
// Android's provider detail help (ProvidersScreen.kt, TwitchCatalogConnectionScreen.kt).
const CONNECTION_HELP = 'Routes are tried in this order during startup. Only confirmed transport availability failures can try another route; authentication, entitlement, DRM, TLS and unknown failures stop. The successful route stays selected for this session. Changes apply to this provider instance’s streams and account requests. System network is used only when explicitly listed and includes any external VPN. Missing profiles require repair. Earlier routes awaiting review are not alternatives.';
const TWITCH_ACCOUNT_HELP = 'Connect this provider for Following, stream discovery and playback. The connection uses Twitch’s Smart TV identity and requests permission to read the channels you follow. Other provider instances keep their own accounts.\n\n' +
  'Tachiai’s authorization requests use the saved route. The external consent browser uses its own network and login. Return here after approving; polling pauses while you are away and the original code expiry still applies.\n\n' +
  'Forget disconnects discovery and playback for this provider. Browser login, configured streams, routes and other provider instances are retained.';
// Android's catalog notice for each provider (ManageStreamsActivity.kt).
const CATALOG_NOTICE: Record<AppService, string> = {
  abema: 'Browse channels and Schedule, search ABEMA, or paste a public link. Open a series or season to choose an episode. Add saves the item to Tachiai, including offline or future content. Playback depends on current provider access. My List and History require a connected ABEMA account.',
  twitch: 'Connect Twitch account in Providers for Following, channel search, published replays and playback. Live channels is a live listing; search and exact lookup also find offline channels. Without available account access, only bare public Twitch video links can be imported; their metadata and playback are not checked. Adding saves only to Tachiai. Playback availability is checked when opening the viewer.',
};
// Android's stream_link drawable.
const LINK = 'M3.9,12c0,-1.71 1.39,-3.1 3.1,-3.1h4V7H7a5,5 0,0 0,0 10h4v-1.9H7A3.1,3.1 0,0 1,3.9 12zM8,13h8v-2H8v2zM17,7h-4v1.9h4a3.1,3.1 0,0 1,0 6.2h-4V17h4a5,5 0,0 0,0 -10z';
// Android's PrototypeRecoveryKind messages, by category.
const RECOVERY: Record<string, string> = {
  PLAYBACK_CLEANUP_UNCONFIRMED: 'Playback could not be safely stopped. Restart Tachiai before opening the viewer again. Saved app data will be kept.',
};
// episodes/<instance>/<item>: a saved collection's Episodes page, within the picker (#550).
type Screen = 'sources' | 'providers' | 'routes' | `provider/${string}` | 'licenses' | `licenses/${string}` | `episodes/${string}`;
const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) => {
  const value = document.createElement(tag); if (text !== undefined) value.textContent = text;
  if (className) value.className = className; return value;
};
const button = (title: string, action: () => void, label = title, className?: string) => {
  const value = node('button', title, className); value.type = 'button'; value.setAttribute('aria-label', label); value.onclick = action; return value;
};
const uuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const decodeScreen = (): Screen => {
  const hash = location.hash.slice(1);
  const episodes = hash.startsWith('episodes/') ? hash.slice(9).split('/') : [];
  return hash === 'providers' || hash === 'routes' || hash === 'licenses' || hash.startsWith('provider/') && uuid(hash.slice(9)) ||
    hash.startsWith('licenses/') && licensePath(hash.slice(9)) !== undefined || episodes.length === 2 && episodes.every(uuid) ? hash as Screen : 'sources';
};
// A notice file, as its path under licenses/; the hash carries it encoded.
const licensePath = (encoded: string) => {
  let path: string; try { path = decodeURIComponent(encoded); } catch { return undefined; }
  return path.split('/').every(part => part !== '' && part !== '.' && part !== '..' && !/[\\\p{Cc}]/u.test(part)) ? path : undefined;
};
const LICENSES_TITLE = 'Open-source licenses';
const OWN_LICENSES = ['tachiai-core-licenses/tachiai/LICENSE-MIT', 'tachiai-core-licenses/tachiai/LICENSE-APACHE'];
// Shipped notice files (#879): the web build's generated index, plus the
// desktop package's own notices when the desktop app serves them.
interface LicenseGroup { name: string; files: Array<{ path: string; label: string }> }
async function loadLicenses(): Promise<{ groups: LicenseGroup[]; release?: number }> {
  const list = async (url: string) => {
    const response = await fetch(url, { cache: 'no-cache' }); if (!response.ok) throw Error('Unavailable');
    const value = await response.json() as { files?: unknown; release?: unknown };
    if (!Array.isArray(value.files) || value.files.some(file => typeof file !== 'string' || licensePath(encodeURIComponent(file)) === undefined)) throw Error('Invalid');
    return { files: value.files as string[], release: Number.isSafeInteger(value.release) && value.release as number > 0 ? value.release as number : undefined };
  };
  const { files: web } = await list('./licenses/index.json');
  const { files: desktop, release } = await list('./licenses/desktop/index.json').catch(() => ({ files: [] as string[], release: undefined }));
  const groups = new Map<string, LicenseGroup>();
  const add = (name: string, path: string, label: string) => {
    if (!groups.has(name)) groups.set(name, { name, files: [] }); groups.get(name)!.files.push({ path, label });
  };
  for (const file of web) { const [root, ...rest] = file.split('/'); add(root, file, rest.join('/') || root); }
  for (const file of desktop) { const [root, ...rest] = file.split('/'); add(root === 'native' ? 'native-licenses' : root, 'desktop/' + file, rest.join('/')); }
  for (const group of groups.values()) group.files.sort((a, b) => a.label < b.label ? -1 : a.label > b.label ? 1 : 0);
  return { groups: [...groups.values()].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0), release };
}
const licenseUrl = (path: string) => './licenses/' + path.split('/').map(encodeURIComponent).join('/');

let started = false;
export async function bootApp(playback?: AppPlayback, accounts?: AppAccounts): Promise<void> {
  if (started) throw Error('App already started.'); started = true;
  const store = new AppConfigStore(), owner = crypto.randomUUID();
  let config: AppConfig | undefined, screen = decodeScreen(), writes = 0, watching = false, error = '';
  // The last setup read, shown when a later read fails, as Android keeps its
  // lists; nothing is read yet when both are unset.
  let lastConfig: AppConfig | undefined, setupFailed = false;
  // A/B choices apply at once; one not yet saved stays chosen (Android's
  // rememberPickerAssignments), and the latest save's failure is reported.
  let draft: { assignments: AppConfig['assignments']; revision: number } | undefined, assignmentRevision = 0, assignmentsUnsaved = false;
  // Watch: starting until the viewer covers the picker, then viewing; once it
  // closes, stopping until its cleanup ends.
  let starting: AbortController | undefined, viewing = false, stopping = false, playMessage = '';
  let stopDialog: object | undefined, recoveryDialog: object | undefined, recoveryAcknowledged = false, restarting = false, restartMessage = '';
  let readVersion = 0, navigationVersion = 0, dragCancel: (() => void) | undefined;
  let updateDialog: object | undefined;
  // A provider's name or route change that could not be saved: Retry saving
  // runs it again (Android's ProviderPreferencesController error).
  let unsaved: ((current: AppConfig) => AppConfig) | undefined, saveFailureDialog: object | undefined;
  let licenses: Promise<{ groups: LicenseGroup[]; release?: number }> | undefined, licenseView: { screen: Screen; value: HTMLElement } | undefined;
  const dialog = element<HTMLDialogElement>('app-dialog'), content = element('app-dialog-content');
  const routes = new AppRouteSettings(() => render(), (title, text) => info(title, text));
  // Desktop only: ABEMA account connection by email sign-in (#882), with
  // Android's labels, states and help. A browser keeps the placeholder.
  const abemaAccounts = desktopAbemaAccounts();
  let abemaVisit: string | undefined;
  // Set by a Twitch Connect press until its activation is shown. Only that
  // press reveals the activation; later renders keep the user's scroll.
  let twitchReveal: { id: string; focus: boolean } | undefined;
  const abemaPendingSince = new Map<string, number>();
  // A saved collection's episodes for the picker (#550). Loads run in the
  // background and never delay Watch; pages stay for this session.
  const episodes = accounts?.episodes ? new PickerCollectionEpisodes((source, group, cursor, signal) => {
    const provider = config?.providers.find(item => item.id === source.instanceId);
    if (!provider) return Promise.reject(new AppEpisodesError('ACCESS_REQUIRED'));
    return accounts.episodes!(provider, source.resource, group, cursor, signal);
  }, () => render()) : undefined;
  // Whether a saved item is a collection whose episodes can be chosen here.
  const browsable = (provider: AppProvider | undefined, stream: AppStream) => !!episodes && !!provider &&
    stream.resource.intent === 'COLLECTION' && accounts?.collectionEpisodes?.(provider, stream.resource) === true;
  // Keyboard focus survives a rebuild of the picker; closing Episodes returns
  // it to that collection's Episodes button.
  let returnFocus: string | undefined;
  const picking = (value: Screen) => value === 'sources' || value.startsWith('episodes/');
  // Closes an Episodes page in place, without another history step.
  const leaveEpisodes = () => {
    const state = history.state, app = state?.tachiaiApp;
    history.replaceState(app?.owner === owner ? { ...state, tachiaiApp: { ...app, screen: 'sources' } } : state, '', '#sources'); screen = 'sources';
  };
  // While Watch only starts, the picker's Routes and Providers stay usable (leaving stops it).
  const busy = () => writes > 0 || watching && !starting || routes.pending;
  const setupReady = () => !!config && !setupFailed;
  // The setup the picker shows: the last one read, or Android's default
  // instances after a failed first read, with the current A/B choices.
  const pickerSetup = (): AppConfig | undefined => {
    const base = config ?? (setupFailed ? lastConfig ?? defaultAppConfig() : undefined);
    return base && resolvedIn(draft ? { ...base, assignments: structuredClone(draft.assignments) } : base);
  };
  const recovery = () => { try { return playback?.recovery?.(); } catch { return undefined; } };
  const chooseAssignments = (change: (current: AppConfig) => AppConfig) => {
    const shown = pickerSetup(); if (!shown) return;
    const next = structuredClone(change(structuredClone(shown)).assignments), revision = ++assignmentRevision;
    draft = { assignments: next, revision }; render();
    void store.change(value => { value.assignments = structuredClone(next); return value; }).then(saved => {
      if (revision !== assignmentRevision) return;
      draft = undefined; assignmentsUnsaved = false; if (config) config = { ...config, assignments: saved.assignments }; render();
    }, () => { if (revision === assignmentRevision) { assignmentsUnsaved = true; render(); } });
  };
  const available = (source: AppConfiguredSource) => { try { return playback?.available(source) === true; } catch { return false; } };
  const routeLabel = (route: string) => route === 'system' ? 'System network' : routes.label(route);
  const inlineName = (provider: AppProvider) => { const names = providerNames(provider); return [names.primary, names.type].filter(Boolean).join(' · '); };
  const closeMenus = () => {
    for (const menu of document.querySelectorAll<HTMLElement>('.app-menu')) menu.hidden = true;
    for (const control of document.querySelectorAll('[aria-expanded]')) control.setAttribute('aria-expanded', 'false');
  };
  const notice = () => { element('app-error').textContent = error; element('app-error').hidden = !error; };
  // How a failed save is reported: the global notice, Android's "Changes
  // could not be saved" dialog for a provider's name or routes, or by the
  // caller (configured streams use Find streams' notice, as on Android).
  const perform = async (update: (current: AppConfig) => AppConfig, report: 'notice' | 'preference' | 'caller' = 'notice'): Promise<boolean> => {
    writes++; if (report === 'notice') error = ''; render();
    try { config = await store.change(update); await desktopAppRoutes()?.assign(config.providers); accounts?.sync(config.providers); playback?.configChanged?.(configuredSources(config)); return true; }
    catch {
      if (report === 'notice') error = 'Changes could not be saved. Your previous setup is kept. Try the action again.';
      if (report === 'preference') { unsaved = update; queueMicrotask(() => showSaveFailure()); }
      return false;
    }
    finally { writes--; render(); }
  };
  const savePreference = (update: (current: AppConfig) => AppConfig) => { void perform(update, 'preference'); };
  // A configured stream change, reported in Find streams' notice when it fails.
  const saveStreams = (update: (current: AppConfig) => AppConfig) => perform(update, discovery ? 'caller' : 'notice')
    .then(ok => { if (!ok) discovery?.saveFailed(); return ok; });
  const discovery = accounts ? new AppStreamDiscovery(accounts, (provider, entry) => perform(value => {
    const current = value.providers.find(item => item.id === provider.id);
    if (!current || current.service !== provider.service || current.streams.length >= 32 || current.streams.some(stream => samePublicResource(stream.resource, entry.resource))) throw Error('Stream unavailable');
    current.streams.push({ ...structuredClone(entry), id: crypto.randomUUID() }); return value;
  }, 'caller'), () => render(), (provider, id, entry) => perform(value => {
    // Refresh keeps the item's identity, order and choices, and replaces its
    // title, availability, scheduled start and length (Android's refresh).
    const current = value.providers.find(item => item.id === provider.id)?.streams.find(item => item.id === id);
    if (!current || !samePublicResource(current.resource, entry.resource)) throw Error('Stream changed');
    current.title = entry.title; current.availability = entry.availability;
    if (entry.scheduledStartMs !== undefined) current.scheduledStartMs = entry.scheduledStartMs; else delete current.scheduledStartMs;
    if (entry.durationSeconds !== undefined) current.durationSeconds = entry.durationSeconds; else delete current.durationSeconds;
    return value;
  }, 'caller')) : undefined;
  const read = async () => {
    const version = ++readVersion;
    try { const value = await store.read(); if (version === readVersion) await desktopAppRoutes()?.assign(value.providers);
      if (version === readVersion) { config = lastConfig = value; setupFailed = false; accounts?.sync(value.providers); playback?.configChanged?.(configuredSources(value)); render();
        // A removed choice leaves its slot empty, saved, so Watch never stays blocked (resolvedIn).
        if (!draft && resolvedChanged(value)) chooseAssignments(current => current); } }
    catch { if (version === readVersion) { config = undefined; setupFailed = true; playback?.configChanged?.(undefined); accounts?.suspend?.(); render(); } }
  };
  const navigate = async (next: Screen, replace = false) => {
    // Leaving the picker while Watch starts stops it, as leaving Android's picker does.
    if (starting) stopStarting();
    const version = ++navigationVersion;
    await routes.whenIdle(); if (version !== navigationVersion) return;
    routes.leave();
    discovery?.leave(); unsaved = undefined;
    dragCancel?.(); closeMenus();
    if (dialog.open) dialog.close();
    // Drain accepted autosaves before another screen adopts public setup.
    if (config) {
      try { const value = await store.read(); if (version !== navigationVersion) return; config = value; }
      catch { if (version === navigationVersion) { error = 'Provider setup could not be read. Nothing was replaced.'; notice(); } return; }
    }
    if (version !== navigationVersion) return;
    const state = { ...(history.state && typeof history.state === 'object' ? history.state : {}),
      tachiaiApp: { owner, screen: next, parent: replace ? null : screen } };
    if (replace) history.replaceState(state, '', '#' + next); else history.pushState(state, '', '#' + next);
    screen = next; render(); window.scrollTo(0, 0);
  };
  const back = () => {
    if (routes.pending) return;
    navigationVersion++;
    discovery?.leave();
    if (dialog.open) { dialog.close(); return; }
    if (screen.startsWith('episodes/')) returnFocus = 'episodes:' + screen.slice(9);
    const current = history.state?.tachiaiApp;
    if (current?.owner === owner && current.screen === screen && current.parent) history.back();
    else void navigate(screen.startsWith('provider/') ? 'providers' : screen.startsWith('licenses/') ? 'licenses' : 'sources', true);
  };
  const openDialog = (title: string, description?: string) => {
    content.replaceChildren(node('h2', title)); content.firstElementChild!.id = 'app-dialog-title';
    if (description) for (const paragraph of description.split('\n\n')) content.append(node('p', paragraph));
    if (!dialog.open) dialog.showModal();
  };
  const info = (title: string, description: string) => {
    openDialog(title, description); const actions = node('div', undefined, 'dialog-actions');
    actions.append(button('Done', () => dialog.close())); content.append(actions);
  };
  const helpButton = (title: string, description: string) => button('ⓘ', () => info(title, description), title + ' info', 'icon-button');
  const section = (title: string, description: string) => {
    const value = node('section', undefined, 'settings-section'), heading = node('div', undefined, 'section-heading');
    heading.append(node('h2', title), helpButton(title, description)); value.append(heading); return { value, heading };
  };
  const menuButton = (title: string, items: Array<{ text: string; run: () => void; disabled?: boolean }>) => {
    const anchor = node('div', undefined, 'menu-anchor'), menu = node('div', undefined, 'app-menu'); menu.hidden = true; menu.setAttribute('role', 'menu');
    const trigger = button('⋮', () => {
      const show = menu.hidden; closeMenus(); menu.hidden = !show; trigger.setAttribute('aria-expanded', String(show));
    }, title, 'icon-button'); trigger.setAttribute('aria-expanded', 'false');
    for (const item of items) {
      const action = button(item.text, () => { closeMenus(); item.run(); }); action.setAttribute('role', 'menuitem'); action.disabled = item.disabled ?? false; menu.append(action);
    }
    anchor.append(trigger, menu); return anchor;
  };
  const reorderHandle = (title: string, ids: string[], id: string, list: HTMLElement, commit: (ids: string[]) => void) => {
    const index = ids.indexOf(id), anchor = menuButton('Reorder ' + title, [
      { text: 'Move earlier', run: () => { const next = [...ids]; next.splice(index - 1, 0, next.splice(index, 1)[0]); commit(next); }, disabled: index === 0 || busy() },
      { text: 'Move later', run: () => { const next = [...ids]; next.splice(index + 1, 0, next.splice(index, 1)[0]); commit(next); }, disabled: index === ids.length - 1 || busy() },
    ]);
    const handle = anchor.querySelector('button')!; handle.textContent = '≡'; handle.classList.add('reorder-handle'); handle.disabled = ids.length < 2 || busy();
    let gesture: { pointer: number; y: number; moved: boolean } | undefined, preview = [...ids], suppress = false;
    const originalClick = handle.onclick;
    handle.onclick = event => { if (suppress) { suppress = false; return; } originalClick?.call(handle, event); };
    const cancel = () => {
      const old = gesture; gesture = undefined; dragCancel = undefined;
      handle.closest('.settings-row')?.classList.remove('dragging');
      if (old && handle.hasPointerCapture(old.pointer)) handle.releasePointerCapture(old.pointer);
      if (old?.moved) { suppress = true; render(); }
    };
    handle.onpointerdown = event => {
      if (!event.isPrimary || event.button !== 0 || busy()) return;
      closeMenus(); gesture = { pointer: event.pointerId, y: event.clientY, moved: false }; preview = [...ids]; dragCancel = cancel;
      handle.setPointerCapture(event.pointerId);
    };
    handle.onpointermove = event => {
      if (!gesture || gesture.pointer !== event.pointerId) return;
      if (Math.abs(event.clientY - gesture.y) > 8) gesture.moved = true;
      if (!gesture.moved) return;
      handle.closest('.settings-row')?.classList.add('dragging');
      const rows = [...list.children].filter((row): row is HTMLElement => row instanceof HTMLElement && !!row.dataset.id);
      const target = rows.find(row => { const box = row.getBoundingClientRect(); return event.clientY >= box.top && event.clientY <= box.bottom; });
      if (!target || target.dataset.id === id) return;
      const from = preview.indexOf(id), to = preview.indexOf(target.dataset.id!);
      preview.splice(to, 0, preview.splice(from, 1)[0]);
      // Keep the captured handle attached while previewing. Moving its DOM
      // ancestor would release pointer capture before the user's drop.
      list.style.display = 'flex'; list.style.flexDirection = 'column';
      for (const [index, key] of preview.entries()) { const row = rows.find(row => row.dataset.id === key); if (row) row.style.order = String(index); }
    };
    handle.onpointerup = event => {
      if (!gesture || gesture.pointer !== event.pointerId) return;
      const moved = gesture.moved, next = [...preview]; cancel();
      if (moved && next.some((key, i) => key !== ids[i])) commit(next);
    };
    handle.onpointercancel = handle.onlostpointercapture = () => { if (gesture) cancel(); };
    return anchor;
  };
  const removeConfirmation = (title: string, description: string, update: (current: AppConfig) => AppConfig, removed?: () => void,
    confirm: { text: string; label?: string; save?: (update: (current: AppConfig) => AppConfig) => Promise<boolean> } = { text: 'Delete' }) => {
    openDialog(title, description); const actions = node('div', undefined, 'dialog-actions');
    actions.append(button('Cancel', () => dialog.close()), button(confirm.text, () => {
      if (busy()) return;
      // A configured stream's removal closes at once; a failure shows in Find streams' notice.
      if (confirm.save) { dialog.close(); void confirm.save(update); return; }
      void perform(update).then(ok => { if (ok) { dialog.close(); removed?.(); } else content.append(node('p', 'Deletion could not be saved. Try again.', 'error')); });
    }, confirm.label ?? confirm.text)); content.append(actions);
  };
  // Android's "Changes could not be saved" (ManageStreamsActivity): Retry
  // saving runs the failed change again; Discard unsaved changes leaves the
  // provider, as Android's does. Another open dialog, such as the name
  // editor, which reports the failure itself, closes first.
  const showSaveFailure = () => {
    if (!unsaved || saveFailureDialog || dialog.open) return;
    const flow = {}; saveFailureDialog = flow; const lifetime = new AbortController();
    const closed = () => { if (dialog.open) return; lifetime.abort(); if (saveFailureDialog === flow) saveFailureDialog = undefined; };
    dialog.addEventListener('close', closed, { signal: lifetime.signal });
    openDialog('Changes could not be saved', 'Changes could not be saved. Retry.');
    const actions = node('div', undefined, 'dialog-actions');
    const retry = button('Retry saving', () => {
      const update = unsaved; if (!update || writes > 0) return;
      retry.disabled = discard.disabled = true;
      void perform(update, 'caller').then(ok => {
        if (saveFailureDialog !== flow) return;
        retry.disabled = discard.disabled = false;
        if (ok) { unsaved = undefined; dialog.close(); }
      });
    });
    const discard = button('Discard unsaved changes', () => {
      if (writes > 0) return;
      unsaved = undefined; dialog.close(); if (screen.startsWith('provider/')) back();
    });
    // Like Android's, this dialog is not dismissed by Escape.
    dialog.addEventListener('cancel', event => event.preventDefault(), { signal: lifetime.signal });
    actions.append(discard, retry); content.append(actions);
  };
  const editName = (provider: AppProvider) => {
    openDialog('Edit provider name');
    const field = node('label', undefined, 'name-field'), input = node('input'), hint = node('p', 'Changes save automatically.', 'name-hint');
    field.append(node('span', 'Name'), input); input.type = 'text'; input.maxLength = 64; input.value = provider.customName ?? ''; input.placeholder = provider.defaultName;
    let revision = 0;
    input.oninput = () => {
      const current = ++revision, name = input.value.trim(), effective = name || provider.defaultName;
      const duplicate = config?.providers.some(other => other.id !== provider.id && other.service === provider.service && providerName(other).toLowerCase() === effective.toLowerCase());
      if (!validName(effective) || duplicate) { input.setAttribute('aria-invalid', 'true'); hint.textContent = 'Use a unique name, up to 64 printable characters.'; return; }
      input.removeAttribute('aria-invalid'); hint.textContent = 'Saving changes…';
      void perform(value => {
        const found = value.providers.find(item => item.id === provider.id); if (!found) throw Error('Provider unavailable');
        found.customName = name || null; return value;
      }, 'preference').then(ok => { if (revision === current) hint.textContent = ok ? 'Changes save automatically.' : 'Changes could not be saved. Retry. Close to retry.'; });
    };
    const actions = node('div', undefined, 'dialog-actions'); actions.append(button('Done', () => {
      void store.read().then(() => dialog.close(), () => { hint.textContent = 'Changes could not be read. Try again.'; });
    })); content.append(field, hint, actions); input.focus();
  };
  const addLink = (provider: AppProvider) => {
    openDialog('Add by URL or channel');
    const field = node('label', undefined, 'name-field'), input = node('input'), feedback = node('p');
    field.append(node('span', 'Provider URL or channel'), input); input.type = 'text'; input.maxLength = 2048; input.autocomplete = 'off';
    const preview = node('div'), actions = node('div', undefined, 'dialog-actions');
    let resolved: ReturnType<typeof localPublicLink>, saving = false, committing = false;
    const lifetime = new AbortController(); dialog.addEventListener('close', () => lifetime.abort(), { once: true });
    dialog.addEventListener('cancel', event => { if (committing) event.preventDefault(); }, { signal: lifetime.signal });
    const submit = button('Add', () => {
      if (saving) return;
      if (!resolved) {
        if (provider.service === 'abema' && !localPublicLink('abema', input.value) && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(input.value.trim())) {
          feedback.textContent = 'Enter a supported public ABEMA URL.'; return;
        }
        const metadata = (accounts?.canDiscover?.(provider) ?? accounts?.observe(provider)?.connected) && accounts?.lookup;
        saving = true; submit.disabled = true; input.disabled = true; feedback.textContent = 'Resolving stream…';
        void (async () => {
          try {
            // A lookup is a catalog call, as on Android: shown listings' continuations may be discarded.
            if (metadata) discovery?.catalogCall();
            resolved = metadata ? await metadata.call(accounts, provider, input.value, lifetime.signal) : localPublicLink(provider.service, input.value);
            if (lifetime.signal.aborted) return;
            if (!resolved) throw Error('Invalid link');
            preview.append(node('strong', resolved.title), node('p', entryDetails(resolved)));
            preview.append(button('Edit link', () => { resolved = undefined; input.disabled = false; preview.replaceChildren(); feedback.textContent = ''; submit.disabled = false; input.focus(); }));
            const current = config?.providers.find(item => item.id === provider.id);
            feedback.textContent = current?.streams.some(item => samePublicResource(item.resource, resolved!.resource)) ? 'This stream is already configured.' :
              (current?.streams.length ?? 32) >= 32 ? 'Remove a configured stream before adding another.' : '';
          } catch {
            if (lifetime.signal.aborted) return;
            resolved = undefined; input.disabled = false;
            feedback.textContent = metadata ? 'Stream could not be resolved. Check the provider connection and try again.' : provider.service === 'twitch' ?
              'Enter a public Twitch video URL. Channel lookup requires a connected account.' : 'Enter a supported public ABEMA URL.';
          } finally { saving = false; if (!lifetime.signal.aborted) submit.disabled = !!resolved && !!feedback.textContent; }
        })(); return;
      }
      const entry = resolved; saving = committing = true; submit.disabled = true; cancel.disabled = true; feedback.textContent = 'Saving stream…';
      void perform(value => {
        const current = value.providers.find(item => item.id === provider.id);
        if (!current || current.service !== provider.service || current.streams.length >= 32 || current.streams.some(item => samePublicResource(item.resource, entry.resource))) throw Error('Stream unavailable');
        current.streams.push({ ...structuredClone(entry), id: crypto.randomUUID() }); return value;
      }, 'caller').then(ok => {
        saving = committing = false; cancel.disabled = false;
        if (ok) dialog.close(); else { submit.disabled = false; feedback.textContent = 'Stream could not be saved. Nothing was replaced. Try again.'; }
      });
    });
    const cancel = button('Cancel', () => { if (!committing) dialog.close(); });
    input.onkeydown = event => { if (event.key === 'Enter') { event.preventDefault(); submit.click(); } };
    feedback.setAttribute('role', 'status'); actions.append(cancel, submit); content.append(field, preview, feedback, actions); input.focus();
  };
  const focusKey = (control: HTMLElement, key: string) => { control.dataset.focus = key; return control; };
  // A saved collection's Episodes page (Android's CollectionEpisodesPage):
  // newest first, with the same A/B controls as configured items. Choosing
  // assigns that exact episode under the collection item; nothing is added
  // to the configured list.
  const renderEpisodes = (list: HTMLElement, setup: AppConfig, provider: AppProvider, stream: AppStream) => {
    const source = configuredSources(setup).find(item => item.instanceId === provider.id && item.id === stream.id)!;
    const state = episodes!.state(source), page = node('section', undefined, 'episodes-page');
    page.setAttribute('aria-label', 'Episodes');
    if (!state.loaded && !state.loading) queueMicrotask(() => {
      const current = episodes!.state(source);
      if (screen === `episodes/${provider.id}/${stream.id}` && !current.loaded && !current.loading) episodes!.load(source, false);
    });
    const heading = node('div', undefined, 'episodes-heading'), copy = node('div', undefined, 'source-copy');
    const title = node('h2', streamTitle(stream, provider.service));
    copy.append(title, node('small', [inlineName(provider), 'Episodes, newest first'].join(' · ')));
    heading.append(focusKey(button('‹ Back', back), 'episodes-back'), copy); page.append(heading);
    if (state.groups.length) {
      const tabs = node('div', undefined, 'episode-groups'); tabs.setAttribute('role', 'tablist'); tabs.setAttribute('aria-label', 'Episode groups');
      for (const group of state.groups) {
        const tab = focusKey(button(group.title, () => episodes!.selectGroup(source, group.id)), 'episodes-group:' + group.id);
        tab.setAttribute('role', 'tab'); tab.setAttribute('aria-selected', String(group.id === state.group)); tabs.append(tab);
      }
      page.append(tabs);
    }
    const choice = { itemId: stream.id, instanceId: provider.id };
    state.entries.forEach((entry, index) => {
      const row = node('div', undefined, 'source-row'), text = node('div', undefined, 'source-copy');
      text.append(node('span', entry.title));
      if (entry.durationSeconds !== undefined) text.append(node('small', formatCatalogDuration(entry.durationSeconds)));
      row.append(text);
      const episode: AppEpisodeChoice = { collection: structuredClone(stream.resource), episode: structuredClone(entry.resource), title: entry.title };
      // A child Tachiai cannot play is listed without A/B controls.
      if (validName(entry.title, 160) && ['VIDEO', 'BROADCAST'].includes(entry.resource.intent)) for (const side of ['A', 'B'] as const) {
        const label = node('label'), checkbox = node('input'); checkbox.type = 'checkbox';
        checkbox.setAttribute('aria-label', `Assign ${entry.title} to feed ${side}`);
        const assigned = setup.assignments[side];
        // Identity only: a provider retitle keeps the row checked.
        checkbox.checked = assigned?.itemId === stream.id && assigned.instanceId === provider.id && sameEpisode(assigned.episode, episode);
        focusKey(checkbox, `episode:${side}:${index === state.entries.length - 1 ? 'last' : entry.resource.kind + '|' + entry.resource.identity}`);
        checkbox.onchange = () => { const checked = checkbox.checked; chooseAssignments(value => assignEpisode(value, side, choice, episode, checked)); };
        label.append(checkbox); row.append(label);
      }
      page.append(row);
    });
    if (state.failure && !state.loading) page.append(node('p', state.failure));
    if (state.loaded && !state.loading && !state.failure && !state.entries.length) page.append(node('p', 'This collection has no episodes.'));
    if (state.loading || state.failure || state.more) {
      // One button whose action follows the state; clicks while loading are ignored.
      const retry = !!state.failure || !state.entries.length;
      page.append(focusKey(button(state.loading && !state.entries.length ? 'Loading episodes…' : state.loading ? 'Loading more episodes…' : retry ? 'Retry' : 'More',
        () => { if (!episodes!.state(source).loading) episodes!.load(source, !retry); }), 'episodes-footer'));
    }
    list.append(page);
  };
  const renderSources = () => {
    const list = element('app-source-list'), active = document.activeElement;
    const focused = active instanceof HTMLElement && list.contains(active) ? active.dataset.focus : undefined;
    list.replaceChildren();
    // Nothing is listed until setup is first read (Android's setupLoaded).
    const setup = pickerSetup(); if (!setup) return;
    if (screen.startsWith('episodes/')) {
      const [instanceId, itemId] = screen.slice(9).split('/'), provider = setup.providers.find(item => item.id === instanceId);
      const stream = provider?.streams.find(item => item.id === itemId);
      if (provider && stream && browsable(provider, stream)) {
        renderEpisodes(list, setup, provider, stream);
        if (focused) {
          const target = list.querySelector<HTMLElement>(`[data-focus="${CSS.escape(focused)}"]`) ??
            (focused === 'episodes-footer' ? list.querySelector<HTMLElement>('[data-focus="episode:A:last"]') : null);
          target?.focus({ preventScroll: true });
        }
        return;
      }
      // The collection is gone or no longer offers episodes: the page closes.
      leaveEpisodes();
    }
    for (const provider of setup.providers) {
      const group = node('section', undefined, 'provider-source-group'), header = node('div', undefined, 'source-group-heading'), copy = node('div');
      copy.append(node('h3', inlineName(provider)));
      // The first route's title, as Android's ProviderSetup.title, once setup is read.
      header.append(copy, node('div', !setupReady() ? '' : provider.routes.length ? routeLabel(provider.routes[0]) : 'Route choice required', 'group-description'));
      for (const side of ['A', 'B'] as const) {
        const selected = setup.assignments[side]?.instanceId === provider.id && !!resolveChoice(setup, setup.assignments[side]);
        const indicator = node('div', undefined, 'slot-heading');
        indicator.setAttribute('aria-label', `${inlineName(provider)}: ${selected ? 'a stream is selected' : 'no stream selected'} for feed ${side}`);
        if (selected) indicator.append(node('span', '−', 'selected-slot'));
        header.append(indicator);
      }
      group.append(header);
      if (!provider.streams.length) group.append(node('p', 'No configured streams. Add items in Providers.', 'muted'));
      for (const stream of provider.streams) {
        const row = node('div', undefined, 'source-row'), title = node('div', undefined, 'source-copy'); title.append(node('span', streamTitle(stream, provider.service)));
        const choosable = browsable(provider, stream);
        if (choosable) {
          // Each feed's chosen episode, or the request to choose one.
          const chosen = (['A', 'B'] as const).flatMap(side => {
            const assigned = setup.assignments[side], episode = assigned?.itemId === stream.id && assigned.instanceId === provider.id ? choiceEpisode(setup, assigned) : undefined;
            return episode ? [`${side}: ${episode.title}`] : [];
          });
          for (const line of chosen.length ? chosen : ['Collection · choose an episode']) title.append(node('small', line, 'single-line'));
        } else if (stream.resource.intent === 'COLLECTION') title.append(node('small', 'Collection · choose a stream in Providers'));
        // Known availability, as Android names it.
        else if (stream.availability !== 'UNKNOWN') title.append(node('small', stream.availability.toLowerCase().replace('_', ' ')));
        row.append(title);
        if (choosable) {
          row.classList.add('with-episodes');
          row.append(focusKey(button('Episodes ›', () => { void navigate(`episodes/${provider.id}/${stream.id}`); }, 'Episodes ›', 'text-button'),
            `episodes:${provider.id}/${stream.id}`));
        }
        for (const side of ['A', 'B'] as const) {
          const label = node('label'), checkbox = node('input'); checkbox.type = 'checkbox';
          // Named by the title as shown (Android's shownTitle).
          checkbox.setAttribute('aria-label', `Assign ${streamTitle(stream, provider.service)}${isDefaultProvider(provider) ? '' : ' using ' + inlineName(provider)} to feed ${side}`);
          checkbox.checked = setup.assignments[side]?.itemId === stream.id && setup.assignments[side]?.instanceId === provider.id;
          checkbox.onchange = () => { const checked = checkbox.checked; chooseAssignments(value => assignChoice(value, side, { itemId: stream.id, instanceId: provider.id }, checked)); };
          label.append(checkbox); row.append(label);
        }
        group.append(row);
      }
      list.append(group);
    }
    const target = returnFocus ?? focused; returnFocus = undefined;
    if (target) list.querySelector<HTMLElement>(`[data-focus="${CSS.escape(target)}"]`)?.focus({ preventScroll: true });
  };
  const renderProviders = (container: HTMLElement) => {
    if (!config) { container.append(node('p', 'Provider setup is unavailable.')); return; }
    if (!config.providers.length) container.append(node('p', 'No providers configured.'));
    const list = node('div'), ids = config.providers.map(provider => provider.id);
    const reorder = (next: string[]) => { void perform(value => {
      if (next.length !== value.providers.length || next.some(id => !value.providers.some(provider => provider.id === id))) throw Error('Provider list changed');
      value.providers = next.map(id => value.providers.find(provider => provider.id === id)!); return value;
    }); };
    for (const provider of config.providers) {
      const row = node('div', undefined, 'settings-row'); row.dataset.id = provider.id;
      const open = button('', () => { void navigate(`provider/${provider.id}`); }, 'Configure ' + inlineName(provider), 'row-open');
      // The first route's title, as Android's ProviderSetup.title.
      open.append(node('strong', inlineName(provider)), node('small', provider.routes.length ? routeLabel(provider.routes[0]) : 'Route choice required'));
      row.append(reorderHandle(inlineName(provider), ids, provider.id, list, reorder), open, menuButton('Options for ' + inlineName(provider), [
        { text: 'Delete…', disabled: busy(), run: () => removeConfirmation('Delete ' + providerName(provider) + '?',
          'Remove this provider and its configured streams from this setup? Shared routes and other providers are kept.', value => {
            if (!value.providers.some(item => item.id === provider.id)) throw Error('Provider unavailable');
            value.providers = value.providers.filter(item => item.id !== provider.id); return value;
          }, () => { if (provider.service === 'abema') void abemaAccounts?.remove(provider.id); }) },
      ])); list.append(row);
    }
    container.append(list); const actions = node('div', undefined, 'button-stack');
    for (const service of ['abema', 'twitch'] as const) {
      const add = button('Add ' + serviceTitle(service) + ' instance', () => { void perform(value => createProvider(value, service)); }); add.disabled = busy() || config.providers.length >= 16; actions.append(add);
    }
    actions.append(button('Routes · import / setup', () => { void navigate('routes'); })); container.append(actions);
  };
  // Fills the provider's account section (Android's AbemaAccountConnectionScreen).
  const renderAbemaAccount = (container: HTMLElement, provider: AppProvider, bridge: DesktopAbemaAccounts) => {
    const observed = bridge.observe(provider.id);
    const state: AbemaAccountView = observed && observed !== 'failed' ? observed : { status: observed ? 'STORAGE_FAILED' : 'MISSING',
      progress: observed ? 'IDLE' : 'READING', busy: false, connected: false, saved: false, expired: false, canForget: false, canCancel: false,
      myList: observed ? 'NOT_VERIFIED' : 'CHECKING' };
    // The account uses this instance's route, so it needs one.
    const ready = observed !== undefined && observed !== 'failed' && provider.routes.length > 0, enabled = !busy();
    // Android validates the saved account each time this section opens.
    const visit = `${navigationVersion}/${provider.id}`;
    if (ready && abemaVisit !== visit && state.progress === 'IDLE' && !state.busy && !state.canCancel) { abemaVisit = visit; void bridge.load(provider.id); }
    // A sign-in in progress shows Cancel after half a second, as on Android.
    if (!state.canCancel) abemaPendingSince.delete(provider.id);
    else if (!abemaPendingSince.has(provider.id)) { abemaPendingSince.set(provider.id, Date.now()); setTimeout(render, 500); }
    const showPending = state.canCancel && Date.now() - (abemaPendingSince.get(provider.id) ?? Date.now()) >= 500;
    const reading = state.progress === 'READING';
    const idleActions = enabled && ready && !reading && !state.busy && !state.canCancel;
    const canForget = enabled && ready && state.progress !== 'FORGETTING';
    const help = ABEMA_ACCOUNT_HELP + abemaStatusMessage(state.status) + '\n' + abemaProgressMessage(state.progress);
    const heading = node('div', undefined, 'section-heading');
    const helpAction = button('ⓘ', () => {
      openDialog('ABEMA account');
      for (const paragraph of help.split('\n').filter(Boolean)) content.append(node('p', paragraph));
      const actions = node('div', undefined, 'dialog-actions'); actions.append(button('Done', () => dialog.close())); content.append(actions);
    }, 'ABEMA account info', 'icon-button');
    const menu = menuButton('ABEMA account actions', [
      { text: 'Sign in again', disabled: !idleActions, run: () => { void bridge.signInAgain(provider.id); } },
      { text: 'Check connection', disabled: !idleActions, run: () => { void bridge.check(provider.id); } },
      { text: 'Forget account…', disabled: !canForget, run: () => {
        openDialog('Forget ABEMA account?', 'Disconnect this provider’s saved account access? Configured streams, routes and the browser login are kept.');
        const actions = node('div', undefined, 'dialog-actions');
        const confirm = button('Forget account', () => { dialog.close(); void bridge.forget(provider.id); }); confirm.disabled = !canForget;
        actions.append(button('Cancel', () => dialog.close()), confirm); content.append(actions);
      } },
    ]);
    menu.querySelector('button')!.disabled = !(enabled && ready);
    heading.append(node('h2', 'ABEMA account'), helpAction, menu);
    const row = node('div', undefined, 'settings-row'), status = node('span', abemaCompactStatus(state, ready), 'row-copy');
    status.setAttribute('role', 'status'); row.append(status);
    if (showPending) { const progress = node('span', undefined, 'account-progress'); progress.setAttribute('aria-hidden', 'true'); row.append(progress); }
    const main = button(showPending ? 'Cancel' : state.status === 'CONNECTED' ? 'Open account' : 'Connect by email', () => {
      if (showPending) void bridge.cancel(provider.id); else void bridge.connect(provider.id);
    });
    main.disabled = showPending ? !(enabled && ready && state.progress !== 'FORGETTING') : !idleActions;
    row.append(main); container.replaceChildren(heading, row);
  };
  // Android's provider details (ManageStreamsActivity with its header):
  // Connection, the account, then Configured streams and Find streams.
  const renderProvider = (container: HTMLElement, provider: AppProvider) => {
    const connection = section('Connection', CONNECTION_HELP);
    // The route startup status, on the heading's single line.
    const status = node('span', accounts?.connectionStatus?.(provider) ?? (provider.routes.length ? 'Waiting for route' : 'Choose a route'), 'section-status');
    status.setAttribute('role', 'status'); connection.heading.insertBefore(status, connection.heading.lastElementChild);
    const list = node('div'), ids = [...provider.routes];
    const reorder = (next: string[]) => savePreference(value => {
      const current = value.providers.find(item => item.id === provider.id); if (!current || next.length !== current.routes.length || next.some(id => !current.routes.includes(id))) throw Error('Routes changed');
      current.routes = next; return value;
    });
    if (!ids.length) list.append(node('p', 'Choose a route.'));
    ids.forEach((route, index) => {
      const row = node('div', undefined, 'settings-row'); row.dataset.id = route;
      const remove = button('', () => { if (!busy()) savePreference(value => { const current = value.providers.find(item => item.id === provider.id); if (!current) throw Error('Provider unavailable'); current.routes = current.routes.filter(item => item !== route); return value; }); }, 'Remove route: ' + routeLabel(route), 'icon-button');
      remove.append(icon(CLOSE)); remove.disabled = busy();
      // A saved route that no longer exists asks to be removed or restored.
      const copy = node('div', undefined, 'row-copy'); copy.append(node('span', `${index + 1}. ${routeLabel(route)}`));
      if (route !== 'system' && !routes.summaries().some(item => item.id === route)) copy.append(node('small', 'Profile unavailable · remove or restore it', 'route-missing'));
      row.append(reorderHandle('route: ' + routeLabel(route), ids, route, list, reorder), copy, remove);
      list.append(row);
    }); connection.value.append(list);
    // Android's Add route menu: System network, then saved routes, without
    // those already added.
    const addRoute = menuButton('Add ' + serviceTitle(provider.service) + ' route', [
      ...[{ id: 'system', name: 'System network' }, ...routes.summaries()].filter(route => !provider.routes.includes(route.id)).map(route => ({ text: route.name,
        disabled: busy() || provider.routes.length >= 8, run: () => savePreference(value => {
          const current = value.providers.find(item => item.id === provider.id); if (!current) throw Error('Provider unavailable'); current.routes.push(route.id); return value;
        }) })),
      { text: 'Setup / import routes', run: () => { void navigate('routes'); } },
    ]);
    const addTrigger = addRoute.querySelector('button')!; addTrigger.textContent = 'Add route'; addTrigger.classList.remove('icon-button'); addTrigger.classList.add('add-route');
    addRoute.querySelector('.app-menu')!.lastElementChild!.classList.add('menu-divided'); connection.value.append(addRoute);
    container.append(connection.value);
    // Without a route there is no account owner, stream list or discovery
    // (Android's "Choose a route to use this provider.").
    if (!provider.routes.length) {
      discovery?.leave();
      container.append(node('p', 'Account actions will be available when the connection is saved.'), node('p', 'Choose a route to use this provider.'),
        button('Retry', () => { void read(); }));
      return;
    }
    const account = section(serviceTitle(provider.service) + ' account', provider.service === 'twitch' ? TWITCH_ACCOUNT_HELP : 'Connect this provider for stream discovery and playback. Each provider instance keeps its own account. Approval happens on the provider’s own page; Tachiai never collects your password. Forget disconnects this provider while keeping configured streams, routes and other instances.');
    const accountState = accounts?.observe(provider);
    if (provider.service === 'abema' && abemaAccounts) {
      renderAbemaAccount(account.value, provider, abemaAccounts);
    } else if (accountState && accounts) {
      const status = node('p', accountState.status); status.setAttribute('role', 'status'); account.value.append(status);
      const actions = node('div', undefined, 'account-actions');
      const run = (action: () => Promise<void>) => { void action().catch(() => { error = 'Provider account action could not finish. Review its status and retry.'; notice(); }); };
      // Keyboard focus moves to Cancel with the activation, as remote focus does on Android.
      const connect = button(accountState.saved ? 'Reconnect Twitch' : 'Connect Twitch', () => {
        twitchReveal = { id: provider.id, focus: connect.matches(':focus-visible') }; run(() => accounts.connect(provider));
      }); connect.disabled = busy() || accountState.busy;
      const validate = button('Validate account', () => run(() => accounts.validate(provider))); validate.disabled = busy() || accountState.busy || !accountState.canForget;
      const forget = button('Forget account', () => run(() => accounts.forget(provider))); forget.disabled = busy() || !accountState.canForget;
      const cancel = button('Cancel', () => accounts.cancel(provider)); cancel.disabled = !accountState.canCancel;
      actions.append(connect, validate, forget, cancel); account.value.append(actions);
      if (accountState.challenge) {
        const challenge = accountState.challenge, canvas = node('canvas'); canvas.setAttribute('role', 'img'); canvas.setAttribute('aria-label', 'Twitch activation QR code'); canvas.className = 'activation-qr';
        const link = node('a', 'Open Twitch activation'); link.href = challenge.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
        const code = node('p', 'Your activation code: ' + challenge.code);
        // The reveal waits for a QR still shown: a later render replaces this one.
        const reveal = twitchReveal?.id === provider.id ? twitchReveal : undefined;
        void toCanvas(canvas, challenge.url, { width: 256, margin: 4, errorCorrectionLevel: 'M' }).catch(() => { canvas.hidden = true; }).finally(() => {
          // Once the QR has its size: show the whole activation when it fits,
          // otherwise the code and then the QR itself.
          if (!reveal || !canvas.isConnected || twitchReveal !== reveal) return;
          twitchReveal = undefined;
          if (reveal.focus) cancel.focus({ preventScroll: true });
          for (const target of [link, code, canvas]) target.scrollIntoView({ block: 'nearest' });
        });
        account.value.append(canvas, code, link);
      }
    } else {
      const accountRow = node('div', undefined, 'settings-row'), connect = button(provider.service === 'abema' ? 'Connect by email' : 'Connect Twitch', () => {}); connect.disabled = true;
      accountRow.append(node('span', 'Not connected', 'row-copy'), connect); account.value.append(accountRow, node('p', 'Account connection is not available yet.', 'muted'));
    }
    // Configured streams wait while Find streams reads or saves, as on Android.
    const streamsBusy = () => busy() || !!discovery?.pending;
    const capabilities = discovery?.capabilities(provider) ?? accounts?.catalog?.(provider), refreshAccess = discovery?.access(provider) ?? 'NOT_VERIFIED';
    const refreshHelp = metadataRefreshExplanation(refreshAccess);
    const streams = section('Configured streams', 'Add items to your selection page. Changes stay in Tachiai and do not change provider favorites.' +
      ' Drag a handle to reorder, or tap it for move actions. Refresh reloads the same stream’s title, availability and scheduled start; identity, order and quality are retained. It does not start playback or renew your account. Removing asks for confirmation.' +
      (refreshHelp ? '\n\n' + refreshHelp : '') + '\n\nUp to 32 streams can be configured. Remove an item to add another when the limit is reached.\n\n' + CATALOG_NOTICE[provider.service]);
    // Add link, with Android's link icon, where the provider looks up links.
    if (capabilities?.lookup !== false) {
      const add = button('', () => addLink(provider), 'Add link', 'text-button compact-action'); add.append(icon(LINK, 18), node('span', 'Add link'));
      add.disabled = streamsBusy() || provider.streams.length >= 32; streams.heading.insertBefore(add, streams.heading.lastElementChild);
    }
    const streamList = node('div'), streamIds = provider.streams.map(stream => stream.id);
    const reorderStreams = (next: string[]) => { void saveStreams(value => {
      const current = value.providers.find(item => item.id === provider.id); if (!current || next.length !== current.streams.length || next.some(id => !current.streams.some(stream => stream.id === id))) throw Error('Streams changed');
      current.streams = next.map(id => current.streams.find(stream => stream.id === id)!); return value;
    }); };
    if (!provider.streams.length) streamList.append(node('p', 'No configured streams. Add an item below to show it on your selection page.'));
    for (const stream of provider.streams) {
      const row = node('div', undefined, 'settings-row configured-row'); row.dataset.id = stream.id;
      const shown = streamTitle(stream, provider.service), children = discovery?.childrenOf(provider, stream.resource);
      // A browsable item's title and details are one target, its subtitle naming the action.
      const copy = children ? node('button', undefined, 'row-copy') : node('div', undefined, 'row-copy');
      copy.append(node('span', shown), node('small', entryDetails(stream, children?.label)));
      if (children && copy instanceof HTMLButtonElement) {
        copy.type = 'button'; copy.setAttribute('aria-label', `${children.label} for ${shown}`); copy.disabled = streamsBusy();
        copy.onclick = () => discovery?.children(stream.resource, stream.title);
      }
      const refresh = button('', () => { if (!streamsBusy()) discovery?.refresh(provider, stream); }, 'Refresh metadata for ' + stream.title, 'icon-button');
      refresh.append(icon(REFRESH));
      refresh.disabled = streamsBusy() || !accounts?.refresh || refreshAccess !== 'AVAILABLE';
      const remove = button('', () => removeConfirmation('Remove stream?', `Remove “${shown}” from your configured streams?`, value => {
        const current = value.providers.find(item => item.id === provider.id); if (!current || !current.streams.some(item => item.id === stream.id)) throw Error('Stream unavailable');
        current.streams = current.streams.filter(item => item.id !== stream.id); return value;
      }, undefined, { text: 'Remove', label: 'Confirm remove ' + shown, save: saveStreams }), 'Remove ' + stream.title, 'icon-button');
      remove.append(icon(CLOSE)); remove.disabled = streamsBusy();
      const handle = reorderHandle('stream: ' + stream.title, streamIds, stream.id, streamList, reorderStreams);
      if (streamsBusy()) handle.querySelector('button')!.disabled = true;
      row.append(handle, copy, refresh, remove); streamList.append(row);
    }
    streams.value.append(streamList);
    // As on Android, the help names each list this instance cannot access and why.
    const find = section('Find streams', 'Browse, search or look up items to add to your configured streams.' + (discovery?.accessHelp(provider) ?? ''));
    if (discovery) discovery.render(find.value, provider);
    else find.value.append(node('p', 'Stream discovery is not available yet.', 'muted'));
    container.append(account.value, streams.value, find.value);
  };
  // Open-source licenses (#879): Tachiai's own license, where the source is,
  // and every notice file this build ships. Entries open their full text.
  const licenseLabel = (path: string) => OWN_LICENSES.includes(path) ? path.split('/').at(-1)! :
    path.startsWith('desktop/') ? path.split('/').slice(2).join('/') : path.split('/').slice(1).join('/') || path;
  const licenseEntry = (path: string) => button(licenseLabel(path), () => { void navigate(`licenses/${encodeURIComponent(path)}`); }, undefined, 'license-entry');
  const awaitLicenses = (container: HTMLElement, show: (value: { groups: LicenseGroup[]; release?: number }) => void) => {
    const version = navigationVersion; licenses ??= loadLicenses(); const pending = licenses;
    container.append(node('p', 'Loading…', 'muted'));
    void pending.then(value => { if (version === navigationVersion) { container.replaceChildren(); show(value); } }, () => {
      if (pending === licenses) licenses = undefined;
      if (version === navigationVersion) container.replaceChildren(node('p', 'The third-party notices could not be read.', 'muted'));
    });
  };
  const renderLicenses = (container: HTMLElement) => {
    const own = node('section', undefined, 'settings-section'); own.append(node('h2', 'Tachiai'), node('p', 'Tachiai is licensed under MIT OR Apache-2.0, at your option.'));
    for (const path of OWN_LICENSES) own.append(licenseEntry(path));
    const source = node('section', undefined, 'settings-section'), sourceBody = node('div');
    source.append(node('h2', 'Source code'), sourceBody);
    const notices = node('section', undefined, 'settings-section'), noticeBody = node('div');
    notices.append(node('h2', 'Third-party notices'), noticeBody);
    container.append(own, source, notices);
    awaitLicenses(noticeBody, ({ groups, release }) => {
      sourceBody.append(node('p', 'Source code: https://github.com/altendky/tachiai'));
      if (release !== undefined) sourceBody.append(node('p', `Corresponding source for this build, including its native components: https://github.com/altendky/tachiai/releases/tag/prerelease-${release}`));
      for (const group of groups) {
        noticeBody.append(node('h3', group.name));
        for (const file of group.files) noticeBody.append(licenseEntry(file.path));
      }
    });
  };
  const renderLicense = (container: HTMLElement, path: string) => {
    const body = node('div'); container.append(body);
    awaitLicenses(body, ({ groups }) => {
      if (!OWN_LICENSES.includes(path) && !groups.some(group => group.files.some(file => file.path === path))) { body.append(node('p', 'This notice is not part of this build.', 'muted')); return; }
      const version = navigationVersion, text = node('pre', undefined, 'license-text'); text.textContent = 'Loading…'; body.append(text);
      void fetch(licenseUrl(path), { cache: 'no-cache' }).then(response => { if (!response.ok) throw Error('Unavailable'); return response.arrayBuffer(); })
        .then(bytes => { if (version === navigationVersion) text.textContent = new TextDecoder().decode(bytes); },
          () => { if (version === navigationVersion) text.textContent = 'This notice could not be read.'; });
    });
  };
  // The source a slot plays: its configured item, or for a collection the
  // chosen episode under it (Android's ConfiguredPlaybackFeed), labeled with
  // the episode title. Undefined when the slot cannot play as chosen.
  const feedSource = (setup: AppConfig, side: AppSide): AppConfiguredSource | undefined => {
    const source = resolveChoice(setup, setup.assignments[side]);
    if (source?.resource.intent !== 'COLLECTION') return source;
    const episode = choiceEpisode(setup, setup.assignments[side]);
    return episode && browsable(setup.providers.find(item => item.id === source.instanceId), source) ?
      { ...source, resource: structuredClone(episode.episode), title: episode.title } : undefined;
  };
  // Android's resolveConfiguredPrototypeSelection: each chosen slot in turn,
  // A then B, by its rules' order. Undefined when Watch can start.
  const selectionFailure = (setup: AppConfig): string | undefined => {
    if (!setup.assignments.A && !setup.assignments.B) return SELECTION.missing;
    for (const side of ['A', 'B'] as const) {
      const choice = setup.assignments[side]; if (!choice) continue;
      const source = resolveChoice(setup, choice); if (!source) return SELECTION.stale;
      const { intent, kind } = source.resource;
      if (intent === 'COLLECTION' && !browsable(setup.providers.find(item => item.id === source.instanceId), source)) return SELECTION.collection;
      // A Twitch channel may come online, so its offline state does not block Watch.
      const channel = source.service === 'twitch' && intent === 'CHANNEL' && (kind === 'broadcaster' || kind === 'channel');
      if (['UPCOMING', 'EXPIRED', 'UNAVAILABLE'].includes(source.availability) || source.availability === 'OFFLINE' && !channel) return SELECTION.unavailable;
      if (!source.routes.length) return SELECTION.route;
      const feed = feedSource(setup, side); if (!feed) return SELECTION.episode;
      if (playback && !available(feed)) return SELECTION.unsupported;
    }
    return undefined;
  };
  // Android's providerStartupStatus, for the steps this app takes.
  const startupText = (step: AppWatchProgress) => step.phase === 'routes-differ' ? step.service === 'abema' ?
    'Selected ABEMA instances need available, identical routes. Their WebView proxy is shared.' : 'Playback could not start. Review the selected provider connection.' :
    step.phase === 'trying' ? `Trying 1 of ${step.count} · ${routeLabel(step.route)}` : step.phase === 'selected' ? `Using ${routeLabel(step.route)}` :
      step.count > 1 ? 'Connection stopped' : 'All configured routes failed';
  // Android's "Stop playback?" while Watch still starts (#772); Keep watching
  // is focused and dismissing the dialog keeps it starting.
  const stopStarting = () => { starting?.abort(); starting = undefined; playMessage = ''; if (stopDialog && dialog.open) dialog.close(); render(); };
  const confirmStop = () => {
    if (!starting || dialog.open) return;
    const flow = {}; stopDialog = flow;
    // A close event can arrive after the dialog was opened again; only its own close ends this flow.
    const closed = () => { if (dialog.open) return; dialog.removeEventListener('close', closed); if (stopDialog === flow) stopDialog = undefined; };
    dialog.addEventListener('close', closed);
    openDialog('Stop playback?', 'Playback stops and you return to streams.');
    const actions = node('div', undefined, 'dialog-actions'), keep = button('Keep watching', () => dialog.close());
    actions.append(keep, button('Stop', () => { dialog.close(); stopStarting(); })); content.append(actions); keep.focus();
  };
  // Android's "Playback recovery required" (showRecoveryDialog): Ignore keeps
  // playback blocked; Restart starts the app again with its saved setup.
  const showRecovery = (explicit: boolean) => {
    const code = recovery();
    if (!code || restarting || !explicit && recoveryAcknowledged || recoveryDialog || dialog.open) return;
    const flow = {}; recoveryDialog = flow;
    const closed = () => {
      if (dialog.open) return; dialog.removeEventListener('close', closed);
      if (recoveryDialog === flow) { recoveryDialog = undefined; if (!restarting) recoveryAcknowledged = true; render(); }
    };
    dialog.addEventListener('close', closed);
    openDialog('Playback recovery required', `${RECOVERY[code] ?? ''}\n\nIgnore dismisses this dialog; playback stays blocked. Restart returns to the main menu and preserves your saved setup and picker choices.\n\nRecovery category: ${code}.` +
      (restartMessage ? '\n\n' + restartMessage : ''));
    const actions = node('div', undefined, 'dialog-actions');
    actions.append(button('Ignore', () => dialog.close()), button('Restart', () => {
      restarting = true;
      // Once this dialog has closed, so a failure can show it again.
      dialog.addEventListener('close', () => {
        const relaunch = desktopAppRestart();
        // A browser reloads the page: saved setup and A/B choices are kept.
        if (!relaunch) { location.reload(); return; }
        void relaunch().then(ok => {
          if (ok) return;
          restarting = false; restartMessage = 'Restart could not be completed. Playback remains blocked; your saved setup was not cleared.'; showRecovery(true);
        });
      }, { once: true });
      dialog.close();
    })); content.append(actions);
  };
  const render = () => {
    if (viewing) { element('picker').hidden = true; element('app-settings').hidden = true; notice(); return; }
    const detail = screen.startsWith('provider/') ? config?.providers.find(provider => provider.id === screen.slice(9)) : undefined;
    element('picker').hidden = !picking(screen); element('app-settings').hidden = picking(screen);
    const license = screen.startsWith('licenses/') ? licensePath(screen.slice(9)) : undefined;
    element('app-title').textContent = picking(screen) ? 'Tachiai' : screen === 'providers' ? 'Providers' : screen === 'routes' ? 'Routes' :
      screen === 'licenses' ? LICENSES_TITLE : license !== undefined ? licenseLabel(license) : detail ? providerNames(detail).primary : 'Provider unavailable';
    const subtitle = element('app-subtitle'); subtitle.textContent = detail ? providerNames(detail).type ?? '' : ''; subtitle.hidden = !subtitle.textContent;
    element('app-back').hidden = picking(screen); element('app-back').setAttribute('aria-label', screen === 'routes' ? 'Back' : screen.startsWith('provider/') ? 'Back to providers' :
      license !== undefined ? 'Back to ' + LICENSES_TITLE.toLowerCase() : 'Back to streams');
    // Android's provider details have no page help; their sections have Info.
    element('app-help').hidden = screen.startsWith('licenses') || picking(screen) || screen.startsWith('provider/');
    element<HTMLButtonElement>('app-back').disabled = routes.pending;
    element('app-edit-name').hidden = !detail; element<HTMLButtonElement>('app-edit-name').onclick = () => { if (detail) editName(detail); };
    element('app-more').hidden = !picking(screen);
    // Providers needs a readable setup, as on Android.
    element<HTMLButtonElement>('app-routes').disabled = busy(); element<HTMLButtonElement>('app-providers').disabled = busy() || !setupReady();
    renderSources();
    // Account changes rebuild their actions; keep keyboard focus on the same one.
    const active = document.activeElement, accountFocus = active instanceof HTMLButtonElement && active.closest('#app-settings .account-actions') ?
      active.getAttribute('aria-label') : null;
    const settings = element('app-settings'); settings.replaceChildren();
    if (screen === 'providers') renderProviders(settings);
    if (screen === 'routes') {
      routes.render(settings);
    }
    // Kept across renders, so a notice is fetched once and keeps its place.
    if (screen === 'licenses' || license !== undefined) {
      if (licenseView?.screen !== screen) {
        const value = node('div'); licenseView = { screen, value };
        if (license !== undefined) renderLicense(value, license); else renderLicenses(value);
      }
      settings.append(licenseView.value);
    } else licenseView = undefined;
    if (screen.startsWith('provider/')) { if (detail) renderProvider(settings, detail); else { discovery?.leave(); settings.append(node('p', 'Selected provider instance is unavailable. Choose an existing instance.')); } }
    if (accountFocus) [...settings.querySelectorAll<HTMLButtonElement>('.account-actions button')]
      .find(action => action.getAttribute('aria-label') === accountFocus)?.focus({ preventScroll: true });
    // As Android's picker: the message below the actions, the recovery line,
    // then the selection's failure below the list.
    const shown = pickerSetup(), failure = shown && selectionFailure(shown), code = recovery();
    const status = element('app-picker-status');
    status.textContent = [setupFailed ? SETUP_UNREADABLE : playMessage, assignmentsUnsaved ? AB_UNSAVED : ''].filter(Boolean).join('\n'); status.hidden = !status.textContent;
    const recoveryLine = element('app-recovery'); recoveryLine.replaceChildren(); recoveryLine.hidden = !code && !stopping;
    if (code) recoveryLine.append(node('span', `Playback blocked. Recovery category: ${code}.`), button('Recovery options', () => showRecovery(true)));
    else if (stopping) recoveryLine.append(node('span', 'The previous route is still stopping. Please wait.'));
    element('app-selection-status').textContent = [failure ?? (shown && !playback ? 'Playback is not connected yet.' : ''),
      setupFailed ? 'Provider setup must be read successfully before playback.' : ''].filter(Boolean).join('\n');
    // Watch is enabled once the selection resolves, setup is ready and no
    // recovery or cleanup blocks playback; accounts and routes are checked after it.
    element<HTMLButtonElement>('watch').disabled = !playback || !shown || !!failure || !setupReady() || !!code || stopping || writes > 0 || routes.pending; notice();
    if (code && !viewing && picking(screen)) showRecovery(false);
  };
  element('app-routes').onclick = () => { void navigate('routes'); };
  element('app-providers').onclick = () => { void navigate('providers'); };
  element('app-back').onclick = back;
  // Android's page help (ProvidersScreen.kt, ConnectionProfilesScreen.kt).
  element('app-help').onclick = () => { if (screen === 'providers' || screen === 'routes') info(screen === 'providers' ? 'Providers' : 'Routes', screen === 'providers' ?
    'Tap a provider to configure it. Drag its handle to change the saved order, or use the handle\'s menu to move it earlier or later. The trailing menu removes a provider from this setup after confirmation. Shared routes and other providers are kept. Each provider instance has its own name, routes and account.' :
    routes.help()); };
  const developer = element('app-menu');
  // Development builds: Developer tools opens the playback harness, as Android's debug builds open theirs.
  if (import.meta.env.DEV) {
    const item = button('Developer tools', () => { closeMenus(); location.assign('./'); }); item.setAttribute('role', 'menuitem'); developer.append(item);
  }
  // Installed desktop builds: Check for updates, only when the user asks. Each
  // step shows only while its dialog is still the one open.
  const checkForUpdates = (updates: DesktopAppUpdates) => {
    const flow = {}; updateDialog = flow;
    dialog.addEventListener('close', () => { if (updateDialog === flow) updateDialog = undefined; }, { once: true });
    const current = () => updateDialog === flow && dialog.open;
    const actions = (...items: HTMLButtonElement[]) => { const row = node('div', undefined, 'dialog-actions'); row.append(...items); content.append(row); };
    const ready = (version: string) => {
      openDialog('Update ready', `Version ${version} installs when Tachiai restarts.`);
      actions(button('On next launch', () => dialog.close()), button('Restart now', () => {
        void updates.restart().then(ok => { if (!ok && current()) info('Update ready', 'Tachiai could not restart. The update installs when you next quit.'); });
      }));
    };
    openDialog('Check for updates', 'Checking for a newer version…');
    void updates.check().then(result => {
      if (!current()) return;
      if (!result) { info('Check for updates', 'Updates could not be checked. Try again later.'); return; }
      if (result.status === 'current') { info('Check for updates', `Tachiai is up to date (${result.version}).`); return; }
      if (result.status === 'ready') { ready(result.version); return; }
      if (result.install === 'system') {
        info('Update available', `Version ${result.version} is available through your system's software updates. You have ${result.current}.`);
        return;
      }
      openDialog('Update available', `Version ${result.version} is available. You have ${result.current}.`);
      actions(button('Later', () => dialog.close()), button('Update', () => {
        if (result.install === 'download-page') {
          void updates.download().then(ok => { if (current()) info('Update available', ok
            ? 'The download page opened in your browser. Install the new version from there.'
            : 'The download page could not be opened. Try again later.'); });
          return;
        }
        openDialog('Updating', `Downloading version ${result.version}…`);
        void updates.download().then(ok => {
          if (!current()) return;
          if (!ok) { info('Updating', 'The update could not be downloaded. Try again later.'); return; }
          ready(result.version);
        });
      }));
    });
  };
  // Open-source licenses stays the last entry on every implementation (#879).
  const licensesItem = button(LICENSES_TITLE, () => { closeMenus(); void navigate('licenses'); }); licensesItem.setAttribute('role', 'menuitem');
  developer.append(licensesItem);
  const desktopUpdates = desktopAppUpdates();
  if (desktopUpdates) void desktopUpdates.supported().then(supported => {
    if (!supported) return;
    const item = button('Check for updates', () => { closeMenus(); checkForUpdates(desktopUpdates); }); item.setAttribute('role', 'menuitem');
    developer.insertBefore(item, licensesItem);
  });
  element('app-more').onclick = () => { const show = developer.hidden; closeMenus(); developer.hidden = !show; element('app-more').setAttribute('aria-expanded', String(show)); };
  element('watch').onclick = () => {
    // A second Watch while one starts does nothing, as on Android.
    const setup = pickerSetup();
    if (!playback || !setup || !setupReady() || watching || busy() || recovery() || stopping || selectionFailure(setup)) return;
    const a = feedSource(setup, 'A'), b = feedSource(setup, 'B');
    const choice = (side: AppSide, source: typeof a): AppChoice | null => {
      const episode = choiceEpisode(setup, setup.assignments[side]);
      return source ? { itemId: source.id, instanceId: source.instanceId, ...(episode ? { episode: structuredClone(episode) } : {}) } : null;
    };
    // The picker stays while provider connections are checked (Android's
    // showPicker("Checking provider connections…")); the viewer then covers it.
    const controller = new AbortController(); let final: string | undefined;
    starting = controller; watching = true; error = ''; playMessage = 'Checking provider connections…'; render();
    const startup: AppWatchStartup = {
      signal: controller.signal,
      progress: step => {
        if (starting !== controller) return;
        playMessage = startupText(step); if (step.phase === 'failed' || step.phase === 'routes-differ') final = playMessage; render();
      },
      entered: () => {
        if (starting === controller) starting = undefined;
        if (stopDialog && dialog.open) dialog.close();
        // An open Episodes page closes as the viewer covers it, as on Android.
        if (screen.startsWith('episodes/')) leaveEpisodes();
        viewing = true; playMessage = ''; render();
      },
      exited: () => { if (viewing) { viewing = false; stopping = true; render(); } },
    };
    const ended = (message: string) => {
      if (starting === controller) starting = undefined;
      if (stopDialog && dialog.open) dialog.close();
      watching = viewing = stopping = false; playMessage = message; render();
    };
    const failed = () => ended(controller.signal.aborted ? '' : final ?? 'Playback could not start. Review the selected provider connection.');
    try { void playback.watch({ A: choice('A', a), B: choice('B', b) }, configuredSources(setup), startup).then(() => ended(''), failed); }
    catch { failed(); }
  };
  document.addEventListener('click', event => { if (!(event.target as Element).closest('.menu-anchor')) closeMenus(); });
  // A dialog opened again before this close event arrives keeps its content.
  // A save failure waiting behind another dialog shows once that closes.
  dialog.addEventListener('close', () => { if (!dialog.open) { content.replaceChildren(); queueMicrotask(showSaveFailure); } });
  window.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || dialog.open) return;
    // Back while Watch starts asks before stopping it (#772).
    if (starting) { event.preventDefault(); closeMenus(); confirmStop(); return; }
    // Back from a provider's child list first, as Android's Back does.
    if (!watching && screen.startsWith('provider/') && discovery?.back()) { event.preventDefault(); closeMenus(); return; }
    if (!watching) { closeMenus(); if (screen !== 'sources') { event.preventDefault(); back(); } }
  });
  window.addEventListener('popstate', () => { if (watching) return; const version = ++navigationVersion; discovery?.leave(); unsaved = undefined; dragCancel?.(); closeMenus(); if (dialog.open) dialog.close();
    void routes.whenIdle().then(() => { if (version === navigationVersion) { routes.leave(); screen = decodeScreen(); void read(); } }); });
  window.addEventListener('pagehide', () => { navigationVersion++; routes.leave(); discovery?.leave(); dragCancel?.(); });
  window.addEventListener('blur', () => dragCancel?.());
  store.subscribe(() => { dragCancel?.(); void read(); });
  accounts?.subscribe(render); abemaAccounts?.subscribe(render); playback?.subscribe?.(render);
  render(); await read();
}
