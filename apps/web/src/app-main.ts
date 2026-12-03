import './app-style.css';
import { AppConfigStore, assignChoice, assignEpisode, choiceEpisode, configuredSources, createProvider, isDefaultProvider, providerName, providerNames,
  resolveChoice, sameEpisode, sameResource, serviceTitle, streamTitle, validName, type AppChoice, type AppConfig, type AppConfiguredSource,
  type AppEpisodeChoice, type AppProvider, type AppService, type AppSide, type AppStream } from './app-config';
import { localPublicLink, samePublicResource } from './app-public-links';
import { AppEpisodesError, type AppAccounts } from './app-services';
import { formatCatalogDuration, PickerCollectionEpisodes } from './app-collection-episodes';
import { toCanvas } from 'qrcode';
import { AppStreamDiscovery, catalogAccessExplanation } from './app-discovery';
import { AppRouteSettings } from './app-route-settings';
import { desktopAppRoutes } from './app-route-desktop';
import { desktopAppUpdates, type DesktopAppUpdates } from './app-updates-desktop';
import { ABEMA_ACCOUNT_HELP, abemaCompactStatus, abemaProgressMessage, abemaStatusMessage, desktopAbemaAccounts, type AbemaAccountView,
  type DesktopAbemaAccounts } from './app-abema-account-desktop';

// Supplied by a trusted entry module once normal playback is implemented.
// Public setup is never interpreted as account, routing or playback authority.
export interface AppPlayback {
  available(source: AppConfiguredSource): boolean;
  unavailableReason?(source: AppConfiguredSource): string;
  // A or B may be null: one feed plays alone, as on Android (#888).
  watch(selection: Record<AppSide, AppChoice | null>, sources: readonly AppConfiguredSource[]): Promise<void>;
  subscribe?(changed: () => void): () => void;
  configChanged?(sources: readonly AppConfiguredSource[] | undefined): void;
}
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
  let readVersion = 0, navigationVersion = 0, dragCancel: (() => void) | undefined, settingsRequest: AbortController | undefined;
  let refreshing: string | undefined, updateDialog: object | undefined;
  let licenses: Promise<{ groups: LicenseGroup[]; release?: number }> | undefined, licenseView: { screen: Screen; value: HTMLElement } | undefined;
  const dialog = element<HTMLDialogElement>('app-dialog'), content = element('app-dialog-content');
  const routes = new AppRouteSettings(() => render());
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
  const busy = () => writes > 0 || watching || routes.pending;
  const available = (source: AppConfiguredSource) => { try { return playback?.available(source) === true; } catch { return false; } };
  const routeLabel = (route: string) => route === 'system' ? 'System network' : routes.label(route);
  const inlineName = (provider: AppProvider) => { const names = providerNames(provider); return [names.primary, names.type].filter(Boolean).join(' · '); };
  const closeMenus = () => {
    for (const menu of document.querySelectorAll<HTMLElement>('.app-menu')) menu.hidden = true;
    for (const control of document.querySelectorAll('[aria-expanded]')) control.setAttribute('aria-expanded', 'false');
  };
  const notice = () => { element('app-error').textContent = error; element('app-error').hidden = !error; };
  const perform = async (update: (current: AppConfig) => AppConfig): Promise<boolean> => {
    writes++; error = ''; render();
    try { config = await store.change(update); await desktopAppRoutes()?.assign(config.providers); accounts?.sync(config.providers); playback?.configChanged?.(configuredSources(config)); return true; }
    catch { error = 'Changes could not be saved. Your previous setup is kept. Try the action again.'; return false; }
    finally { writes--; render(); }
  };
  const discovery = accounts ? new AppStreamDiscovery(accounts, (provider, entry) => perform(value => {
    const current = value.providers.find(item => item.id === provider.id);
    if (!current || current.service !== provider.service || current.streams.length >= 32 || current.streams.some(stream => samePublicResource(stream.resource, entry.resource))) throw Error('Stream unavailable');
    current.streams.push({ ...entry, id: crypto.randomUUID() }); return value;
  }), () => render()) : undefined;
  const read = async () => {
    const version = ++readVersion;
    try { const value = await store.read(); if (version === readVersion) await desktopAppRoutes()?.assign(value.providers);
      if (version === readVersion) { config = value; accounts?.sync(value.providers); playback?.configChanged?.(configuredSources(value)); error = ''; render(); } }
    catch { if (version === readVersion) { config = undefined; playback?.configChanged?.(undefined); accounts?.suspend?.(); error = 'Provider setup could not be read. Nothing was replaced.'; render(); } }
  };
  const navigate = async (next: Screen, replace = false) => {
    const version = ++navigationVersion;
    await routes.whenIdle(); if (version !== navigationVersion) return;
    routes.leave();
    discovery?.leave();
    settingsRequest?.abort(); settingsRequest = undefined; refreshing = undefined;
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
    settingsRequest?.abort(); settingsRequest = undefined; refreshing = undefined;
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
  const removeConfirmation = (title: string, description: string, update: (current: AppConfig) => AppConfig, removed?: () => void) => {
    openDialog(title, description); const actions = node('div', undefined, 'dialog-actions');
    actions.append(button('Cancel', () => dialog.close()), button('Delete', () => {
      if (busy()) return;
      void perform(update).then(ok => { if (ok) { dialog.close(); removed?.(); } else content.append(node('p', 'Deletion could not be saved. Try again.', 'error')); });
    })); content.append(actions);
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
      }).then(ok => { if (revision === current) hint.textContent = ok ? 'Changes save automatically.' : 'Changes could not be saved. Edit the name to retry.'; });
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
    let resolved: Awaited<ReturnType<typeof localPublicLink>>, saving = false, committing = false;
    const lifetime = new AbortController(); dialog.addEventListener('close', () => lifetime.abort(), { once: true });
    dialog.addEventListener('cancel', event => { if (committing) event.preventDefault(); }, { signal: lifetime.signal });
    const submit = button('Add', () => {
      if (saving) return;
      if (!resolved) {
        const metadata = (accounts?.canDiscover?.(provider) ?? accounts?.observe(provider)?.connected) && accounts?.lookup;
        saving = true; submit.disabled = true; input.disabled = true;
        void (async () => {
          try {
            // The link parsers are the shared model's, loaded on first use.
            if (provider.service === 'abema' && !await localPublicLink('abema', input.value) && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(input.value.trim())) {
              if (lifetime.signal.aborted) return;
              input.disabled = false; feedback.textContent = 'Enter a supported public ABEMA URL.'; return;
            }
            if (lifetime.signal.aborted) return;
            feedback.textContent = 'Resolving stream…';
            resolved = metadata ? await metadata.call(accounts, provider, input.value, lifetime.signal) : await localPublicLink(provider.service, input.value);
            if (lifetime.signal.aborted) return;
            if (!resolved) throw Error('Invalid link');
            preview.append(node('strong', resolved.title), node('p', `${resolved.resource.intent === 'COLLECTION' ? 'Show / series · choose an item before playback' : resolved.resource.intent === 'CHANNEL' ? 'Ongoing channel' : resolved.resource.intent === 'BROADCAST' ? 'Specific broadcast' : 'On-demand video'} · Availability unknown`));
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
        current.streams.push({ ...entry, id: crypto.randomUUID() }); return value;
      }).then(ok => {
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
        checkbox.disabled = busy();
        focusKey(checkbox, `episode:${side}:${index === state.entries.length - 1 ? 'last' : entry.resource.kind + '|' + entry.resource.identity}`);
        checkbox.onchange = () => { const checked = checkbox.checked; void perform(value => {
          const current = value.providers.find(item => item.id === provider.id)?.streams.find(item => item.id === stream.id);
          if (!current || !sameResource(current.resource, stream.resource)) throw Error('Stream unavailable');
          return assignEpisode(value, side, choice, episode, checked);
        }); };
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
    if (!config) { list.append(node('p', error ? 'Provider setup is unavailable.' : 'Reading provider setup…')); if (error) list.append(button('Retry', () => { void read(); })); return; }
    const setup = config;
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
    if (!setup.providers.length) list.append(node('p', 'No providers configured. Add an instance in Providers.', 'muted'));
    for (const provider of setup.providers) {
      const group = node('section', undefined, 'provider-source-group'), header = node('div', undefined, 'source-group-heading'), copy = node('div');
      copy.append(node('h3', inlineName(provider)));
      header.append(copy, node('div', provider.routes.length ? provider.routes.map(routeLabel).join(' → ') : 'Route choice required', 'group-description'));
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
        row.append(title);
        if (choosable) {
          row.classList.add('with-episodes');
          row.append(focusKey(button('Episodes ›', () => { void navigate(`episodes/${provider.id}/${stream.id}`); }, 'Episodes ›', 'text-button'),
            `episodes:${provider.id}/${stream.id}`));
        }
        for (const side of ['A', 'B'] as const) {
          const label = node('label'), checkbox = node('input'); checkbox.type = 'checkbox';
          checkbox.setAttribute('aria-label', `Assign ${stream.title}${isDefaultProvider(provider) ? '' : ' using ' + inlineName(provider)} to feed ${side}`);
          checkbox.checked = setup.assignments[side]?.itemId === stream.id && setup.assignments[side]?.instanceId === provider.id; checkbox.disabled = busy();
          checkbox.onchange = () => { const checked = checkbox.checked; void perform(value => {
            const existing = value.providers.find(item => item.id === provider.id)?.streams.some(item => item.id === stream.id);
            if (!existing) throw Error('Stream unavailable');
            return assignChoice(value, side, { itemId: stream.id, instanceId: provider.id }, checked);
          }); };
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
      open.append(node('strong', inlineName(provider)), node('small', provider.routes.length ? provider.routes.map(routeLabel).join(' → ') : 'Route choice required'));
      row.append(reorderHandle(inlineName(provider), ids, provider.id, list, reorder), open, menuButton('Options for ' + inlineName(provider), [
        { text: 'Delete provider', disabled: busy(), run: () => removeConfirmation('Delete ' + providerName(provider) + '?',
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
  const renderProvider = (container: HTMLElement, provider: AppProvider) => {
    const connection = section('Connection', 'Routes are tried in this order during startup. Only confirmed transport availability failures can try another configured route. System network includes any external VPN and is used only when explicitly listed. Saving a choice does not start a route.');
    connection.value.append(node('p', accounts?.connectionStatus?.(provider) ?? (accounts?.observe(provider)?.connected ? 'Connected · System network' : 'Not verified'), 'muted'));
    const list = node('div'), ids = [...provider.routes];
    const reorder = (next: string[]) => { void perform(value => {
      const current = value.providers.find(item => item.id === provider.id); if (!current || next.length !== current.routes.length || next.some(id => !current.routes.includes(id))) throw Error('Routes changed');
      current.routes = next; return value;
    }); };
    if (!ids.length) list.append(node('p', 'Choose a route.'));
    ids.forEach((route, index) => {
      const row = node('div', undefined, 'settings-row'); row.dataset.id = route;
      const remove = button('×', () => { if (!busy()) void perform(value => { const current = value.providers.find(item => item.id === provider.id); if (!current) throw Error('Provider unavailable'); current.routes = current.routes.filter(item => item !== route); return value; }); }, 'Remove route: ' + routeLabel(route), 'icon-button');
      remove.disabled = busy();
      row.append(reorderHandle('route: ' + routeLabel(route), ids, route, list, reorder), node('span', `${index + 1}. ${routeLabel(route)}`, 'row-copy'),
        remove);
      list.append(row);
    }); connection.value.append(list);
    const addRoute = menuButton('Add ' + serviceTitle(provider.service) + ' route', [
      ...routes.summaries().map(route => ({ text: route.name, disabled: busy() || provider.routes.includes(route.id) || provider.routes.length >= 8, run: () => { void perform(value => {
        const current = value.providers.find(item => item.id === provider.id); if (!current) throw Error('Provider unavailable'); current.routes.push(route.id); return value;
      }); } })),
      { text: 'System network', disabled: busy() || provider.routes.includes('system') || provider.routes.length >= 8, run: () => { void perform(value => {
        const current = value.providers.find(item => item.id === provider.id); if (!current) throw Error('Provider unavailable'); current.routes.push('system'); return value;
      }); } }, { text: 'Setup / import routes', run: () => { void navigate('routes'); } },
    ]); addRoute.querySelector('button')!.textContent = 'Add route'; addRoute.querySelector('button')!.classList.remove('icon-button'); connection.value.append(addRoute);
    const account = section(serviceTitle(provider.service) + ' account', 'Connect this provider for stream discovery and playback. Each provider instance keeps its own account. Approval happens on the provider’s own page; Tachiai never collects your password. Forget disconnects this provider while keeping configured streams, routes and other instances.');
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
        const reveal = twitchReveal?.id === provider.id ? twitchReveal : undefined; if (reveal) twitchReveal = undefined;
        void toCanvas(canvas, challenge.url, { width: 256, margin: 4, errorCorrectionLevel: 'M' }).catch(() => { canvas.hidden = true; }).finally(() => {
          // Once the QR has its size: show the whole activation when it fits,
          // otherwise the code and then the QR itself.
          if (!reveal || !canvas.isConnected) return;
          if (reveal.focus) cancel.focus({ preventScroll: true });
          for (const target of [link, code, canvas]) target.scrollIntoView({ block: 'nearest' });
        });
        account.value.append(canvas, code, link);
      }
    } else {
      const accountRow = node('div', undefined, 'settings-row'), connect = button(provider.service === 'abema' ? 'Connect by email' : 'Connect Twitch', () => {}); connect.disabled = true;
      accountRow.append(node('span', 'Not connected', 'row-copy'), connect); account.value.append(accountRow, node('p', 'Account connection is not available yet.', 'muted'));
    }
    const streams = section('Configured streams', 'These are public resource identities. An item in this list is not a verified entitlement or a playback session. Removing a stream requires confirmation and does not change the other provider instances.');
    const add = button('Add link', () => addLink(provider)); add.disabled = busy() || provider.streams.length >= 32; add.classList.add('compact-action'); streams.heading.insertBefore(add, streams.heading.lastElementChild);
    const streamList = node('div'), streamIds = provider.streams.map(stream => stream.id);
    const reorderStreams = (next: string[]) => { void perform(value => {
      const current = value.providers.find(item => item.id === provider.id); if (!current || next.length !== current.streams.length || next.some(id => !current.streams.some(stream => stream.id === id))) throw Error('Streams changed');
      current.streams = next.map(id => current.streams.find(stream => stream.id === id)!); return value;
    }); };
    if (!provider.streams.length) streamList.append(node('p', 'No configured streams.'));
    for (const stream of provider.streams) {
      const row = node('div', undefined, 'settings-row'); row.dataset.id = stream.id;
      const copy = node('div', undefined, 'row-copy'); copy.append(node('span', streamTitle(stream, provider.service)), node('small', 'Availability unknown'));
      const refresh = button('↻', () => {
        if (!accounts?.refresh || refreshing) return;
        const request = settingsRequest = new AbortController(), version = navigationVersion;
        refreshing = stream.id; render();
        void accounts.refresh(provider, stream.resource, AbortSignal.any([request.signal, AbortSignal.timeout(30000)])).then(async metadata => {
          if (request.signal.aborted || version !== navigationVersion) return;
          if (!samePublicResource(metadata.resource, stream.resource)) throw Error('Resource changed');
          await perform(value => {
            const current = value.providers.find(item => item.id === provider.id)?.streams.find(item => item.id === stream.id);
            if (!current || !samePublicResource(current.resource, stream.resource)) throw Error('Stream changed');
            current.title = metadata.title; return value;
          });
        }).catch(() => { if (!request.signal.aborted && version === navigationVersion) error = 'Stream metadata could not be refreshed. Your configured stream is kept.'; })
          .finally(() => { if (settingsRequest === request) { settingsRequest = undefined; refreshing = undefined; render(); } });
      }, 'Refresh ' + stream.title, 'icon-button'); refresh.disabled = busy() || !!refreshing || !accounts?.refresh || !(accounts.canDiscover?.(provider) ?? accounts.observe(provider)?.connected === true);
      row.append(reorderHandle('stream: ' + stream.title, streamIds, stream.id, streamList, reorderStreams), copy, refresh,
        button('×', () => removeConfirmation('Remove ' + streamTitle(stream, provider.service) + '?', 'Remove this stream from this provider’s configured streams?', value => {
          const current = value.providers.find(item => item.id === provider.id); if (!current || !current.streams.some(item => item.id === stream.id)) throw Error('Stream unavailable');
          current.streams = current.streams.filter(item => item.id !== stream.id); return value;
        }), 'Remove ' + stream.title, 'icon-button')); streamList.append(row);
    }
    streams.value.append(streamList);
    // As on Android, the help names each list this instance cannot access and why.
    const lists = (accounts?.catalog?.(provider)?.collections ?? []).filter(item => item.access !== undefined && item.access !== 'AVAILABLE')
      .map(item => `\n\n${item.title}: ${catalogAccessExplanation(item.access!)}`).join('');
    const find = section('Find streams', 'Browse, search or look up items to add to your configured streams. Results use this provider instance’s account and connection.' + lists);
    if (discovery) discovery.render(find.value, provider);
    else find.value.append(node('p', 'Stream discovery is not available yet.', 'muted'));
    container.append(connection.value, account.value, streams.value, find.value);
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
  const render = () => {
    if (watching) { element('picker').hidden = true; element('app-settings').hidden = true; notice(); return; }
    const detail = screen.startsWith('provider/') ? config?.providers.find(provider => provider.id === screen.slice(9)) : undefined;
    element('picker').hidden = !picking(screen); element('app-settings').hidden = picking(screen);
    const license = screen.startsWith('licenses/') ? licensePath(screen.slice(9)) : undefined;
    element('app-title').textContent = picking(screen) ? 'Tachiai' : screen === 'providers' ? 'Providers' : screen === 'routes' ? 'Routes' :
      screen === 'licenses' ? LICENSES_TITLE : license !== undefined ? licenseLabel(license) : detail ? providerNames(detail).primary : 'Provider unavailable';
    const subtitle = element('app-subtitle'); subtitle.textContent = detail ? providerNames(detail).type ?? '' : ''; subtitle.hidden = !subtitle.textContent;
    element('app-back').hidden = picking(screen); element('app-back').setAttribute('aria-label', screen === 'routes' ? 'Back' : screen.startsWith('provider/') ? 'Back to providers' :
      license !== undefined ? 'Back to ' + LICENSES_TITLE.toLowerCase() : 'Back to streams');
    element('app-help').hidden = screen.startsWith('licenses');
    element<HTMLButtonElement>('app-back').disabled = routes.pending;
    element('app-edit-name').hidden = !detail; element<HTMLButtonElement>('app-edit-name').onclick = () => { if (detail) editName(detail); };
    element('app-more').hidden = !picking(screen);
    for (const id of ['app-routes', 'app-providers']) element<HTMLButtonElement>(id).disabled = busy();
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
    let message = 'Provider setup must be read successfully before playback.', allowed = false;
    if (config) {
      // One or two feeds, as Android's picker allows (#888); an empty slot is skipped.
      const setup = config, chosen = (['A', 'B'] as const).filter(side => setup.assignments[side]).map(side => resolveChoice(setup, setup.assignments[side]));
      const feeds = (['A', 'B'] as const).filter(side => setup.assignments[side]).map(side => feedSource(setup, side));
      const collection = (source: AppConfiguredSource | undefined) => source?.resource.intent === 'COLLECTION';
      message = !chosen.length ? 'Choose at least one configured stream before opening the viewer.' :
        chosen.some(source => !source) ? 'A selected item was removed. Choose another configured stream.' :
          chosen.some(source => collection(source) && !browsable(setup.providers.find(item => item.id === source!.instanceId), source!)) ?
            'A collection is selected. Choose a playable item in Providers.' :
            chosen.some(source => !source!.routes.length) ? 'Choose the selected provider’s route in Providers before playback.' :
              feeds.some(source => !source) ? 'Choose an episode for the selected collection with Episodes ›.' : 'Playback is not connected yet.';
      if (chosen.length && feeds.every(source => source && source.routes.length) && playback) {
        const blocked = feeds.find(source => !available(source!));
        allowed = !blocked;
        if (blocked) message = playback.unavailableReason?.(blocked) ?? message;
      }
      if (allowed) message = '';
    }
    element('app-selection-status').textContent = message; element<HTMLButtonElement>('watch').disabled = !allowed || busy(); notice();
  };
  element('app-routes').onclick = () => { void navigate('routes'); };
  element('app-providers').onclick = () => { void navigate('providers'); };
  element('app-back').onclick = back;
  element('app-help').onclick = () => info(picking(screen) ? 'Choose two streams' : screen === 'providers' ? 'Providers' : screen === 'routes' ? 'Routes' : 'Provider settings',
    picking(screen) ? 'Assign a configured stream to A, B or both, then choose Watch. Both feeds may use the same stream. Routes and Providers manage your setup.' :
      screen === 'providers' ? 'Tap a provider to configure it. Drag its handle to save a new order, or use the handle menu. Delete removes that instance and its configured streams after confirmation; shared routes and other instances are kept.' :
        screen === 'routes' ? 'Import and save routes here, then choose their order in each provider’s Connection section. No route is activated by saving configuration.' :
          'Names and route choices save automatically. Each instance owns its configured streams, connection choices and account. Use Add link to preview a public resource before saving it.');
  const developer = element('app-menu');
  if (import.meta.env.DEV) for (const [title, href] of [['Playback harness', './'], ['Controlled pair', './pair.html'], ['Owned mixed pair', './pair-owned-mixed.html']] as const) {
    const link = node('a', title); link.href = href; developer.append(link);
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
    if (!config || !playback || busy()) return;
    const setup = config, a = feedSource(setup, 'A'), b = feedSource(setup, 'B');
    if (!a && !b || setup.assignments.A && (!a || !a.routes.length || !available(a)) ||
      setup.assignments.B && (!b || !b.routes.length || !available(b))) return;
    const choice = (side: AppSide, source: typeof a): AppChoice | null => {
      const episode = choiceEpisode(setup, setup.assignments[side]);
      return source ? { itemId: source.id, instanceId: source.instanceId, ...(episode ? { episode: structuredClone(episode) } : {}) } : null;
    };
    // The viewer covers the picker; an open Episodes page closes, as on Android.
    if (screen.startsWith('episodes/')) leaveEpisodes();
    error = ''; watching = true; render();
    try {
      void playback.watch({ A: choice('A', a), B: choice('B', b) }, configuredSources(setup))
        .catch(() => { error = 'Playback could not start. Review the selected provider connection.'; })
        .finally(() => { watching = false; render(); });
    } catch { watching = false; error = 'Playback could not start. Review the selected provider connection.'; render(); }
  };
  document.addEventListener('click', event => { if (!(event.target as Element).closest('.menu-anchor')) closeMenus(); });
  dialog.addEventListener('close', () => content.replaceChildren());
  window.addEventListener('keydown', event => { if (!watching && event.key === 'Escape' && !dialog.open) { closeMenus(); if (screen !== 'sources') { event.preventDefault(); back(); } } });
  window.addEventListener('popstate', () => { if (watching) return; const version = ++navigationVersion; discovery?.leave(); settingsRequest?.abort(); settingsRequest = undefined; refreshing = undefined; dragCancel?.(); closeMenus(); if (dialog.open) dialog.close();
    void routes.whenIdle().then(() => { if (version === navigationVersion) { routes.leave(); screen = decodeScreen(); void read(); } }); });
  window.addEventListener('pagehide', () => { navigationVersion++; routes.leave(); discovery?.leave(); settingsRequest?.abort(); dragCancel?.(); });
  window.addEventListener('blur', () => dragCancel?.());
  store.subscribe(() => { dragCancel?.(); void read(); });
  accounts?.subscribe(render); abemaAccounts?.subscribe(render); playback?.subscribe?.(render);
  render(); await read();
}
