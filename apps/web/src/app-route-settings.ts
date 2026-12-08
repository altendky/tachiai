import { AppRouteError, APP_ROUTE_UNREADABLE, appRouteHelp, appRouteLabel, appRouteRefusal, appRouteTitle, parseAppRoute, validAppRouteName, APP_ROUTE_KINDS, APP_ROUTE_LIMIT,
  type AppRouteImport, type AppRouteKind } from './app-route-profile';
import type { TachiaiModel } from './app-model';
import { loadAppModel } from './app-model-loader';
import { AppRouteStore, type AppRouteSummary } from './app-route-store';
import { desktopAppRoutes } from './app-route-desktop';

const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) => { const value = document.createElement(tag); if (text !== undefined) value.textContent = text; return value; };
const button = (title: string, run: () => void) => { const value = node('button', title); value.type = 'button'; value.onclick = run; return value; };
// Android's Routes texts (ConnectionProfilesScreen.kt, ConnectionProfilesActivity.kt).
const PROTON_SETUP = '1. Sign in on Proton’s site in your browser.\n2. Downloads → WireGuard configuration: select Android and your desired server, then Create and Download.\n3. Open or share the downloaded file with Tachiai—not the web page.\n4. Preview and save here. No filename renaming is needed.\n\nAn export is a one-server profile, not access to the app’s automatic server selection. Use Import file if Open/Share is unavailable.';
const WINDSCRIBE_SETUP = 'Paid Windscribe account required: Pro includes all locations; Build-A-Plan includes your paid locations.\n\n1. Sign in on Windscribe’s site in your browser.\n2. My Account → Config Generator → WireGuard: choose a location, a port (443 if unsure), and a new key pair for this device.\n3. Download Config, then open or share the downloaded file with Tachiai.\n4. Preview and save here. Use Import file if Open/Share is unavailable.\n\nChoose WireGuard. Password-based OpenVPN exports and IKEv2 are unsupported. This imports one configuration; it does not control Windscribe’s app or automatic server selection.';
const SAVING_A_ROUTE = 'Saved locally with encryption, excluded from backups. The original downloaded file remains outside Tachiai; delete it yourself after saving if no longer needed.';
const MANUAL_IMPORT = 'Input is hidden because configurations can contain private keys or proxy credentials.';
// The kinds this app imports: the desktop offers only the kinds its build runs.
const offered = (): readonly AppRouteKind[] => { const desktop = desktopAppRoutes(); return desktop ? APP_ROUTE_KINDS.filter(kind => desktop.offers(kind)) : APP_ROUTE_KINDS; };

export class AppRouteSettings {
  // The desktop app keeps saved routes in OS-protected storage behind its
  // bridge; a browser keeps them in this origin's IndexedDB.
  private readonly store: Pick<AppRouteStore, 'summaries' | 'add' | 'remove' | 'subscribe'> = desktopAppRoutes() ?? new AppRouteStore();
  private routes?: AppRouteSummary[];
  // The shared model, for the core's route text; saved routes show once it
  // has loaded.
  private model?: TachiaiModel;
  private draft?: AppRouteImport;
  private name = '';
  private manual = false;
  private input = '';
  private busy = false;
  private work?: Promise<unknown>;
  private message = '';
  private generation = 0;
  private readGeneration = 0;
  // Whether the message is a read failure, which a later read clears.
  private readFailed = false;
  // info shows a titled help dialog, as the app's other Info controls do.
  constructor(private readonly changed: () => void, private readonly info: (title: string, text: string) => void = () => {}) {
    this.store.subscribe(() => { void this.read(); }); void this.read();
  }
  summaries(): readonly AppRouteSummary[] { return this.routes ?? []; }
  get pending(): boolean { return this.busy; }
  async whenIdle(): Promise<void> { await this.work?.catch(() => {}); }
  label(id: string): string { return this.routes?.find(route => route.id === id)?.name ?? 'Saved route unavailable'; }
  // The core's Routes help (Android's), naming the kinds this app imports.
  async help(): Promise<string> { return appRouteHelp(await loadAppModel(), offered()); }
  leave() { this.generation++; this.draft = undefined; this.input = this.name = ''; this.manual = false; if (this.routes) this.message = ''; }
  // A file or paste over the limit, before the model reads it, in the core's English.
  private tooLarge() {
    const generation = this.generation;
    void loadAppModel().then(model => { if (generation === this.generation) { this.error(appRouteRefusal(model, 'size', offered())); this.changed(); } },
      () => { if (generation === this.generation) { this.message = APP_ROUTE_UNREADABLE; this.changed(); } });
  }
  private error(error: unknown) { this.message = error instanceof AppRouteError ? error.message : 'Saved routes could not be read or saved. Nothing was replaced.'; }
  private async read() {
    const generation = ++this.readGeneration;
    try {
      const [routes, model] = await Promise.all([this.store.summaries(), loadAppModel()]);
      if (generation === this.readGeneration) { this.routes = routes; this.model = model; if (this.readFailed) this.message = ''; this.readFailed = false; }
    }
    catch (error) { if (generation === this.readGeneration) { this.routes = undefined; this.error(error); this.readFailed = true; } }
    finally { if (generation === this.readGeneration) this.changed(); }
  }
  private async preview(input: string | Uint8Array) {
    this.input = ''; this.manual = false; this.message = '';
    const generation = this.generation;
    try {
      // The shared model, loaded on first use.
      const model = this.model = await loadAppModel();
      if (generation !== this.generation) return;
      const draft = parseAppRoute(model, input, offered());
      this.draft = draft; this.name = ''; this.message = 'Review before saving. No connection was started.';
    } catch (error) {
      // An unexpected failure reads as Android's unreadable configuration.
      if (generation !== this.generation) return; this.draft = undefined; this.message = error instanceof AppRouteError ? error.message : APP_ROUTE_UNREADABLE;
    }
    this.changed();
  }
  render(container: HTMLElement) {
    const section = (title: string) => { const result = node('section'); result.className = 'settings-section'; result.append(node('h2', title)); return result; };
    if (this.message) { const status = node('p', this.message); status.setAttribute('role', 'alert'); container.append(status); }
    if (this.busy) { const status = node('p', 'Processing…'); status.setAttribute('role', 'status'); container.append(status); }
    const add = section(this.draft ? 'Import preview' : 'Add route');
    const help = (title: string, text: string) => {
      const control = button('ⓘ', () => this.info(title, text)); control.className = 'icon-button'; control.setAttribute('aria-label', 'Info about ' + title); return control;
    };
    if (!this.draft) {
      const setup = node('div'); setup.className = 'button-stack';
      // Android's setup buttons open the provider's page, each with its steps in Info.
      for (const [title, url, info, steps, unavailable] of [
        ['Set up Proton', 'https://account.protonvpn.com/downloads', 'Proton setup', PROTON_SETUP, 'No browser could open Proton. Use your browser to visit account.protonvpn.com → Downloads.'],
        ['Set up Windscribe', 'https://windscribe.com/myaccount#configgenerator-wireguard', 'Windscribe setup', WINDSCRIBE_SETUP,
          'No browser could open Windscribe. Use your browser to visit windscribe.com → My Account → Config Generator → WireGuard.']]) {
        const row = node('div'); row.className = 'setup-row';
        const open = button(title, () => { if (!window.open(url, '_blank', 'noopener,noreferrer') && !desktopAppRoutes()) { this.message = unavailable; this.changed(); } });
        open.disabled = this.busy; row.append(open, help(info, steps)); setup.append(row);
      }
      const file = node('input'); file.type = 'file'; file.hidden = true;
      file.onchange = () => {
        const selected = file.files?.[0], generation = this.generation; file.value = '';
        if (!selected || this.busy) return;
        if (selected.size > APP_ROUTE_LIMIT) { this.tooLarge(); return; }
        this.busy = true; this.changed();
        this.work = selected.arrayBuffer().then(bytes => { if (generation === this.generation) return this.preview(new Uint8Array(bytes)); })
          .catch(() => { if (generation === this.generation) { this.message = APP_ROUTE_UNREADABLE; this.changed(); } })
          .finally(() => { this.busy = false; this.changed(); });
      };
      // As on Android, the route limit is reported when saving.
      const importFile = button('Import file (fallback)', () => file.click()); importFile.disabled = this.busy;
      const manual = button(this.manual ? 'Close manual entry' : 'Paste / enter manually', () => { this.manual = !this.manual; this.input = ''; this.changed(); }); manual.disabled = this.busy;
      manual.className = 'text-button';
      setup.append(file, importFile, manual); add.append(setup);
      if (this.manual) {
        const heading = node('div'); heading.className = 'section-heading'; heading.append(node('h2', 'Manual import'), help('Manual import', MANUAL_IMPORT)); add.append(heading);
        const field = node('label'); field.className = 'name-field';
        const input = node('input'); input.type = 'password'; input.autocomplete = 'off'; input.spellcheck = false; input.maxLength = APP_ROUTE_LIMIT;
        input.value = this.input ? '•'.repeat(Math.min(this.input.length, 64)) : ''; let pasted = !!this.input;
        // Android's label: the offered kinds' formats.
        field.append(node('span', this.model ? appRouteLabel(this.model, offered()) : ''), input);
        // Password inputs strip line breaks. Capture a multiline paste in the
        // private draft and show only an opaque placeholder until Preview.
        input.onpaste = event => {
          event.preventDefault(); const text = event.clipboardData?.getData('text') ?? '';
          if (new TextEncoder().encode(text).length > APP_ROUTE_LIMIT) { this.input = ''; input.value = ''; this.tooLarge(); return; }
          this.input = text; pasted = true; input.value = '•'.repeat(Math.min(text.length, 64)); input.select(); preview.disabled = !text;
        };
        input.onfocus = () => { if (pasted) input.select(); };
        input.oninput = () => { this.input = input.value.includes('•') ? '' : input.value; pasted = false; preview.disabled = !this.input; };
        const preview = button('Preview import', () => { if (this.input) void this.preview(this.input); }); preview.disabled = !this.input || this.busy;
        add.append(field, preview);
      }
    } else {
      const heading = add.querySelector('h2')!, row = node('div'); row.className = 'section-heading';
      heading.replaceWith(row); row.append(heading, help('Saving a route', SAVING_A_ROUTE));
      add.append(node('p', `${this.model ? appRouteTitle(this.model, this.draft.kind) : ''} · Endpoint: ${this.draft.endpoint}`),
        ...this.draft.publicKey ? [node('p', `Public key: ${this.draft.publicKey}`)] : [],
        node('p', 'Private keys and credentials: hidden'), node('p', 'Not connected or tested.'));
      const field = node('label'); field.className = 'name-field'; const input = node('input'); input.maxLength = 48; input.value = this.name;
      field.append(node('span', 'Route name'), input);
      const save = button('Save route', () => {
        if (this.busy || !this.draft || !this.model || !validAppRouteName(this.model, this.name.trim())) return;
        const draft = this.draft, name = this.name.trim(); this.busy = true; this.message = ''; this.changed();
        this.work = this.store.add(name, draft).then(routes => {
          this.routes = routes; this.draft = undefined; this.name = ''; this.message = 'Connection saved locally. It is not connected or tested.';
        }).catch(error => {
          // A kind this desktop build does not run keeps its own message (UX-016).
          this.message = error instanceof AppRouteError && ['KIND', 'NAME'].includes(error.category) ? error.message :
            'Could not save. Storage may be unavailable or full (8 profiles / 8 KiB total). Nothing was replaced.';
        }).finally(() => { this.busy = false; this.changed(); });
      }); save.disabled = this.busy || !this.model || !validAppRouteName(this.model, this.name.trim());
      input.oninput = () => { this.name = input.value; save.disabled = this.busy || !this.model || !validAppRouteName(this.model, this.name.trim()); };
      const discard = button('Discard import', () => { if (!this.busy) { this.draft = undefined; this.name = ''; this.changed(); } }); discard.disabled = this.busy;
      add.append(field, save, discard);
    }
    const saved = section('Saved routes');
    if (!this.routes) saved.append(node('p', 'Saved routes unavailable.'), button('Retry', () => { void this.read(); }));
    else if (!this.routes.length) saved.append(node('p', 'No saved routes.'));
    for (const route of this.routes ?? []) {
      const row = node('div'); row.className = 'settings-row'; const copy = node('div'); copy.className = 'row-copy';
      copy.append(node('strong', `${route.name} · ${this.model ? appRouteTitle(this.model, route.kind) : ''}`), node('small', `${route.endpoint}${route.publicKey ? ` · Public key: ${route.publicKey}` : ''} · Saved only · not connected`));
      const remove = button('Delete ' + route.name, () => {
        if (this.busy) return;
        const dialog = document.getElementById('app-dialog') as HTMLDialogElement, content = document.getElementById('app-dialog-content')!;
        const lifetime = new AbortController(); dialog.addEventListener('close', () => lifetime.abort(), { once: true });
        dialog.addEventListener('cancel', event => { if (this.busy) event.preventDefault(); }, { signal: lifetime.signal });
        const heading = node('h2', 'Delete route?'); heading.id = 'app-dialog-title';
        const confirm = button('Delete', () => {
          if (this.busy) return; this.busy = true; confirm.disabled = cancel.disabled = true;
          this.work = this.store.remove(route.id).then(routes => { this.routes = routes; this.message = 'Local connection deleted.'; })
            .catch(() => { this.message = 'Could not delete the saved connection. Close and reopen to retry.'; })
            .finally(() => { this.busy = false; confirm.disabled = cancel.disabled = false; dialog.close(); this.changed(); });
        });
        const cancel = button('Cancel', () => { if (!this.busy) dialog.close(); });
        const actions = node('div'); actions.className = 'dialog-actions'; actions.append(cancel, confirm);
        content.replaceChildren(heading, node('p', `Delete ${route.name} and its locally stored configuration? This does not revoke it at your VPN or proxy provider or delete your downloaded file.`), actions); dialog.showModal();
      }); remove.disabled = this.busy; row.append(copy, remove); saved.append(row);
    }
    container.append(add, saved);
  }
}
