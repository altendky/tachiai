import './app-style.css';
import { AppConfigStore, appLimits, configuredSources, defaultAppConfig, isDefaultProvider, providerName,
  linkInput, providerNameDraft, providerNames, sameEpisode, serviceTitle, shownStream, streamTitle, validEpisodeChoice, type AppChoice, type AppConfig, type AppConfiguredSource, type AppSetupEdit,
  type AppEpisodeChoice, type AppProvider, type AppResource, type AppService, type AppSide, type AppStream, type ProviderReads } from './app-config';
import { loadPickerCore, pickerApply, pickerAssign, pickerAssignEpisode, pickerCollectionEpisodes, pickerKey, pickerSelection, pickerSetupRead, pickerStatusLines,
  type PickerAssignmentEvent, type PickerCapabilities, type PickerCore, type PickerSelection, type PlaybackNotice } from './app-picker';
import { localPublicLink, samePublicResource } from './app-public-links';
import { AppCatalogError, AppEpisodesError, type AppAccounts } from './app-services';
import { formatCatalogDuration, PickerCollectionEpisodes } from './app-collection-episodes';
import { PickerLiveStatuses } from './app-live-status';
import { toCanvas } from 'qrcode';
import { AppStreamDiscovery, CLOSE, entryDetails, icon, REFRESH } from './app-discovery';
import { catalogFailureExplanation, metadataRefreshExplanation } from './app-catalog-paging';
import { AppRouteSettings } from './app-route-settings';
import { desktopTextTranslation, forStream, ProviderTextTranslation, type ProviderTextSource } from './app-provider-text';
import { appForeground, onAppForeground } from './app-lifecycle';
import type { AppRoutes } from './app-route-run';
import { BEFORE_CORE, renderText, type Text as CoreText } from './core-text';
import { canonicalUuid } from './app-model';
import { loadedAppModel } from './app-model-loader';
import type { AppShellLine, DesktopUpdateLine, LicensesLine, TranslationSettingsLine, PickerDestination, PickerLine, PickerLiveLookup, RouteStartupStatus, SettingsLine, StreamAvailability, WatchBackground, WatchLine,
  WatchPhase } from '../../../build/core/web/tachiai_core_web.js';
import { desktopAppUpdates, type DesktopAppUpdates } from './app-updates-desktop';
import { desktopAppRestart } from './app-recovery-desktop';
import { abemaAccountControls, abemaAccountHelp, abemaAccountOpening, abemaChecksOnForeground, abemaCompactStatus, abemaFinishDialog, abemaOpeningLines, abemaUnopenedStatus,
  desktopAbemaAccounts, type AbemaAccountView, type DesktopAbemaAccounts } from './app-abema-account-desktop';
import { desktopAbemaPlayback } from './app-abema-playback-desktop';

// One status line of Watch's startup walk (the route engine's
// route_startup_status, Android's providerStartupStatus); final once that
// instance's walk has ended.
export interface AppWatchProgress { status: RouteStartupStatus; final: boolean }
// From Watch until the viewer covers the picker (Android's startingPlayback).
// Stop aborts the signal; exited reports the viewer closed while its cleanup
// still runs.
export interface AppWatchStartup {
  readonly signal: AbortSignal;
  progress(step: AppWatchProgress): void;
  // A line the picker shows while Watch starts: the saved ABEMA account's
  // renewal (#969, Android's showPicker(ABEMA_ACCOUNT_RENEWING_MESSAGE)).
  notice?(line: string): void;
  entered(): void;
  exited(): void;
  // How the viewer's lookup of a configured Twitch broadcaster ended: the
  // picker shows it live or not live (#1223).
  liveChecked?(instanceId: string, resource: AppResource, lookup: PickerLiveLookup): void;
  // A feed's title as its viewer label shows it, display only (#643): the
  // configured stream `base`, or a chosen episode of it, `shown`.
  title?(base: AppConfiguredSource, shown: AppConfiguredSource): string;
  // A provider text of that feed as the viewer shows it, display only
  // (#1906): its waiting channel's airing title.
  providerText?(base: AppConfiguredSource, shown: AppConfiguredSource, text: string): string;
}
// Supplied by a trusted entry module once normal playback is implemented.
// Public setup is never interpreted as account, routing or playback authority.
export interface AppPlayback {
  // A or B may be null: one feed plays alone, as on Android (#888).
  // Resolves with the picker line for a stop the route engine imposed.
  watch(selection: Record<AppSide, AppChoice | null>, sources: readonly AppConfiguredSource[], startup?: AppWatchStartup): Promise<string | void>;
  // Android's recovery category once playback cleanup was not confirmed.
  recovery?(): string | undefined;
  // The app left the foreground with the viewer open (#1249): it stops as
  // Stop stops it, and watch resolves once its cleanup ends.
  background?(): void;
  subscribe?(changed: () => void): () => void;
  // instances: the setup's provider instance ids.
  configChanged?(sources: readonly AppConfiguredSource[] | undefined, instances?: readonly string[]): void;
  // The route engine its feeds use, when bootApp is not given one.
  readonly routes?: AppRoutes;
}
// Android's catalog notice for each provider (ManageStreamsActivity.kt).
const CATALOG_NOTICE: Record<AppService, SettingsLine> = { abema: { kind: 'abemaCatalogHelp' }, twitch: { kind: 'twitchCatalogHelp' } };
// Android's stream_link drawable.
const LINK = 'M3.9,12c0,-1.71 1.39,-3.1 3.1,-3.1h4V7H7a5,5 0,0 0,0 10h4v-1.9H7A3.1,3.1 0,0 1,3.9 12zM8,13h8v-2H8v2zM17,7h-4v1.9h4a3.1,3.1 0,0 1,0 6.2h-4V17h4a5,5 0,0 0,0 -10z';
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
const uuid = (value: string) => canonicalUuid(loadedAppModel(), value);
// The core's name for a screen the picker goes to (watch_navigation).
const pickerDestination = (screen: Screen): PickerDestination =>
  screen === 'sources' ? 'streams' : screen.startsWith('episodes/') ? 'episodes' : screen === 'routes' ? 'routes'
    : screen === 'licenses' || screen.startsWith('licenses/') ? 'licenses' : 'providers';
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
// Shipped notice files (#879): the web build's generated index, plus the
// desktop package's own notices when the desktop app serves them.
interface LicenseGroup { name: string; files: Array<{ path: string; label: string }> }
// A numbered build links the exact commit it was built from as its
// corresponding source; other builds name none. The shared core decides that
// and labels, groups and orders the notices (#1382, #1559).
async function loadLicenses(): Promise<{ groups: LicenseGroup[]; source?: string }> {
  const core = await loadPickerCore();
  const list = async (url: string) => {
    const response = await fetch(url, { cache: 'no-cache' }); if (!response.ok) throw Error('Unavailable');
    const value = await response.json() as { files?: unknown; release?: unknown; commit?: unknown };
    if (!Array.isArray(value.files) || value.files.some(file => typeof file !== 'string' || licensePath(encodeURIComponent(file)) === undefined)) throw Error('Invalid');
    const source = core.correspondingSourceUrl(Number.isSafeInteger(value.release) ? value.release as number : 0,
      typeof value.commit === 'string' ? value.commit : '');
    return { files: value.files as string[], source: source ?? undefined };
  };
  const { files: web } = await list('./licenses/index.json');
  const { files: desktop, source } = await list('./licenses/desktop/index.json').catch(() => ({ files: [] as string[], source: undefined }));
  const files = [...web, ...desktop.map(file => 'desktop/' + file)].map(path => core.licenseFile(path));
  return { groups: core.licenseGroups(files).map(({ name, files }) => ({ name, files: files.map(({ path, label }) => ({ path, label })) })), source };
}
const licenseUrl = (path: string) => './licenses/' + path.split('/').map(encodeURIComponent).join('/');

let started = false;
// appRoutes: the shared route engine, in desktop main or on this page, which
// hears every change to the providers' routes.
export async function bootApp(playback?: AppPlayback, accounts?: AppAccounts, appRoutes: AppRoutes | undefined = playback?.routes): Promise<void> {
  if (started) throw Error('App already started.'); started = true;
  const store = new AppConfigStore(), owner = crypto.randomUUID();
  // The shared core's picker rules (#991). The setup counts as read once
  // they are loaded too; nothing is listed before.
  const pickerLoad = loadPickerCore();
  let picker: PickerCore | undefined;
  // The settings screens' and picker's English is the core's too (#1317), as
  // on Android; what shows it waits for the core.
  const say = (line: SettingsLine) => renderText(picker!.settingsText(line));
  const sayPicker = (line: PickerLine) => renderText(picker!.pickerText(line));
  const sayShell = (line: AppShellLine) => renderText(picker!.appShellText(line));
  const sayUpdate = (line: DesktopUpdateLine) => renderText(picker!.desktopUpdateText(line));
  let config: AppConfig | undefined, screen = decodeScreen(), writes = 0, watching = false, error = '';
  // The last setup read, shown when a later read fails, as Android keeps its
  // lists; nothing is read yet when both are unset.
  // The model's default instances, shown after a failed first read once the
  // model has loaded (#1496); none when it cannot load.
  let lastConfig: AppConfig | undefined, setupFailed = false, defaultConfig: AppConfig | undefined;
  // A/B choices apply at once; one not yet saved stays chosen (Android's
  // rememberPickerAssignments), and the latest save's failure is reported.
  let draft: { assignments: AppConfig['assignments']; revision: number } | undefined, assignmentRevision = 0, assignmentsUnsaved = false;
  // Watch: starting until the viewer covers the picker, then viewing; once it
  // closes, stopping until its cleanup ends.
  let starting: AbortController | undefined, viewing = false, stopping = false, playMessage = '';
  // The picker's line once a Watch the background ended has ended (#1249, #1262),
  // and the start it abandoned, whose ending leaves "Stop playback?" open.
  let backgroundLine: string | undefined, abandoned: AbortController | undefined;
  let stopDialog: object | undefined, recoveryDialog: object | undefined, recoveryAcknowledged = false, restarting = false, restartFailed = false;
  let readVersion = 0, navigationVersion = 0, dragCancel: (() => void) | undefined;
  let updateDialog: object | undefined;
  // A provider's name or route change that could not be saved: Retry saving
  // runs it again (Android's ProviderPreferencesController error).
  let unsaved: ((edit: AppSetupEdit) => void) | undefined, saveFailureDialog: object | undefined;
  // An invalid name typed on a provider's page (Android's nameDraft): kept
  // while the page is open, so Edit opens with it and the page says to fix it.
  let nameDraft: { id: string; value: string; valid: boolean } | undefined;
  let licenses: Promise<{ groups: LicenseGroup[]; source?: string }> | undefined, licenseView: { screen: Screen; value: HTMLElement } | undefined;
  const dialog = element<HTMLDialogElement>('app-dialog'), content = element('app-dialog-content');
  const routes = new AppRouteSettings(() => render(), (title, text) => info(title, text), () => picker);
  // Display-only translation of provider text (#643, #950): the desktop app's
  // shared translator; a browser has none and shows originals (UX-044).
  const providerTexts = new ProviderTextTranslation(store, desktopTextTranslation(), () => render());
  // The Source language whose model was last asked for, per instance, as
  // Android's settings ask once the switch, target or language changes.
  const preparedText = new Map<string, string>();
  const textSource = (provider: AppProvider): ProviderTextSource => ({ service: provider.service, instance: provider.id, streamNames: [] });
  // A configured stream's title as the picker shows it (Android's shownTitle
  // with configuredSourceTextSource): provider text unless Tachiai made it.
  const pickerStreamTitle = (provider: AppProvider, stream: AppStream) =>
    providerTexts.displayTitle(forStream(textSource(provider), stream.title), stream.resource, streamTitle(picker!, stream, provider.service));
  // Text within a configured stream, such as its episodes and tabs (Android's forConfigured).
  const configuredText = (provider: AppProvider, stream: AppStream) => forStream(textSource(provider), stream.title, stream.resource.identity);
  // Desktop only: ABEMA account connection by email sign-in (#882), with
  // Android's labels, states and help. A browser keeps the placeholder.
  const abemaAccounts = desktopAbemaAccounts(), abemaPlayback = desktopAbemaPlayback();
  let abemaVisit: string | undefined;
  // The provider whose Finish connection dialog is open (#1249).
  let abemaFinishFor: string | undefined;
  // Set by a Twitch Connect press until its activation is shown. Only that
  // press reveals the activation; later renders keep the user's scroll.
  let twitchReveal: { id: string; focus: boolean } | undefined;
  const abemaPendingSince = new Map<string, number>();
  // Every provider read goes through the provider-data store (#1995): its
  // one merge, then its newer reads into the instance's saved streams, in one
  // transaction. Manage streams' rows on screen take the changed setup at
  // once, as they take a write's (`shown`); the picker shows it from its next
  // setup read, as on Android. A failed merge changes nothing shown.
  const recordProviderData = (reads: ProviderReads, shown = false): Promise<void> => store.mergeProviderData(reads).then(next => {
    if (!next || !shown) return;
    config = next; accounts?.sync(next.providers);
    playback?.configChanged?.(configuredSources(next), next.providers.map(item => item.id)); render();
  }, () => {});
  // A saved collection's episodes for the picker (#550). Loads run in the
  // background and never delay Watch; pages stay for this session.
  const episodes = accounts?.episodes ? new PickerCollectionEpisodes((source, group, cursor, signal) => {
    const provider = config?.providers.find(item => item.id === source.instanceId);
    if (!provider) return Promise.reject(new AppEpisodesError('ACCESS_REQUIRED'));
    return accounts.episodes!(provider, source.resource, group, cursor, signal);
  }, () => render(), () => picker, accounts.replayLengths ? (source, resources, signal) => {
    // Listed broadcasts' real lengths (#672), in the background while the page shows.
    const provider = config?.providers.find(item => item.id === source.instanceId);
    if (!provider) return Promise.reject(new AppEpisodesError('ACCESS_REQUIRED'));
    return accounts.replayLengths!(provider, resources, signal);
  } : undefined, undefined, abemaPlayback ? async (source, signal, status) => {
    // Android's episodeAccountReady (#966): a first page or Retry of an ABEMA
    // collection waits for the saved account's readiness, renewing it first.
    if (source.service !== 'abema' || !picker) return undefined;
    const text = picker;
    const readiness = await abemaPlayback.readiness(source.instanceId, signal, () => status(renderText(text.abemaAccountReadinessText('handoff')!)));
    return readiness === 'ready' || signal.aborted ? undefined : renderText(text.abemaAccountReadinessText(readiness)!);
  } : undefined, reads => { void recordProviderData(reads); }) : undefined;
  // The collection whose Episodes page shows, as Android's page reports it shown.
  let episodesShown: AppConfiguredSource | undefined, episodesRendered: AppConfiguredSource | undefined;
  const showEpisodes = (source: AppConfiguredSource | undefined) => {
    const key = (value?: AppConfiguredSource) => value && value.instanceId + '|' + value.id;
    if (key(source) === key(episodesShown)) return;
    const previous = episodesShown; episodesShown = source;
    if (previous) episodes?.shown(previous, false);
    if (source) episodes?.shown(source, true);
  };
  // Each Twitch channel's live status (#1223), checked when the picker opens
  // through its instance's account; without one it is unknown.
  const liveProvider = (instanceId: string) => {
    const provider = config?.providers.find(item => item.id === instanceId);
    if (!provider) throw Error('Provider unavailable.');
    return provider;
  };
  const live = new PickerLiveStatuses(accounts?.liveIds && accounts.liveLogin ? {
    liveIds: async (instanceId, ids, signal) => accounts.liveIds!(liveProvider(instanceId), ids, signal),
    liveLogin: async (instanceId, login, signal) => accounts.liveLogin!(liveProvider(instanceId), login, signal),
  } : undefined, () => render(), undefined, reads => { void recordProviderData(reads); });
  // The picker's screen is in front, with the app in the foreground (#1249:
  // the tab visible, and desktop's window neither hidden nor minimized), and
  // whether Watch is active; the shared core checks when the picker becomes
  // visible, as Android reports its resume, pause and viewer.
  const syncLive = () => { if (picker) live.visible(picker, picking(screen) && appForeground(), watching); };
  // What this app can play (Android's API 28 and episode lister for episode
  // choice); the shared core refuses the rest.
  const capabilities = (): PickerCapabilities => ({ collectionEpisodes: !!episodes, abemaEpisodes: true, abemaChannels: true, abemaSlots: true });
  // Whether a saved item is a collection whose episodes can be chosen here.
  const browsable = (provider: AppProvider | undefined, stream: AppStream) => !!episodes && !!provider && !!picker &&
    pickerCollectionEpisodes(picker, provider.service, stream.resource);
  // Keyboard focus survives a rebuild of the picker; closing Episodes returns
  // it to that collection's Episodes button.
  let returnFocus: string | undefined;
  const picking = (value: Screen) => value === 'sources' || value.startsWith('episodes/');
  const watchPhase = (): WatchPhase => starting ? 'starting' : viewing ? 'viewing' : 'idle';
  // Closes an Episodes page in place, without another history step.
  const leaveEpisodes = () => {
    const state = history.state, app = state?.tachiaiApp;
    history.replaceState(app?.owner === owner ? { ...state, tachiaiApp: { ...app, screen: 'sources' } } : state, '', '#sources'); screen = 'sources';
  };
  // While Watch only starts, the picker's Routes and Providers stay usable (leaving for them abandons it, as Android's pause does).
  const busy = () => writes > 0 || watching && !starting || routes.pending;
  const setupReady = () => !!config && !setupFailed;
  // The setup the picker shows: the last one read, or Android's default
  // instances after a failed first read, with the current A/B choices, a
  // removed stream's feed left empty (the core's SetupRead).
  const pickerSetup = (): AppConfig | undefined => {
    const base = config ?? (setupFailed ? lastConfig ?? defaultConfig : undefined);
    if (!base || !picker) return undefined;
    const shown = draft ? { ...base, assignments: structuredClone(draft.assignments) } : base;
    return pickerApply(picker, shown, pickerSetupRead(shown)).config;
  };
  const selection = (setup: AppConfig): PickerSelection => pickerSelection(picker!, setup, capabilities());
  // Android's recovery incident, by the core's rules: an unconfirmed route
  // stop (desktop main) or playback cleanup raises its category, and the
  // first one raised stays until the app restarts. Its code and English are
  // the core's.
  let incident: { code: string; message: CoreText } | undefined;
  // Android's picker lines about playback and the saved setup, in the core's
  // English (#991), or the line shown before it loads.
  const playbackLine = (value: PlaybackNotice, before = '') => picker ? renderText(picker.playbackNoticeText(value)) : before;
  // The picker's line after a user's Stop, by the core's rule (#1496).
  const stoppedLine = () => { const line = picker?.playbackStoppedText({ kind: 'stopped' }, false); return line ? renderText(line) : ''; };
  const recovery = () => {
    if (incident || !picker) return incident;
    let playbackUnconfirmed = false, routeUnconfirmed = false;
    try { playbackUnconfirmed = !!playback?.recovery?.(); } catch {}
    try { routeUnconfirmed = appRoutes?.cleanupUnconfirmed?.() === true; } catch {}
    const raised = picker.cleanupRecovery(routeUnconfirmed, playbackUnconfirmed);
    if (raised) incident = { code: picker.cleanupRecoveryCode(raised), message: picker.cleanupRecoveryText(raised) };
    return incident;
  };
  // Desktop: a route the previous run released is still stopping in main.
  const routesStopping = () => { try { return appRoutes?.stopping?.() === true; } catch { return false; } };
  // Applies a choice through the core (none: saves the shown choices).
  const chooseAssignments = (event?: PickerAssignmentEvent) => {
    const shown = pickerSetup(); if (!shown || !picker) return;
    const next = structuredClone((event ? pickerApply(picker, shown, event).config : shown).assignments), revision = ++assignmentRevision;
    draft = { assignments: next, revision }; render();
    void store.change(edit => edit.setAssignments(structuredClone(next))).then(saved => {
      if (revision !== assignmentRevision) return;
      draft = undefined; assignmentsUnsaved = false; if (config) config = { ...config, assignments: saved.assignments }; render();
    }, () => { if (revision === assignmentRevision) { assignmentsUnsaved = true; render(); } });
  };
  const routeLabel = (route: string) => route === 'system' ? say({ kind: 'systemNetwork' }) : routes.label(route);
  const inlineName = (provider: AppProvider) => { const names = providerNames(provider); return picker!.providerInlineName(names.primary, names.type ?? null); };
  const closeMenus = () => {
    for (const menu of document.querySelectorAll<HTMLElement>('.app-menu')) menu.hidden = true;
    for (const control of document.querySelectorAll('[aria-expanded]')) control.setAttribute('aria-expanded', 'false');
  };
  const notice = () => { element('app-error').textContent = error; element('app-error').hidden = !error; };
  // How a failed save is reported: the global notice, Android's "Changes
  // could not be saved" dialog for a provider's name or routes, or by the
  // caller (configured streams use Find streams' notice, as on Android).
  const perform = async (update: (edit: AppSetupEdit) => void, report: 'notice' | 'preference' | 'caller' = 'notice'): Promise<boolean> => {
    writes++; if (report === 'notice') error = ''; render();
    try { config = await store.change(update); await appRoutes?.settings(config.providers, id => routes.label(id)); accounts?.sync(config.providers);
      playback?.configChanged?.(configuredSources(config), config.providers.map(provider => provider.id)); return true; }
    catch {
      if (report === 'notice') error = say({ kind: 'providerSetupUnchanged' });
      if (report === 'preference') { unsaved = update; queueMicrotask(() => showSaveFailure()); }
      return false;
    }
    finally { writes--; render(); }
  };
  const savePreference = (update: (edit: AppSetupEdit) => void) => { void perform(update, 'preference'); };
  // A configured stream change without accounts, reported in the global notice.
  const saveStreams = (update: (edit: AppSetupEdit) => void) => perform(update, 'notice');
  const providerStreams = (setup: AppConfig | undefined, id: string) => setup?.providers.find(item => item.id === id)?.streams;
  // Find streams' session (#1555): with accounts it lists and saves
  // configured streams, failures showing in its notice as on Android;
  // without them only Add link. The model's add (a stream already
  // configured is not added twice; the 33rd is refused); refresh keeps the
  // item's identity, order, quality and choices, and merges the read by the
  // model's rule (#1990).
  const discovery = new AppStreamDiscovery(accounts,
    (provider, change) => perform(edit => {
      if (change.kind === 'add') edit.addStream(provider.id, change.entry, change.replayLengthSeconds);
      else if (change.kind === 'refresh') edit.refreshStream(provider.id, { ...change.entry, id: change.id }, change.unread, change.replayLengthSeconds);
      else if (change.kind === 'reorder') edit.reorderStreams(provider.id, change.ids);
      else {
        const ids = providerStreams(edit.current, provider.id)?.map(item => item.id) ?? [];
        if (!ids.includes(change.id)) throw Error('Stream unavailable');
        if (change.kind === 'remove') edit.removeStream(provider.id, change.id);
        else { const index = ids.indexOf(change.id); ids.splice(index + change.delta, 0, ...ids.splice(index, 1)); edit.reorderStreams(provider.id, ids); }
      }
    }, 'caller').then(ok => ok ? structuredClone(providerStreams(config, provider.id)) : undefined),
    () => render(),
    // Configured broadcasts' real lengths (#713), saved in the background
    // without the saving state, as Android's recordReplayLengths.
    async (provider, lengths) => {
      const next = await store.change(edit => edit.recordReplayLengths(provider.id, lengths));
      if (JSON.stringify(next) !== JSON.stringify(config)) {
        config = next; accounts?.sync(next.providers);
        playback?.configChanged?.(configuredSources(next), next.providers.map(item => item.id)); render();
      }
      return structuredClone(providerStreams(next, provider.id));
    }, undefined, reads => recordProviderData(reads, true));
  if (providerTexts.offered) discovery.providerText = providerTexts;
  const read = async () => {
    const version = ++readVersion;
    try { const value = await store.read(); if (version === readVersion) await appRoutes?.settings(value.providers, id => routes.label(id));
      const core = picker = await pickerLoad;
      if (version === readVersion) { config = lastConfig = value; setupFailed = false; accounts?.sync(value.providers);
        playback?.configChanged?.(configuredSources(value), value.providers.map(provider => provider.id));
        syncLive(); live.setup(core, value); render(); void providerTexts.refresh();
        // A removed choice leaves its slot empty, saved, so Watch never stays blocked (the core's SetupRead).
        if (!draft && pickerApply(core, value, pickerSetupRead(value)).changed) chooseAssignments(); } }
    catch {
      // The default view waits for the model, whose default it shows.
      const fallback = lastConfig ? undefined : await defaultAppConfig().catch(() => undefined);
      if (version === readVersion) { config = undefined; setupFailed = true; defaultConfig ??= fallback;
        playback?.configChanged?.(undefined); accounts?.suspend?.(); render(); }
    }
  };
  const navigate = async (next: Screen, replace = false) => {
    // While Watch starts, the core's watch_navigation decides (#1249), as on
    // Android: Episodes is part of its picker, so the start goes on and the
    // viewer closes Episodes when it opens; Providers, Routes and licenses
    // are other activities, whose pause abandons the start and clears its line.
    if (starting) { if (picker) applyWatchBackground(picker.watchNavigation(pickerDestination(next), watchPhase())); else stopStarting(); }
    const version = ++navigationVersion;
    await routes.whenIdle(); if (version !== navigationVersion) return;
    routes.leave();
    discovery.leave(); unsaved = undefined;
    dragCancel?.(); closeMenus();
    if (dialog.open) dialog.close();
    // Drain accepted autosaves before another screen adopts public setup.
    if (config) {
      try { const value = await store.read(); if (version !== navigationVersion) return; config = value; }
      catch { if (version === navigationVersion) { error = say({ kind: 'providerSetupUnreadable' }); notice(); } return; }
    }
    if (version !== navigationVersion) return;
    const state = { ...(history.state && typeof history.state === 'object' ? history.state : {}),
      tachiaiApp: { owner, screen: next, parent: replace ? null : screen } };
    if (replace) history.replaceState(state, '', '#' + next); else history.pushState(state, '', '#' + next);
    screen = next; syncLive(); render(); window.scrollTo(0, 0);
  };
  const back = () => {
    if (routes.pending) return;
    navigationVersion++;
    discovery.leave();
    if (dialog.open) { dialog.close(); return; }
    if (screen.startsWith('episodes/')) returnFocus = 'episodes:' + screen.slice(9);
    const current = history.state?.tachiaiApp;
    // While Watch starts the history is not followed (popstate), so Episodes
    // closes to its streams in place, as Android's Episodes back does.
    if (starting && screen.startsWith('episodes/')) void navigate('sources', true);
    else if (current?.owner === owner && current.screen === screen && current.parent) history.back();
    else void navigate(screen.startsWith('provider/') ? 'providers' : screen.startsWith('licenses/') ? 'licenses' : 'sources', true);
  };
  const openDialog = (title: string, description?: string) => {
    content.replaceChildren(node('h2', title)); content.firstElementChild!.id = 'app-dialog-title';
    if (description) for (const paragraph of description.split('\n\n')) content.append(node('p', paragraph));
    if (!dialog.open) dialog.showModal();
  };
  // Android's SettingsHelp: the info button after a heading's other actions,
  // named "Info about" its title, and a dialog closed with Close.
  const info = (title: string, description: string) => {
    openDialog(title, description); const actions = node('div', undefined, 'dialog-actions');
    actions.append(button(say({ kind: 'close' }), () => dialog.close())); content.append(actions);
  };
  const helpButton = (title: string, description: string) => button('ⓘ', () => info(title, description), say({ kind: 'infoAbout', title }), 'icon-button');
  const section = (title: string, description: string) => {
    const value = node('section', undefined, 'settings-section'), heading = node('div', undefined, 'section-heading');
    heading.append(node('h2', title), helpButton(title, description)); value.append(heading); return { value, heading };
  };
  const menuButton = (title: string, items: Array<{ text: string; run: () => void; disabled?: boolean; label?: string }>) => {
    const anchor = node('div', undefined, 'menu-anchor'), menu = node('div', undefined, 'app-menu'); menu.hidden = true; menu.setAttribute('role', 'menu');
    const trigger = button('⋮', () => {
      const show = menu.hidden; closeMenus(); menu.hidden = !show; trigger.setAttribute('aria-expanded', String(show));
    }, title, 'icon-button'); trigger.setAttribute('aria-expanded', 'false');
    for (const item of items) {
      const action = button(item.text, () => { closeMenus(); item.run(); }, item.label); action.setAttribute('role', 'menuitem'); action.disabled = item.disabled ?? false; menu.append(action);
    }
    anchor.append(trigger, menu); return anchor;
  };
  // label names the handle; earlier and later, its menu items, when Android names them.
  const reorderHandle = (label: string, ids: string[], id: string, list: HTMLElement, commit: (ids: string[]) => void,
    names: { earlier?: string; later?: string } = {}) => {
    const index = ids.indexOf(id), anchor = menuButton(label, [
      { text: say({ kind: 'moveEarlier' }), label: names.earlier, run: () => { const next = [...ids]; next.splice(index - 1, 0, next.splice(index, 1)[0]); commit(next); }, disabled: index === 0 || busy() },
      { text: say({ kind: 'moveLater' }), label: names.later, run: () => { const next = [...ids]; next.splice(index + 1, 0, next.splice(index, 1)[0]); commit(next); }, disabled: index === ids.length - 1 || busy() },
    ]);
    const handle = anchor.querySelector('button')!; handle.textContent = '≡'; handle.classList.add('reorder-handle'); handle.disabled = ids.length < 2 || busy();
    // Android's handle states the row's place in the list.
    handle.setAttribute('aria-description', say({ kind: 'listPosition', index, count: ids.length }));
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
  const removeConfirmation = (title: string, description: string, update: (edit: AppSetupEdit) => void, removed?: () => void,
    confirm: { text: string; label?: string; save?: (update: (edit: AppSetupEdit) => void) => Promise<boolean> } = { text: say({ kind: 'delete' }) }) => {
    openDialog(title, description); const actions = node('div', undefined, 'dialog-actions');
    actions.append(button(say({ kind: 'cancel' }), () => dialog.close()), button(confirm.text, () => {
      if (busy()) return;
      // A configured stream's removal closes at once; a failure shows in Find streams' notice.
      if (confirm.save) { dialog.close(); void confirm.save(update); return; }
      void perform(update).then(ok => { if (ok) { dialog.close(); removed?.(); } else content.append(node('p', say({ kind: 'providerSetupUnchanged' }), 'error')); });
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
    openDialog(say({ kind: 'changesNotSaved' }), say({ kind: 'changesNotSavedRetry' }));
    const actions = node('div', undefined, 'dialog-actions');
    const retry = button(say({ kind: 'retrySaving' }), () => {
      const update = unsaved; if (!update || writes > 0) return;
      retry.disabled = discard.disabled = true;
      void perform(update, 'caller').then(ok => {
        if (saveFailureDialog !== flow) return;
        retry.disabled = discard.disabled = false;
        if (ok) { unsaved = undefined; dialog.close(); }
      });
    });
    const discard = button(say({ kind: 'discardUnsavedChanges' }), () => {
      if (writes > 0) return;
      unsaved = undefined; dialog.close(); if (screen.startsWith('provider/')) back();
    });
    // Like Android's, this dialog is not dismissed by Escape.
    dialog.addEventListener('cancel', event => event.preventDefault(), { signal: lifetime.signal });
    actions.append(discard, retry); content.append(actions);
  };
  const editName = (provider: AppProvider) => {
    openDialog(say({ kind: 'editProviderName' }));
    const field = node('label', undefined, 'name-field'), input = node('input'), hint = node('p', say({ kind: 'changesSaveAutomatically' }), 'name-hint');
    field.append(node('span', say({ kind: 'name' })), input); input.type = 'text'; input.maxLength = appLimits().providerName; input.placeholder = provider.defaultName;
    const kept = nameDraft?.id === provider.id ? nameDraft : undefined;
    input.value = kept?.value ?? provider.customName ?? '';
    if (kept && !kept.valid) { input.setAttribute('aria-invalid', 'true'); hint.textContent = say({ kind: 'nameInvalid' }); }
    let revision = 0;
    input.oninput = () => {
      const current = ++revision, draft = providerNameDraft(config?.providers ?? [], provider, input.value);
      const wasInvalid = nameDraft?.id === provider.id && !nameDraft.valid;
      nameDraft = draft.valid ? undefined : { id: provider.id, value: input.value, valid: false };
      if (wasInvalid !== !draft.valid) render();
      if (!draft.valid) { input.setAttribute('aria-invalid', 'true'); hint.textContent = say({ kind: 'nameInvalid' }); return; }
      input.removeAttribute('aria-invalid'); hint.textContent = say({ kind: 'savingChanges' });
      void perform(edit => edit.renameProvider(provider.id, draft.customName), 'preference').then(ok => { if (revision === current) hint.textContent = say(ok ? { kind: 'changesSaveAutomatically' } :
        { kind: 'closeToRetry', message: say({ kind: 'changesNotSavedRetry' }) }); });
    };
    const actions = node('div', undefined, 'dialog-actions'); actions.append(button(say({ kind: 'done' }), () => {
      void store.read().then(() => dialog.close(), () => { hint.textContent = sayShell('changesUnreadable'); });
    })); content.append(field, hint, actions); input.focus();
  };
  // Android's Add by link, the Find streams session's link dialog (#1555):
  // resolve a link, preview it, then Add.
  const addLink = (provider: AppProvider) => {
    const field = node('label', undefined, 'name-field'), input = node('input'), feedback = node('p');
    field.append(node('span', say({ kind: 'providerLink' })), input); input.type = 'text'; input.maxLength = appLimits().linkInput; input.autocomplete = 'off';
    const preview = node('div'), actions = node('div', undefined, 'dialog-actions');
    let open = false, previewed: string | undefined;
    // Android's notice when nothing else shows: a duplicate once resolved, or
    // the stream limit, even before resolving.
    const linkNotice = (resolved?: Omit<AppStream, 'id'>) => {
      const current = config?.providers.find(item => item.id === provider.id);
      const notice = picker!.catalogLinkNotice(!!resolved && !!current?.streams.some(item => samePublicResource(item.resource, resolved.resource)),
        (current?.streams.length ?? appLimits().streams) >= appLimits().streams);
      return notice ? renderText(picker!.catalogNoticeText(notice)) : '';
    };
    const view = () => {
      const link = discovery.link;
      if (!open) return;
      if (!link) { open = false; if (dialog.open) dialog.close(); return; }
      const resolved = discovery.linkEntry(), key = resolved && JSON.stringify(resolved);
      if (key !== previewed) {
        previewed = key; preview.replaceChildren();
        if (resolved) {
          preview.append(node('strong', providerTexts.displayTitle(textSource(provider), resolved.resource, resolved.title)), node('p', entryDetails(picker!, resolved)));
          preview.append(button(say({ kind: 'editLink' }), () => { discovery.editLink(); if (discovery.link && !discovery.linkEntry()) input.focus(); }));
        }
      }
      // A failure reads as Android's (catalogFailureExplanation), the local
      // import's included.
      feedback.textContent = link.saving ? say({ kind: 'savingStream' }) : link.loading ? say({ kind: 'resolvingStream' }) : discovery.linkFeedback() || linkNotice(resolved);
      input.disabled = link.loading || link.saving || !!resolved;
      // As Android's: a resolved link waits only for a duplicate or the limit,
      // and a refused lookup for the provider's retry time.
      const wait = (link.failure?.retryAtMs ?? 0) - Date.now();
      if (wait > 0) setTimeout(view, Math.min(wait, 1000));
      submit.disabled = link.loading || link.saving || wait > 0 || !!resolved && !!linkNotice(resolved);
      cancel.disabled = link.saving;
    };
    const submit = button(say({ kind: 'add' }), () => {
      // Android's Add by link rule (the model's): the trimmed input, refused
      // when empty or holding a control or format character.
      if (discovery.linkEntry()) discovery.addLink(); else discovery.resolveLink(linkInput(input.value));
    });
    const cancel = button(say({ kind: 'cancel' }), () => { if (!discovery.link?.saving) dialog.close(); });
    if (!discovery.openLink(view)) return;
    openDialog(say({ kind: 'addByLink' })); open = true;
    const lifetime = new AbortController();
    const closed = () => {
      if (!open) { lifetime.abort(); return; }
      // As Android's, the dialog stays while the stream is saved.
      if (discovery.link?.saving) {
        dialog.addEventListener('close', closed, { once: true });
        openDialog(say({ kind: 'addByLink' })); content.append(field, preview, feedback, actions); return;
      }
      open = false; lifetime.abort(); discovery.dismissLink();
    };
    dialog.addEventListener('close', closed, { once: true });
    dialog.addEventListener('cancel', event => { if (discovery.link?.saving) event.preventDefault(); }, { signal: lifetime.signal });
    input.onkeydown = event => { if (event.key === 'Enter') { event.preventDefault(); if (!submit.disabled) submit.click(); } };
    feedback.setAttribute('role', 'status'); actions.append(cancel, submit); content.append(field, preview, feedback, actions); view(); input.focus();
  };
  const focusKey = (control: HTMLElement, key: string) => { control.dataset.focus = key; return control; };
  // A saved collection's Episodes page (Android's CollectionEpisodesPage):
  // newest first, with the same A/B controls as configured items. Choosing
  // assigns that exact episode under the collection item; nothing is added
  // to the configured list.
  const renderEpisodes = (list: HTMLElement, setup: AppConfig, provider: AppProvider, stream: AppStream) => {
    const source = configuredSources(setup).find(item => item.instanceId === provider.id && item.id === stream.id)!;
    const state = episodes!.state(source), page = node('section', undefined, 'episodes-page');
    episodesRendered = source;
    page.setAttribute('aria-label', sayPicker({ kind: 'episodesPage' }));
    if (!state.loaded && !state.loading) queueMicrotask(() => {
      const current = episodes!.state(source);
      if (screen === `episodes/${provider.id}/${stream.id}` && !current.loaded && !current.loading) episodes!.load(source, false);
    });
    const heading = node('div', undefined, 'episodes-heading'), copy = node('div', undefined, 'source-copy');
    const title = node('h2', pickerStreamTitle(provider, stream)), within = configuredText(provider, stream);
    copy.append(title, node('small', sayPicker({ kind: 'episodeSubtitle', provider: inlineName(provider) })));
    heading.append(focusKey(button(sayPicker({ kind: 'back' }), back), 'episodes-back'), copy); page.append(heading);
    if (state.groups.length) {
      const tabs = node('div', undefined, 'episode-groups'); tabs.setAttribute('role', 'tablist'); tabs.setAttribute('aria-label', sayPicker({ kind: 'episodeGroups' }));
      for (const group of state.groups) {
        const tab = focusKey(button(providerTexts.display(group.title, within), () => episodes!.selectGroup(source, group.id)), 'episodes-group:' + group.id);
        tab.setAttribute('role', 'tab'); tab.setAttribute('aria-selected', String(group.id === state.group)); tabs.append(tab);
      }
      page.append(tabs);
    }
    const choice = { itemId: stream.id, instanceId: provider.id };
    state.entries.forEach((entry, index) => {
      const row = node('div', undefined, 'source-row'), text = node('div', undefined, 'source-copy');
      const shownTitle = providerTexts.displayTitle(within, entry.resource, entry.title);
      text.append(node('span', shownTitle));
      const length = entry.durationSeconds !== undefined ? formatCatalogDuration(picker!, entry.durationSeconds) : undefined;
      if (length !== undefined) text.append(node('small', length));
      row.append(text);
      const episode: AppEpisodeChoice = { collection: structuredClone(stream.resource), episode: structuredClone(entry.resource), title: entry.title };
      // A child Tachiai cannot play is listed without A/B controls.
      if (validEpisodeChoice(episode, provider.service)) for (const side of ['A', 'B'] as const) {
        const label = node('label'), checkbox = node('input'); checkbox.type = 'checkbox';
        checkbox.setAttribute('aria-label', sayPicker({ kind: 'assign', title: shownTitle, feed: side }));
        const assigned = setup.assignments[side];
        // Identity only: a provider retitle keeps the row checked.
        checkbox.checked = assigned?.itemId === stream.id && assigned.instanceId === provider.id && sameEpisode(assigned.episode, episode);
        focusKey(checkbox, `episode:${side}:${index === state.entries.length - 1 ? 'last' : entry.resource.kind + '|' + entry.resource.identity}`);
        checkbox.onchange = () => { const checked = checkbox.checked; chooseAssignments(pickerAssignEpisode(provider.service, side, choice, episode, checked)); };
        label.append(checkbox); row.append(label);
      }
      page.append(row);
    });
    // The status while loading (the desktop app's ABEMA account check, #966),
    // the failure and the empty notice are the shared core's (#991).
    for (const line of picker!.collectionEpisodesLines(state.loading, state.loaded, !state.entries.length, state.status ?? null, state.failure ?? null))
      page.append(node('p', renderText(line)));
    // The footer button, by the shared core's rule (#991), as on Android.
    const footer = picker!.collectionEpisodesFooter(state.loading, !!state.failure, state.more, state.entries.length > 0);
    if (footer) {
      // One button whose action follows the state; clicks while loading are ignored.
      page.append(focusKey(button(renderText(picker!.collectionEpisodesFooterText(footer)),
        () => { if (footer === 'retry' || footer === 'more') episodes!.load(source, footer === 'more'); }), 'episodes-footer'));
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
      header.append(copy, node('div', !setupReady() ? '' : provider.routes.length ? routeLabel(provider.routes[0]) : say({ kind: 'routeChoiceRequired' }), 'group-description'));
      for (const side of ['A', 'B'] as const) {
        // A shown feed always names an existing stream (pickerSetup).
        const selected = setup.assignments[side]?.instanceId === provider.id;
        const indicator = node('div', undefined, 'slot-heading');
        indicator.setAttribute('aria-label', sayPicker({ kind: selected ? 'feedSelected' : 'feedNotSelected', provider: inlineName(provider), feed: side }));
        if (selected) indicator.append(node('span', sayPicker({ kind: 'feedSelectedMark' }), 'selected-slot'));
        header.append(indicator);
      }
      group.append(header);
      if (!provider.streams.length) group.append(node('p', sayPicker({ kind: 'noConfiguredStreams' }), 'muted'));
      for (const stream of provider.streams) {
        const row = node('div', undefined, 'source-row'), title = node('div', undefined, 'source-copy'); title.append(node('span', pickerStreamTitle(provider, stream)));
        // The row's lines are the shared core's (#991), as Android's: a
        // listed collection's chosen episodes or the request to choose one,
        // another collection's request to choose a stream in Providers, a
        // Twitch channel's live status checked now (#1223), or else known
        // availability.
        const chosen = (['A', 'B'] as const).flatMap(side => {
          const assigned = setup.assignments[side], episode = assigned?.itemId === stream.id && assigned.instanceId === provider.id ? assigned.episode : undefined;
          return episode ? [{ feed: side, title: providerTexts.displayTitle(configuredText(provider, stream), episode.episode, episode.title) }] : [];
        });
        const shown = picker!.pickerStreamRow(pickerKey(provider.service, stream.resource), !!episodes, chosen,
          live.status(provider.id, stream.id) ?? null, stream.availability.toLowerCase() as StreamAvailability);
        for (const line of shown.lines) title.append(node('small', renderText(line), shown.episodes ? 'single-line' : undefined));
        row.append(title);
        if (shown.episodes) {
          row.classList.add('with-episodes');
          const episodesLabel = sayPicker({ kind: 'episodes' });
          row.append(focusKey(button(episodesLabel, () => { void navigate(`episodes/${provider.id}/${stream.id}`); }, episodesLabel, 'text-button'),
            `episodes:${provider.id}/${stream.id}`));
        }
        for (const side of ['A', 'B'] as const) {
          const label = node('label'), checkbox = node('input'); checkbox.type = 'checkbox';
          // Named by the title as shown (Android's shownTitle).
          const shown = pickerStreamTitle(provider, stream);
          checkbox.setAttribute('aria-label', sayPicker(isDefaultProvider(provider) ? { kind: 'assign', title: shown, feed: side } :
            { kind: 'assignUsing', title: shown, provider: inlineName(provider), feed: side }));
          checkbox.checked = setup.assignments[side]?.itemId === stream.id && setup.assignments[side]?.instanceId === provider.id;
          checkbox.onchange = () => { const checked = checkbox.checked; chooseAssignments(pickerAssign(side, { itemId: stream.id, instanceId: provider.id }, checked)); };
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
    // Android's lines while the setup is read and once it could not be.
    if (!config) { if (picker) container.append(node('p', say({ kind: setupFailed ? 'providerSetupUnreadable' : 'readingProviderSetup' }))); return; }
    if (!config.providers.length) container.append(node('p', say({ kind: 'noProviders' })));
    const list = node('div'), ids = config.providers.map(provider => provider.id);
    const reorder = (next: string[]) => { void perform(edit => edit.reorderProviders(next)); };
    for (const provider of config.providers) {
      const row = node('div', undefined, 'settings-row'); row.dataset.id = provider.id;
      const open = button('', () => { void navigate(`provider/${provider.id}`); }, say({ kind: 'configureProvider', name: inlineName(provider) }), 'row-open');
      // The first route's title, as Android's ProviderSetup.title.
      open.append(node('strong', inlineName(provider)), node('small', provider.routes.length ? routeLabel(provider.routes[0]) : say({ kind: 'routeChoiceRequired' })));
      row.append(reorderHandle(say({ kind: 'reorderProvider', name: inlineName(provider) }), ids, provider.id, list, reorder), open,
        menuButton(say({ kind: 'providerActions', name: inlineName(provider) }), [
        { text: say({ kind: 'deleteEllipsis' }), disabled: busy(), run: () => removeConfirmation(say({ kind: 'deleteProvider', name: providerName(provider) }),
          say({ kind: 'deleteProviderDetail' }),
          edit => edit.removeProvider(provider.id), () => { if (provider.service === 'abema') void abemaAccounts?.remove(provider.id); }) },
      ])); list.append(row);
    }
    container.append(list); const actions = node('div', undefined, 'button-stack');
    for (const service of ['abema', 'twitch'] as const) {
      const add = button(say({ kind: 'addInstance', service: serviceTitle(service) }), () => { void perform(edit => edit.createProvider(service)); }); add.disabled = busy() || config.providers.length >= appLimits().providers; actions.append(add);
    }
    actions.append(button(say({ kind: 'routesImportSetup' }), () => { void navigate('routes'); })); container.append(actions);
  };
  // Fills the provider's account section (Android's AbemaAccountConnectionScreen).
  // Answers whether the account is still opening (its first check renews the
  // saved grant), when provider details show Android's lines from before its
  // account section opens instead of the section and streams.
  const renderAbemaAccount = (container: HTMLElement, provider: AppProvider, bridge: DesktopAbemaAccounts, core: PickerCore): boolean => {
    const observed = bridge.observe(provider.id);
    const state: AbemaAccountView = observed && observed !== 'failed' ? observed : { status: observed ? abemaUnopenedStatus(core, provider.id) : 'MISSING',
      progress: observed ? 'IDLE' : 'READING', busy: false, connected: false, saved: false, expired: false, canForget: false, canCancel: false,
      myList: observed ? 'NOT_VERIFIED' : 'CHECKING', history: observed ? 'NOT_VERIFIED' : 'CHECKING', canContinue: false, returns: 0 };
    // The account uses this instance's route, so it needs one.
    const ready = observed !== undefined && observed !== 'failed' && provider.routes.length > 0, enabled = !busy();
    // Android validates the saved account each time this section opens and
    // each time the accounts return to the foreground (the page shown again
    // or a sign-in window closed, which main counts), unless a sign-in is in
    // progress or Forget runs (the core's rule, #1245, #1249).
    const visit = `${navigationVersion}/${provider.id}/${state.returns}`;
    if (ready && abemaVisit !== visit && (!state.busy && state.progress === 'IDLE' || state.canCancel)) {
      abemaVisit = visit; if (abemaChecksOnForeground(core, state)) void bridge.load(provider.id);
    }
    // Android's Finish connection dialog, while main offers it for this
    // sign-in (#1249); it closes once the offer ends.
    const offered = ready && state.canCancel && state.canContinue;
    if (offered && abemaFinishFor !== provider.id && !dialog.open) {
      const text = abemaFinishDialog(core, state), id = provider.id;
      openDialog(text.title, text.detail); content.append(node('p', text.instructions));
      abemaFinishFor = id;
      const lifetime = new AbortController();
      dialog.addEventListener('close', () => { lifetime.abort(); if (abemaFinishFor === id) abemaFinishFor = undefined; }, { once: true });
      // Back (Escape) cancels, as Android's dialog dismissal does; outside clicks do nothing.
      dialog.addEventListener('cancel', event => { event.preventDefault(); dialog.close(); void bridge.cancel(id); }, { signal: lifetime.signal });
      const actions = node('div', undefined, 'dialog-actions');
      actions.append(button(text.cancel, () => { dialog.close(); void bridge.cancel(id); }),
        button(text.finish, () => { dialog.close(); void bridge.finish(id); }));
      content.append(actions);
    } else if (!offered && abemaFinishFor === provider.id && dialog.open) dialog.close();
    if (ready && abemaAccountOpening(state)) {
      const [pending] = abemaOpeningLines(core);
      container.replaceChildren(node('p', pending)); return true;
    }
    // A sign-in in progress shows Cancel after half a second, as on Android:
    // the core's controls (#1494).
    let pendingStarted = false;
    if (!state.canCancel) abemaPendingSince.delete(provider.id);
    else if (!abemaPendingSince.has(provider.id)) { abemaPendingSince.set(provider.id, Date.now()); pendingStarted = true; }
    const controls = abemaAccountControls(core, state, ready, enabled, Date.now() - (abemaPendingSince.get(provider.id) ?? Date.now()));
    if (pendingStarted && controls.pendingRevealMs !== null && controls.pendingRevealMs !== undefined) setTimeout(render, controls.pendingRevealMs);
    const showPending = controls.showCancel, idleActions = controls.actionsEnabled, canForget = controls.forgetEnabled;
    const help = abemaAccountHelp(core, state);
    const heading = node('div', undefined, 'section-heading');
    const helpAction = button('ⓘ', () => {
      openDialog(say({ kind: 'abemaAccount' }));
      for (const paragraph of help.split('\n').filter(Boolean)) content.append(node('p', paragraph));
      const actions = node('div', undefined, 'dialog-actions'); actions.append(button(say({ kind: 'close' }), () => dialog.close())); content.append(actions);
    }, say({ kind: 'infoAbout', title: say({ kind: 'abemaAccount' }) }), 'icon-button');
    const menu = menuButton(say({ kind: 'abemaAccountActions' }), [
      { text: say({ kind: 'signInAgain' }), disabled: !idleActions, run: () => { void bridge.signInAgain(provider.id); } },
      { text: say({ kind: 'checkConnection' }), disabled: !idleActions, run: () => { void bridge.check(provider.id); } },
      { text: say({ kind: 'forgetAccountEllipsis' }), disabled: !canForget, run: () => {
        openDialog(say({ kind: 'forgetAbemaAccount' }), say({ kind: 'forgetAbemaAccountDetail' }));
        const actions = node('div', undefined, 'dialog-actions');
        const confirm = button(say({ kind: 'forgetAccount' }), () => { dialog.close(); void bridge.forget(provider.id); }); confirm.disabled = !canForget;
        actions.append(button(say({ kind: 'cancel' }), () => dialog.close()), confirm); content.append(actions);
      } },
    ]);
    menu.querySelector('button')!.disabled = !controls.menuEnabled;
    heading.append(node('h2', say({ kind: 'abemaAccount' })), menu, helpAction);
    const row = node('div', undefined, 'settings-row'), status = node('span', abemaCompactStatus(core, state, ready), 'row-copy');
    status.setAttribute('role', 'status'); row.append(status);
    if (showPending) { const progress = node('span', undefined, 'account-progress'); progress.setAttribute('aria-hidden', 'true'); row.append(progress); }
    const main = button(say(controls.mainLine), () => {
      if (showPending) void bridge.cancel(provider.id); else void bridge.connect(provider.id);
    });
    main.disabled = !controls.mainEnabled;
    row.append(main); container.replaceChildren(heading, row);
    return false;
  };
  // A provider's Provider text and Source language sections (Android's
  // ProviderTextSettings and ProviderSourceLanguageSettings), after its
  // routes. Desktop only: the web app in a browser has no translator (UX-044).
  // Text in video comes with its own slice (#950).
  const renderProviderText = (container: HTMLElement, provider: AppProvider) => {
    if (!providerTexts.offered || !picker) return;
    const t = (line: TranslationSettingsLine) => providerTexts.text(line), enabled = !busy();
    const on = providerTexts.providerText(provider.id), language = providerTexts.sourceLanguage(provider.service, provider.id);
    const fallback = providerTexts.defaultSourceLanguage(provider.service), label = (tag: string) => t({ kind: 'sourceLanguageChoice', tag, default: tag === fallback });
    const text = section(t({ kind: 'providerText' }), t({ kind: 'providerTextHelp' }));
    const row = node('label', undefined, 'settings-row'), toggle = node('input'); focusKey(toggle, 'provider-text:' + provider.id);
    toggle.type = 'checkbox'; toggle.checked = on; toggle.disabled = !enabled;
    toggle.onchange = () => providerTexts.setProviderText(provider.id, toggle.checked);
    row.append(toggle, node('span', t({ kind: 'translateProviderText' }), 'row-copy'));
    const status = node('p', t({ kind: 'providerTextStatus', on, targetKnown: providerTexts.target !== null,
      availability: on ? providerTexts.availability : { kind: 'idle' } }), 'muted');
    status.setAttribute('role', 'status'); text.value.append(row, status);
    if (providerTexts.saveFailed) text.value.append(node('p', t({ kind: 'saveFailed' }), 'name-invalid'));
    const source = section(t({ kind: 'sourceLanguage' }), t({ kind: 'sourceLanguageHelp' }));
    if (!on && !providerTexts.frameText(provider.id)) {
      const off = node('span', t({ kind: 'translationOff' }), 'section-status'); off.setAttribute('role', 'status');
      source.heading.insertBefore(off, source.heading.lastElementChild);
    }
    // Android's outlined button with the current choice, opening the choices
    // with a radio mark on the chosen one.
    const anchor = node('div', undefined, 'menu-anchor source-language'), menu = node('div', undefined, 'app-menu'); menu.hidden = true; menu.setAttribute('role', 'menu');
    const trigger = button('', () => {
      const show = menu.hidden; closeMenus(); menu.hidden = !show; trigger.setAttribute('aria-expanded', String(show));
    }, t({ kind: 'sourceLanguageButton', tag: language, default: language === fallback }), 'source-language-button');
    focusKey(trigger, 'source-language:' + provider.id);
    trigger.append(node('span', label(language)), node('span', '▾')); trigger.setAttribute('aria-expanded', 'false'); trigger.disabled = !enabled;
    for (const tag of providerTexts.choices()) {
      const item = button('', () => { closeMenus(); providerTexts.setSourceLanguage(provider.id, tag); }, label(tag));
      const mark = node('input'); mark.type = 'radio'; mark.checked = tag === language; mark.tabIndex = -1; mark.setAttribute('aria-hidden', 'true');
      item.setAttribute('role', 'menuitemradio'); item.setAttribute('aria-checked', String(tag === language)); item.append(mark, node('span', label(tag)));
      menu.append(item);
    }
    anchor.append(trigger, menu); source.value.append(anchor);
    container.append(text.value, source.value);
    // While the switch is on with a fixed language, its model is fetched.
    const prepared = `${on}|${language}|${providerTexts.target}`;
    if (preparedText.get(provider.id) !== prepared) { preparedText.set(provider.id, prepared); if (on) providerTexts.prepare(language); }
  };
  // Android's provider details (ManageStreamsActivity with its header):
  // Connection, the account, then Configured streams and Find streams.
  const renderProvider = (container: HTMLElement, provider: AppProvider) => {
    const connection = section(say({ kind: 'connection' }), say({ kind: 'connectionHelp' }));
    // The route startup status, on the heading's single line.
    const status = node('span', accounts?.connectionStatus?.(provider) ??
      (provider.routes.length ? renderText(picker!.routeStartupStatusText({ kind: 'waitingForRoute' })) : say({ kind: 'chooseRoute' })), 'section-status');
    status.setAttribute('role', 'status'); connection.heading.insertBefore(status, connection.heading.lastElementChild);
    const list = node('div'), ids = [...provider.routes];
    const reorder = (next: string[]) => savePreference(edit => {
      const current = edit.current.providers.find(item => item.id === provider.id);
      if (!current || next.length !== current.routes.length || next.some(id => !current.routes.includes(id))) throw Error('Routes changed');
      edit.setRoutes(provider.id, next);
    });
    // Android's line under the heading while the name draft is invalid.
    if (nameDraft?.id === provider.id && !nameDraft.valid) container.append(node('p', say({ kind: 'fixInvalidName' }), 'name-invalid'));
    if (!ids.length) list.append(node('p', say({ kind: 'chooseRouteLine' })));
    ids.forEach((route, index) => {
      const row = node('div', undefined, 'settings-row'); row.dataset.id = route;
      const remove = button('', () => { if (!busy()) savePreference(edit => { const current = edit.current.providers.find(item => item.id === provider.id); if (!current) throw Error('Provider unavailable'); edit.setRoutes(provider.id, current.routes.filter(item => item !== route)); }); }, say({ kind: 'removeRoute', route: routeLabel(route) }), 'icon-button');
      remove.append(icon(CLOSE)); remove.disabled = busy();
      // A saved route that no longer exists asks to be removed or restored.
      const copy = node('div', undefined, 'row-copy'); copy.append(node('span', say({ kind: 'numberedRoute', index, route: routeLabel(route) })));
      if (route !== 'system' && !routes.summaries().some(item => item.id === route)) copy.append(node('small', say({ kind: 'profileUnavailable' }), 'route-missing'));
      row.append(reorderHandle(say({ kind: 'reorderRoute', route: routeLabel(route) }), ids, route, list, reorder), copy, remove);
      list.append(row);
    }); connection.value.append(list);
    // Android's Add route menu: System network, then saved routes, without
    // those already added.
    const addRoute = menuButton(say({ kind: 'addServiceRoute', service: serviceTitle(provider.service) }), [
      ...[{ id: 'system', name: say({ kind: 'systemNetwork' }) }, ...routes.summaries()].filter(route => !provider.routes.includes(route.id)).map(route => ({ text: route.name,
        label: say({ kind: 'addRouteNamed', route: route.name }),
        disabled: busy() || provider.routes.length >= appLimits().routes, run: () => savePreference(edit => {
          const current = edit.current.providers.find(item => item.id === provider.id); if (!current) throw Error('Provider unavailable'); edit.setRoutes(provider.id, [...current.routes, route.id]);
        }) })),
      { text: say({ kind: 'setupImportRoutes' }), run: () => { void navigate('routes'); } },
    ]);
    const addTrigger = addRoute.querySelector('button')!; addTrigger.textContent = say({ kind: 'addRoute' }); addTrigger.classList.remove('icon-button'); addTrigger.classList.add('add-route');
    addRoute.querySelector('.app-menu')!.lastElementChild!.classList.add('menu-divided'); connection.value.append(addRoute);
    container.append(connection.value);
    renderProviderText(container, provider);
    // Without a route there is no account owner, stream list or discovery
    // (Android's "Choose a route to use this provider.").
    if (!provider.routes.length) {
      discovery.leave();
      container.append(node('p', renderText(picker!.accountActionsPendingText(false))), node('p', say({ kind: 'chooseRouteToUse' })),
        button(say({ kind: 'retry' }), () => { void read(); }));
      return;
    }
    const account = section(say({ kind: provider.service === 'twitch' ? 'twitchAccount' : 'abemaAccount' }), provider.service === 'twitch' ? say({ kind: 'twitchAccountHelp' }) : sayShell('abemaAccountHelp'));
    const accountState = accounts?.observe(provider);
    // The setup is read only once the core has loaded, so it is here.
    if (provider.service === 'abema' && abemaAccounts && picker) {
      if (renderAbemaAccount(account.value, provider, abemaAccounts, picker)) {
        // Android's provider details before the account section opens: the
        // pending actions in its place, then the renewal instead of the streams.
        const line = node('p', abemaOpeningLines(picker)[1]); line.setAttribute('role', 'status');
        account.value.classList.remove('settings-section'); container.append(account.value, line); return;
      }
    } else if (accountState && accounts) {
      const status = node('p', accountState.status); status.setAttribute('role', 'status'); account.value.append(status);
      const actions = node('div', undefined, 'account-actions');
      const run = (action: () => Promise<void>) => { void action().catch(() => { error = sayShell('accountActionFailed'); notice(); }); };
      // Keyboard focus moves to Cancel with the activation, as remote focus does on Android.
      const connect = button(say({ kind: accountState.saved ? 'reconnectTwitch' : 'connectTwitch' }), () => {
        twitchReveal = { id: provider.id, focus: connect.matches(':focus-visible') }; run(() => accounts.connect(provider));
      });
      // The shared core's enabled actions, as Android enables them (#1491).
      const controls = accountState.controls ?? { connect: false, validate: false, forget: false, cancel: false };
      connect.disabled = busy() || !controls.connect;
      const validate = button(say({ kind: 'validateAccount' }), () => run(() => accounts.validate(provider))); validate.disabled = busy() || !controls.validate;
      const forget = button(say({ kind: 'forgetAccount' }), () => run(() => accounts.forget(provider))); forget.disabled = busy() || !controls.forget;
      const cancel = button(say({ kind: 'cancel' }), () => accounts.cancel(provider)); cancel.disabled = !controls.cancel;
      actions.append(connect, validate, forget, cancel); account.value.append(actions);
      if (accountState.challenge) {
        const challenge = accountState.challenge, canvas = node('canvas'); canvas.setAttribute('role', 'img'); canvas.setAttribute('aria-label', say({ kind: 'twitchActivationQr' })); canvas.className = 'activation-qr';
        const link = node('a', say({ kind: 'openTwitchActivation' })); link.href = challenge.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
        const code = node('p', say({ kind: 'activationCode', code: challenge.code }));
        // Android's line above the QR, or in its place when it cannot be made.
        const help = node('p', say({ kind: 'twitchActivationQrHelp' }));
        // The reveal waits for a QR still shown: a later render replaces this one.
        const reveal = twitchReveal?.id === provider.id ? twitchReveal : undefined;
        void toCanvas(canvas, challenge.url, { width: 256, margin: challenge.qr.margin, errorCorrectionLevel: challenge.qr.errorCorrection }).catch(() => {
          canvas.hidden = true; help.textContent = say({ kind: 'twitchActivationQrUnavailable' });
        }).finally(() => {
          // Once the QR has its size: show the whole activation when it fits,
          // otherwise the code and then the QR itself.
          if (!reveal || !canvas.isConnected || twitchReveal !== reveal) return;
          twitchReveal = undefined;
          if (reveal.focus) cancel.focus({ preventScroll: true });
          for (const target of [link, code, canvas]) target.scrollIntoView({ block: 'nearest' });
        });
        account.value.append(help, canvas, code, link);
      }
      // Below the actions and activation, as on Android: the sign-in's
      // progress line, then the last action's message (#1244).
      if (accountState.progress) account.value.append(node('p', accountState.progress));
      if (accountState.message) account.value.append(node('p', accountState.message));
    } else {
      const accountRow = node('div', undefined, 'settings-row'), connect = button(say({ kind: provider.service === 'abema' ? 'connectByEmail' : 'connectTwitch' }), () => {}); connect.disabled = true;
      accountRow.append(node('span', sayShell('notConnected'), 'row-copy'), connect); account.value.append(accountRow, node('p', sayShell('accountsUnavailable'), 'muted'));
    }
    // Configured streams wait while Find streams reads or saves, as on Android.
    const streamsBusy = () => busy() || discovery.pending;
    // The Find streams session follows this instance, with or without accounts.
    discovery.sync(provider);
    const capabilities = discovery.capabilities(provider) ?? accounts?.catalog?.(provider), refreshAccess = discovery.access(provider);
    const refreshHelp = accounts ? discovery.refreshHelp(provider) : picker && metadataRefreshExplanation(picker, refreshAccess);
    const streams = section(say({ kind: 'configuredStreams' }), say({ kind: 'configuredStreamsHelp' }) +
      (refreshHelp ? '\n\n' + refreshHelp : '') + '\n\n' + say({ kind: 'streamLimitHelp', max: appLimits().streams }) + '\n\n' + say(CATALOG_NOTICE[provider.service]));
    // Add link, with Android's link icon, where the provider looks up links.
    if (capabilities?.lookup !== false) {
      const addLabel = say({ kind: 'addLink' });
      const add = button('', () => addLink(provider), addLabel, 'text-button compact-action'); add.append(icon(LINK, 18), node('span', addLabel));
      // Open at the stream limit too, as on Android: the dialog names it.
      // It waits for the session's capabilities.
      add.disabled = streamsBusy() || !discovery.linkReady; streams.heading.insertBefore(add, streams.heading.lastElementChild);
    }
    const streamList = node('div'), streamIds = provider.streams.map(stream => stream.id);
    const reorderStreams = (next: string[]) => { if (accounts && discovery.active) discovery.reorder(next); else void saveStreams(edit => edit.reorderStreams(provider.id, next)); };
    if (!provider.streams.length) streamList.append(node('p', say({ kind: 'noConfiguredStreams' })));
    for (const stream of provider.streams) {
      const row = node('div', undefined, 'settings-row configured-row'); row.dataset.id = stream.id;
      const shown = providerTexts.displayTitle(textSource(provider), stream.resource, streamTitle(picker!, stream, provider.service)),
        children = discovery.childrenOf(provider, stream.resource);
      // A browsable item's title and details are one target, its subtitle naming the action.
      const copy = children ? node('button', undefined, 'row-copy') : node('div', undefined, 'row-copy');
      // A saved real replay length shows in place of the listed one (#713).
      copy.append(node('span', shown), node('small', entryDetails(picker!, shownStream(stream), children?.label)));
      if (children && copy instanceof HTMLButtonElement) {
        copy.type = 'button'; copy.setAttribute('aria-label', say({ kind: 'actionFor', action: children.label, title: shown })); copy.disabled = streamsBusy();
        copy.onclick = () => discovery.children(stream.resource);
      }
      const refresh = button('', () => { if (!streamsBusy()) discovery.refresh(provider, stream); }, say({ kind: 'refreshMetadata', title: stream.title }), 'icon-button');
      refresh.append(icon(REFRESH));
      refresh.disabled = streamsBusy() || !accounts?.refresh || refreshAccess !== 'AVAILABLE';
      const remove = button('', () => removeConfirmation(say({ kind: 'removeStreamQuestion' }), say({ kind: 'removeStreamDetail', title: shown }), edit => {
        if (!edit.current.providers.find(item => item.id === provider.id)?.streams.some(item => item.id === stream.id)) throw Error('Stream unavailable');
        edit.removeStream(provider.id, stream.id);
      }, undefined, { text: say({ kind: 'remove' }), label: say({ kind: 'confirmRemove', title: shown }),
        save: update => accounts && discovery.active ? Promise.resolve(discovery.remove(stream.id)) : saveStreams(update) }),
        say({ kind: 'removeStream', title: stream.title }), 'icon-button');
      remove.append(icon(CLOSE)); remove.disabled = streamsBusy();
      const handle = reorderHandle(say({ kind: 'reorderStream', title: stream.title }), streamIds, stream.id, streamList, reorderStreams,
        { earlier: say({ kind: 'moveStreamEarlier', title: stream.title }), later: say({ kind: 'moveStreamLater', title: stream.title }) });
      if (streamsBusy()) handle.querySelector('button')!.disabled = true;
      row.append(handle, copy, refresh, remove); streamList.append(row);
    }
    streams.value.append(streamList);
    // As on Android, the help names each list this instance cannot access and why.
    const find = section(say({ kind: 'findStreams' }), say({ kind: 'findStreamsHelp' }) + discovery.accessHelp(provider));
    if (accounts) discovery.render(find.value, provider);
    else find.value.append(node('p', sayShell('discoveryUnavailable'), 'muted'));
    container.append(account.value, streams.value, find.value);
  };
  // Open-source licenses (#879): Tachiai's own license, where the source is,
  // and every notice file this build ships. Entries open their full text.
  const sayLicenses = (line: LicensesLine) => renderText(picker!.licensesText(line));
  const ownLicenses = () => picker!.licenseSource().own;
  const licenseLabel = (path: string) => picker!.licenseLabel(path);
  // The opened notice keeps the label it was listed under, as Android's.
  let openLicense: { path: string; label: string } | undefined;
  const licenseEntry = (path: string, label: string) => button(label, () => { openLicense = { path, label }; void navigate(`licenses/${encodeURIComponent(path)}`); }, undefined, 'license-entry');
  const awaitLicenses = (container: HTMLElement, show: (value: { groups: LicenseGroup[]; source?: string }) => void) => {
    const version = navigationVersion; licenses ??= loadLicenses(); const pending = licenses;
    container.append(node('p', sayLicenses({ kind: 'loading' }), 'muted'));
    void pending.then(value => { if (version === navigationVersion) { container.replaceChildren(); show(value); } }, () => {
      if (pending === licenses) licenses = undefined;
      if (version === navigationVersion) container.replaceChildren(node('p', sayLicenses({ kind: 'noticesUnreadable' }), 'muted'));
    });
  };
  const renderLicenses = (container: HTMLElement) => {
    const own = node('section', undefined, 'settings-section'); own.append(node('h2', sayLicenses({ kind: 'tachiai' })), node('p', sayLicenses({ kind: 'tachiaiLicensed' })));
    for (const path of ownLicenses()) own.append(licenseEntry(path, licenseLabel(path)));
    const source = node('section', undefined, 'settings-section'), sourceBody = node('div');
    source.append(node('h2', sayLicenses({ kind: 'sourceCode' })), sourceBody);
    const notices = node('section', undefined, 'settings-section'), noticeBody = node('div');
    notices.append(node('h2', sayLicenses({ kind: 'thirdPartyNotices' })), noticeBody);
    container.append(own, source, notices);
    awaitLicenses(noticeBody, ({ groups, source }) => {
      sourceBody.append(node('p', sayLicenses({ kind: 'sourceCodeAt', url: picker!.licenseSource().url })));
      if (source !== undefined) sourceBody.append(node('p', sayLicenses({ kind: 'correspondingSource', url: source })));
      for (const group of groups) {
        noticeBody.append(node('h3', group.name));
        for (const file of group.files) noticeBody.append(licenseEntry(file.path, file.label));
      }
    });
  };
  const renderLicense = (container: HTMLElement, path: string) => {
    const body = node('div'); container.append(body);
    awaitLicenses(body, ({ groups }) => {
      if (!ownLicenses().includes(path) && !groups.some(group => group.files.some(file => file.path === path))) { body.append(node('p', sayLicenses({ kind: 'noticeNotShipped' }), 'muted')); return; }
      const version = navigationVersion, text = node('pre', undefined, 'license-text'); text.textContent = sayLicenses({ kind: 'loading' }); body.append(text);
      void fetch(licenseUrl(path), { cache: 'no-cache' }).then(response => { if (!response.ok) throw Error('Unavailable'); return response.arrayBuffer(); })
        .then(bytes => { if (version === navigationVersion) text.textContent = new TextDecoder().decode(bytes); },
          () => { if (version === navigationVersion) text.textContent = sayLicenses({ kind: 'noticeUnreadable' }); });
    });
  };
  // Android's "Stop playback?" while Watch still starts (#772); Keep watching
  // is focused and dismissing the dialog keeps it starting. Its Stop leaves
  // the core's line for a user's Stop, which is none (#1496), as Android's
  // stopToPicker; a start it ended keeps that when it settles.
  const stopStarting = (line = '') => {
    starting?.abort(); starting = undefined; backgroundLine = undefined; playMessage = line;
    if (stopDialog && dialog.open) dialog.close(); render();
  };
  const confirmStop = () => {
    if (!starting || dialog.open) return;
    const flow = {}; stopDialog = flow;
    // A close event can arrive after the dialog was opened again; only its own close ends this flow.
    const closed = () => { if (dialog.open) return; dialog.removeEventListener('close', closed); if (stopDialog === flow) stopDialog = undefined; };
    dialog.addEventListener('close', closed);
    openDialog(sayPicker({ kind: 'stopPlayback' }), sayPicker({ kind: 'stopPlaybackDetail' }));
    const actions = node('div', undefined, 'dialog-actions'), keep = button(sayPicker({ kind: 'keepWatching' }), () => dialog.close());
    actions.append(keep, button(sayPicker({ kind: 'stop' }), () => { dialog.close(); stopStarting(stoppedLine()); })); content.append(actions); keep.focus();
  };
  // Android's "Playback recovery required" (showRecoveryDialog): Ignore keeps
  // playback blocked; Restart starts the app again with its saved setup.
  const showRecovery = (explicit: boolean) => {
    const raised = recovery();
    if (!raised || restarting || !explicit && recoveryAcknowledged || recoveryDialog || dialog.open) return;
    const flow = {}; recoveryDialog = flow;
    const closed = () => {
      if (dialog.open) return; dialog.removeEventListener('close', closed);
      if (recoveryDialog === flow) { recoveryDialog = undefined; if (!restarting) recoveryAcknowledged = true; render(); }
    };
    dialog.addEventListener('close', closed);
    openDialog(sayPicker({ kind: 'recoveryRequired' }), renderText(picker!.pickerRecoveryBody(raised.message, raised.code, restartFailed)));
    const actions = node('div', undefined, 'dialog-actions');
    actions.append(button(sayPicker({ kind: 'ignore' }), () => dialog.close()), button(say({ kind: 'restart' }), () => {
      restarting = true;
      // Once this dialog has closed, so a failure can show it again.
      dialog.addEventListener('close', () => {
        const relaunch = desktopAppRestart();
        // A browser reloads the page: saved setup and A/B choices are kept.
        if (!relaunch) { location.reload(); return; }
        void relaunch().then(ok => {
          if (ok) return;
          restarting = false; restartFailed = true; showRecovery(true);
        });
      }, { once: true });
      dialog.close();
    })); content.append(actions);
  };
  const render = () => {
    episodesRendered = undefined;
    if (viewing) { element('picker').hidden = true; element('app-settings').hidden = true; notice(); showEpisodes(undefined); return; }
    const detail = screen.startsWith('provider/') ? config?.providers.find(provider => provider.id === screen.slice(9)) : undefined;
    if (nameDraft && nameDraft.id !== detail?.id) nameDraft = undefined;
    element('picker').hidden = !picking(screen); element('app-settings').hidden = picking(screen);
    const license = screen.startsWith('licenses/') ? licensePath(screen.slice(9)) : undefined;
    // The heading's words wait for the core; the page starts with the picker's.
    if (picker) {
      element('app-title').textContent = picking(screen) ? sayPicker({ kind: 'tachiai' }) : screen === 'providers' ? say({ kind: 'providers' }) :
        screen === 'routes' ? say({ kind: 'routes' }) : screen === 'licenses' ? sayLicenses({ kind: 'title' }) : license !== undefined ? openLicense?.path === license ? openLicense.label : licenseLabel(license) :
          detail ? providerNames(detail).primary : sayShell('providerUnavailable');
      element('app-back').setAttribute('aria-label', screen === 'routes' ? say({ kind: 'back' }) : screen.startsWith('provider/') ? say({ kind: 'backToProviders' }) :
        license !== undefined ? sayLicenses({ kind: 'backToLicenses' }) : say({ kind: 'backToStreams' }));
      // Android's page help is named for its page (SettingsPageHeader).
      element('app-help').setAttribute('aria-label', say({ kind: 'infoAbout', title: say({ kind: screen === 'routes' ? 'routes' : 'providers' }) }));
      element('app-more').setAttribute('aria-label', sayPicker({ kind: 'moreOptions' }));
      element('app-routes').textContent = say({ kind: 'routes' }); element('app-providers').textContent = say({ kind: 'providers' });
      element('watch').textContent = sayPicker({ kind: 'watch' });
    }
    const subtitle = element('app-subtitle'); subtitle.textContent = detail ? providerNames(detail).type ?? '' : ''; subtitle.hidden = !subtitle.textContent;
    element('app-back').hidden = picking(screen);
    // Android's provider details have no page help; their sections have Info.
    element('app-help').hidden = screen.startsWith('licenses') || picking(screen) || screen.startsWith('provider/');
    element<HTMLButtonElement>('app-back').disabled = routes.pending;
    element('app-edit-name').hidden = !detail; element<HTMLButtonElement>('app-edit-name').onclick = () => { if (detail) editName(detail); };
    element('app-more').hidden = !picking(screen);
    // Providers needs a readable setup, as on Android.
    element<HTMLButtonElement>('app-routes').disabled = busy(); element<HTMLButtonElement>('app-providers').disabled = busy() || !setupReady();
    renderSources();
    showEpisodes(episodesRendered);
    // Account changes rebuild their actions; keep keyboard focus on the same one.
    const active = document.activeElement, accountFocus = active instanceof HTMLButtonElement && active.closest('#app-settings .account-actions') ?
      active.getAttribute('aria-label') : null;
    // Find streams keeps keyboard focus on the same control as its rows change (#1179).
    const discoveryFocus = active instanceof HTMLElement && active.closest('#app-settings') && active.dataset.focus?.startsWith('discovery-') ?
      active.dataset.focus : undefined;
    // The translation settings keep focus on the same control as their status changes.
    const textFocus = active instanceof HTMLElement && active.closest('#app-settings') &&
      (active.dataset.focus?.startsWith('provider-text:') || active.dataset.focus?.startsWith('source-language:')) ? active.dataset.focus : undefined;
    const settings = element('app-settings'); settings.replaceChildren();
    if (screen === 'providers') renderProviders(settings);
    if (screen === 'routes') {
      routes.render(settings);
    }
    // Kept across renders, so a notice is fetched once and keeps its place.
    if (picker && (screen === 'licenses' || license !== undefined)) {
      if (licenseView?.screen !== screen) {
        const value = node('div'); licenseView = { screen, value };
        if (license !== undefined) renderLicense(value, license); else renderLicenses(value);
      }
      settings.append(licenseView.value);
    } else licenseView = undefined;
    if (screen.startsWith('provider/')) { if (detail) renderProvider(settings, detail); else { discovery.leave(); if (picker) settings.append(node('p', say({ kind: 'providerUnavailable' }))); } }
    if (accountFocus) [...settings.querySelectorAll<HTMLButtonElement>('.account-actions button')]
      .find(action => action.getAttribute('aria-label') === accountFocus)?.focus({ preventScroll: true });
    if (discoveryFocus) discovery.restoreFocus(settings, discoveryFocus);
    if (textFocus) settings.querySelector<HTMLElement>(`[data-focus="${CSS.escape(textFocus)}"]`)?.focus({ preventScroll: true });
    // As Android's picker: the message below the actions, the recovery line,
    // then the selection's failure below the list. The messages, the
    // recovery line, Watch and the status lines are the shared core's
    // (#991), as Android's: Watch is enabled
    // once the selection resolves, setup is ready and nothing holds
    // playback (a recovery incident, a stopping route or cleanup, or this
    // app's own setup saves, which Android makes in its other screens);
    // accounts and routes are checked after it.
    const shown = pickerSetup(), raised = recovery(), code = raised?.code, resolved = shown && selection(shown), closing = stopping || routesStopping();
    const status = element('app-picker-status');
    status.textContent = picker ? picker.pickerMessages(setupFailed ? playbackLine({ kind: 'setupUnreadable' }) : null, playMessage || null,
      assignmentsUnsaved ? playbackLine({ kind: 'choicesUnsaved' }) : null).map(line => renderText(line)).join('\n') :
      setupFailed ? BEFORE_CORE.setupUnreadable : playMessage;
    status.hidden = !status.textContent;
    const block = picker?.pickerPlaybackBlock(code ?? null, closing, writes > 0 || routes.pending);
    const recoveryLine = element('app-recovery'); recoveryLine.replaceChildren();
    const blockLine = block?.line ? renderText(block.line) : !picker && closing ? BEFORE_CORE.routeStoppingWait : undefined;
    recoveryLine.hidden = !blockLine;
    if (blockLine) recoveryLine.append(node('span', blockLine));
    if (block?.recoveryOptions) recoveryLine.append(button(sayPicker({ kind: 'recoveryOptions' }), () => showRecovery(true)));
    const state = picker?.pickerStatus(resolved?.kind === 'failed' ? resolved.reason : null, !!shown || setupFailed, !!shown && setupReady(),
      !!block?.playbackAvailable);
    const lines = state ? pickerStatusLines(picker!, state) : setupFailed ? [BEFORE_CORE.setupUnread] : [];
    element('app-selection-status').textContent = lines.join('\n');
    element<HTMLButtonElement>('watch').disabled = !playback || !state?.watch; notice();
    if (code && !viewing && picking(screen)) showRecovery(false);
  };
  element('app-routes').onclick = () => { void navigate('routes'); };
  element('app-providers').onclick = () => { void navigate('providers'); };
  element('app-back').onclick = back;
  // Android's page help (ProvidersScreen.kt, ConnectionProfilesScreen.kt).
  element('app-help').onclick = () => {
    if (!picker) return;
    if (screen === 'providers') info(say({ kind: 'providers' }), say({ kind: 'providersHelp' }));
    else if (screen === 'routes') void routes.help().then(text => { if (screen === 'routes') info(say({ kind: 'routes' }), text); }, () => {});
  };
  const developer = element('app-menu');
  // Development builds: Developer tools opens the playback harness, as Android's debug builds open theirs.
  if (import.meta.env.DEV) {
    const item = button('', () => { closeMenus(); location.assign('./'); }); item.setAttribute('role', 'menuitem'); developer.append(item);
    void pickerLoad.then(core => { item.textContent = renderText(core.pickerText({ kind: 'developerTools' })); item.setAttribute('aria-label', item.textContent); }, () => {});
  }
  // Installed desktop builds: Check for updates, only when the user asks. Each
  // step shows only while its dialog is still the one open.
  const checkForUpdates = (updates: DesktopAppUpdates) => {
    const flow = {}; updateDialog = flow;
    dialog.addEventListener('close', () => { if (updateDialog === flow) updateDialog = undefined; }, { once: true });
    const current = () => updateDialog === flow && dialog.open;
    const actions = (...items: HTMLButtonElement[]) => { const row = node('div', undefined, 'dialog-actions'); row.append(...items); content.append(row); };
    const ready = (version: string) => {
      openDialog(sayUpdate({ kind: 'updateReady' }), sayUpdate({ kind: 'installsOnRestart', version }));
      actions(button(sayUpdate({ kind: 'onNextLaunch' }), () => dialog.close()), button(sayUpdate({ kind: 'restartNow' }), () => {
        void updates.restart().then(ok => { if (!ok && current()) info(sayUpdate({ kind: 'updateReady' }), sayUpdate({ kind: 'restartFailed' })); });
      }));
    };
    openDialog(sayUpdate({ kind: 'checkForUpdates' }), sayUpdate({ kind: 'checking' }));
    void updates.check().then(result => {
      if (!current()) return;
      if (!result) { info(sayUpdate({ kind: 'checkForUpdates' }), sayUpdate({ kind: 'uncheckable' })); return; }
      if (result.status === 'current') { info(sayUpdate({ kind: 'checkForUpdates' }), sayUpdate({ kind: 'upToDate', version: result.version })); return; }
      if (result.status === 'ready') { ready(result.version); return; }
      if (result.install === 'system') {
        info(sayUpdate({ kind: 'updateAvailable' }), sayUpdate({ kind: 'availableFromSystem', version: result.version, current: result.current }));
        return;
      }
      openDialog(sayUpdate({ kind: 'updateAvailable' }), sayUpdate({ kind: 'available', version: result.version, current: result.current }));
      actions(button(sayUpdate({ kind: 'later' }), () => dialog.close()), button(sayUpdate({ kind: 'update' }), () => {
        if (result.install === 'download-page') {
          void updates.download().then(ok => { if (current()) info(sayUpdate({ kind: 'updateAvailable' }),
            sayUpdate({ kind: ok ? 'downloadPageOpened' : 'downloadPageFailed' })); });
          return;
        }
        openDialog(sayUpdate({ kind: 'updating' }), sayUpdate({ kind: 'downloading', version: result.version }));
        void updates.download().then(ok => {
          if (!current()) return;
          if (!ok) { info(sayUpdate({ kind: 'updating' }), sayUpdate({ kind: 'downloadFailed' })); return; }
          ready(result.version);
        });
      }));
    });
  };
  // Open-source licenses stays the last entry on every implementation (#879).
  const licensesItem = button('', () => { closeMenus(); void navigate('licenses'); }); licensesItem.setAttribute('role', 'menuitem');
  void pickerLoad.then(core => {
    licensesItem.textContent = renderText(core.pickerText({ kind: 'openSourceLicenses' })); licensesItem.setAttribute('aria-label', licensesItem.textContent);
  }, () => {});
  developer.append(licensesItem);
  const desktopUpdates = desktopAppUpdates();
  // The item waits for the core, which names it.
  if (desktopUpdates) void Promise.all([desktopUpdates.supported(), pickerLoad]).then(([supported, core]) => {
    if (!supported) return;
    const item = button(renderText(core.desktopUpdateText({ kind: 'checkForUpdates' })), () => { closeMenus(); checkForUpdates(desktopUpdates); }); item.setAttribute('role', 'menuitem');
    developer.insertBefore(item, licensesItem);
  }, () => {});
  element('app-more').onclick = () => { const show = developer.hidden; closeMenus(); developer.hidden = !show; element('app-more').setAttribute('aria-expanded', String(show)); };
  element('watch').onclick = () => {
    // A second Watch while one starts does nothing, as on Android.
    const setup = pickerSetup(), resolved = setup && selection(setup);
    if (!playback || !setup || resolved?.kind !== 'ready' || !setupReady() || watching || busy() || recovery() || stopping || routesStopping() ||
      !appForeground()) return;
    // Each ready feed names its configured stream; a collection's plays its chosen episode.
    const sources = configuredSources(setup);
    const choice = (side: AppSide, feed: typeof resolved.a): AppChoice | null => {
      const source = feed && sources[feed.stream], episode = setup.assignments[side]?.episode;
      return source ? { itemId: source.id, instanceId: source.instanceId, ...(feed.collection && episode ? { episode: structuredClone(episode) } : {}) } : null;
    };
    // The picker stays while provider connections are checked (Android's
    // showPicker("Checking provider connections…")); the viewer then covers it.
    const controller = new AbortController(); let final: string | undefined;
    starting = controller; watching = true; error = ''; backgroundLine = undefined; playMessage = playbackLine({ kind: 'checkingConnections' }); syncLive(); render();
    const startup: AppWatchStartup = {
      signal: controller.signal,
      progress: step => {
        if (starting !== controller) return;
        playMessage = renderText(picker!.routeStartupStatusText(step.status)); if (step.final && step.status.kind !== 'using' && step.status.kind !== 'usingSignIn') final = playMessage; render();
      },
      notice: line => { if (starting === controller) { playMessage = line; render(); } },
      entered: () => {
        if (starting === controller) starting = undefined;
        if (stopDialog && dialog.open) dialog.close();
        // An open Episodes page closes as the viewer covers it, as on Android.
        if (screen.startsWith('episodes/')) leaveEpisodes();
        viewing = true; playMessage = ''; render();
      },
      exited: () => { if (viewing) { viewing = false; stopping = true; render(); } },
      liveChecked: (instanceId, resource, value) => { if (picker) live.viewer(picker, instanceId, resource, value); },
      // As Android's viewer labels: provider text unless Tachiai made the
      // title, with the stream's names choosing the glossary (#1771).
      title: (base, shown) => {
        const provider = config?.providers.find(item => item.id === base.instanceId), title = streamTitle(picker!, shown, shown.service);
        return provider ? providerTexts.displayTitle(forStream(textSource(provider), base.title, base.resource.identity), shown.resource, title) : title;
      },
      // As Android's waiting pane (#1906): the airing title with the same
      // stream names as the label.
      providerText: (base, shown, text) => {
        const provider = config?.providers.find(item => item.id === base.instanceId);
        return provider ? providerTexts.display(text, forStream(textSource(provider), base.title, base.resource.identity, shown.resource.identity)) : text;
      },
    };
    // A start that was stopped or abandoned keeps the line its stop set.
    const ended = (message?: string) => {
      if (starting === controller) starting = undefined;
      // Android's showPicker dismisses it; an abandoned start shows nothing.
      if (stopDialog && dialog.open && abandoned !== controller) dialog.close();
      if (abandoned === controller) abandoned = undefined;
      watching = viewing = stopping = false; playMessage = backgroundLine ?? message ?? playMessage; backgroundLine = undefined; syncLive(); render();
    };
    const failed = () => ended(controller.signal.aborted ? undefined : final ?? sayShell('playbackStartFailed'));
    // A route engine stop names its reason, as Android's viewerStopMessage.
    try { void playback.watch({ A: choice('A', resolved.a), B: choice('B', resolved.b) }, sources, startup)
      .then(stopped => ended(stopped ?? (controller.signal.aborted ? undefined : '')), failed); }
    catch { failed(); }
  };
  // Android's onPause (#1249): the app leaving the foreground (a hidden tab,
  // or desktop's hidden or minimized window) ends Watch by the core's rule.
  // A start is abandoned and the core clears the picker's line (#1262); an
  // open "Stop playback?" stays, and its Stop and Keep watching work on
  // return as Android's do. An open viewer stops, and the picker says why.
  // Nothing starts again on return; the picker's live status checks again
  // once Watch has ended, as on resume.
  const watchLine = (line: WatchLine) => line.kind === 'unchanged' ? playMessage : line.kind === 'cleared' ? '' : playbackLine(line.notice);
  const applyWatchBackground = (background: WatchBackground) => {
    if (background.action === 'abandonStart' && starting) {
      backgroundLine = playMessage = watchLine(background.line); abandoned = starting; starting.abort(); starting = undefined; render();
    } else if (background.action === 'stopViewer') {
      backgroundLine = background.line.kind === 'unchanged' ? undefined : watchLine(background.line);
      playback?.background?.();
    }
  };
  const backgroundWatch = (core: PickerCore) => applyWatchBackground(core.watchBackground(watchPhase()));
  onAppForeground(foreground => {
    if (!foreground && picker && watching) backgroundWatch(picker);
    syncLive(); render();
  });
  document.addEventListener('click', event => { if (!(event.target as Element).closest('.menu-anchor')) closeMenus(); });
  // A dialog opened again before this close event arrives keeps its content.
  // A save failure waiting behind another dialog shows once that closes.
  dialog.addEventListener('close', () => { if (!dialog.open) { content.replaceChildren(); queueMicrotask(showSaveFailure); } });
  window.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || dialog.open) return;
    // Back while Watch starts asks before stopping it (#772).
    if (starting) { event.preventDefault(); closeMenus(); confirmStop(); return; }
    // Back from a provider's child list first, as Android's Back does.
    if (!watching && screen.startsWith('provider/') && discovery.back()) { event.preventDefault(); closeMenus(); return; }
    if (!watching) { closeMenus(); if (screen !== 'sources') { event.preventDefault(); back(); } }
  });
  window.addEventListener('popstate', () => { if (watching) return; const version = ++navigationVersion; discovery.leave(); unsaved = undefined; dragCancel?.(); closeMenus(); if (dialog.open) dialog.close();
    void routes.whenIdle().then(() => { if (version === navigationVersion) { routes.leave(); screen = decodeScreen(); void read(); } }); });
  window.addEventListener('pagehide', () => { navigationVersion++; routes.leave(); discovery.leave(); dragCancel?.(); });
  window.addEventListener('blur', () => dragCancel?.());
  store.subscribe(() => { dragCancel?.(); void read(); });
  accounts?.subscribe(render); abemaAccounts?.subscribe(render); playback?.subscribe?.(render);
  void pickerLoad.then(core => { picker = core; syncLive(); render(); }, () => {});
  render(); await read();
}
