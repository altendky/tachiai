import { AppRouteError, parseAppRoute, validAppRouteName, appRouteTitle, appRoutePublicKey, APP_ROUTE_LIMIT, type AppRouteImport } from './app-route-profile';
import { AppRouteStore, type AppRouteSummary } from './app-route-store';
import { desktopAppRoutes } from './app-route-desktop';

const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) => { const value = document.createElement(tag); if (text !== undefined) value.textContent = text; return value; };
const button = (title: string, run: () => void) => { const value = node('button', title); value.type = 'button'; value.onclick = run; return value; };

export class AppRouteSettings {
  // The desktop app keeps saved routes in OS-protected storage behind its
  // bridge; a browser keeps them in this origin's IndexedDB.
  private readonly store: Pick<AppRouteStore, 'summaries' | 'add' | 'remove' | 'subscribe'> = desktopAppRoutes() ?? new AppRouteStore();
  private routes?: AppRouteSummary[];
  private draft?: AppRouteImport;
  private draftPublicKey: string | null = null;
  private name = '';
  private manual = false;
  private input = '';
  private busy = false;
  private work?: Promise<unknown>;
  private message = '';
  private generation = 0;
  private readGeneration = 0;
  constructor(private readonly changed: () => void) {
    this.store.subscribe(() => { void this.read(); }); void this.read();
  }
  summaries(): readonly AppRouteSummary[] { return this.routes ?? []; }
  get pending(): boolean { return this.busy; }
  async whenIdle(): Promise<void> { await this.work?.catch(() => {}); }
  label(id: string): string { return this.routes?.find(route => route.id === id)?.name ?? 'Saved route unavailable'; }
  leave() { this.generation++; this.draft = undefined; this.input = this.name = ''; this.manual = false; }
  private error(error: unknown) { this.message = error instanceof AppRouteError ? error.message : 'Saved routes could not be read or saved. Nothing was replaced.'; }
  private async read() {
    const generation = ++this.readGeneration;
    try { const routes = await this.store.summaries(); if (generation === this.readGeneration) { this.routes = routes; this.message = ''; } }
    catch (error) { if (generation === this.readGeneration) { this.routes = undefined; this.error(error); } }
    finally { if (generation === this.readGeneration) this.changed(); }
  }
  private async preview(input: string | Uint8Array) {
    this.input = ''; this.manual = false; this.message = '';
    const generation = this.generation;
    try {
      const draft = parseAppRoute(input);
      // The desktop offers only the kinds its build runs.
      const desktop = desktopAppRoutes();
      if (desktop && !desktop.offers(draft.kind)) throw new AppRouteError('KIND');
      const publicKey = await appRoutePublicKey(draft);
      if (generation !== this.generation) return;
      this.draft = draft; this.draftPublicKey = publicKey; this.name = '';
    } catch (error) { if (generation !== this.generation) return; this.draft = undefined; this.error(error); }
    this.changed();
  }
  render(container: HTMLElement) {
    const section = (title: string) => { const result = node('section'); result.className = 'settings-section'; result.append(node('h2', title)); return result; };
    if (this.message) { const status = node('p', this.message); status.setAttribute('role', 'alert'); container.append(status); }
    if (this.busy) { const status = node('p', 'Processing…'); status.setAttribute('role', 'status'); container.append(status); }
    const add = section(this.draft ? 'Import preview' : 'Add route');
    if (!this.draft) {
      const setup = node('div'); setup.className = 'button-stack';
      for (const [title, url] of [['Set up Proton', 'https://account.protonvpn.com/downloads'], ['Set up Windscribe', 'https://windscribe.com/myaccount#configgenerator-wireguard']]) {
        const link = node('a', title); link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer'; setup.append(link);
      }
      const file = node('input'); file.type = 'file'; file.hidden = true;
      file.onchange = () => {
        const selected = file.files?.[0], generation = this.generation; file.value = '';
        if (!selected || this.busy) return;
        if (selected.size > APP_ROUTE_LIMIT) { this.error(new AppRouteError('SIZE')); this.changed(); return; }
        this.busy = true; this.changed();
        this.work = selected.arrayBuffer().then(bytes => { if (generation === this.generation) return this.preview(new Uint8Array(bytes)); })
          .catch(() => { if (generation === this.generation) { this.error(new AppRouteError('TEXT')); this.changed(); } })
          .finally(() => { this.busy = false; this.changed(); });
      };
      const importFile = button('Import file (fallback)', () => file.click()); importFile.disabled = this.busy || !this.routes || this.routes.length >= 8;
      const manual = button(this.manual ? 'Close manual entry' : 'Paste / enter manually', () => { this.manual = !this.manual; this.input = ''; this.changed(); }); manual.disabled = this.busy || !this.routes || this.routes.length >= 8;
      setup.append(file, importFile, manual); add.append(setup);
      if (this.manual) {
        const field = node('label'); field.className = 'name-field';
        const input = node('input'); input.type = 'password'; input.autocomplete = 'off'; input.spellcheck = false; input.maxLength = APP_ROUTE_LIMIT;
        input.value = this.input ? '•'.repeat(Math.min(this.input.length, 64)) : ''; let pasted = !!this.input;
        field.append(node('span', 'Route configuration'), input);
        // Password inputs strip line breaks. Capture a multiline paste in the
        // private draft and show only an opaque placeholder until Preview.
        input.onpaste = event => {
          event.preventDefault(); const text = event.clipboardData?.getData('text') ?? '';
          if (new TextEncoder().encode(text).length > APP_ROUTE_LIMIT) { this.input = ''; input.value = ''; this.error(new AppRouteError('SIZE')); this.changed(); return; }
          this.input = text; pasted = true; input.value = '•'.repeat(Math.min(text.length, 64)); input.select(); preview.disabled = !text;
        };
        input.onfocus = () => { if (pasted) input.select(); };
        input.oninput = () => { this.input = input.value.includes('•') ? '' : input.value; pasted = false; preview.disabled = !this.input; };
        const preview = button('Preview import', () => { if (this.input) void this.preview(this.input); }); preview.disabled = !this.input || this.busy;
        add.append(field, preview);
      }
    } else {
      add.append(node('p', `${appRouteTitle(this.draft.kind)} · Endpoint: ${this.draft.endpoint}`),
        ...this.draftPublicKey ? [node('p', `Public key: ${this.draftPublicKey}`)] : [],
        node('p', 'Private keys and credentials: hidden'), node('p', 'Not connected or tested.'));
      const field = node('label'); field.className = 'name-field'; const input = node('input'); input.maxLength = 48; input.value = this.name;
      field.append(node('span', 'Route name'), input);
      const save = button('Save route', () => {
        if (this.busy || !this.draft || !validAppRouteName(this.name.trim())) return;
        const draft = this.draft, name = this.name.trim(); this.busy = true; this.message = ''; this.changed();
        this.work = this.store.add(name, draft).then(routes => { this.routes = routes; this.draft = undefined; this.name = ''; })
          .catch(error => this.error(error)).finally(() => { this.busy = false; this.changed(); });
      }); save.disabled = this.busy || !validAppRouteName(this.name.trim());
      input.oninput = () => { this.name = input.value; save.disabled = this.busy || !validAppRouteName(this.name.trim()); };
      const discard = button('Discard import', () => { if (!this.busy) { this.draft = undefined; this.name = ''; this.changed(); } }); discard.disabled = this.busy;
      add.append(field, save, discard);
    }
    const saved = section('Saved routes');
    if (!this.routes) saved.append(node('p', 'Saved routes unavailable.'), button('Retry', () => { void this.read(); }));
    else if (!this.routes.length) saved.append(node('p', 'No saved routes.'));
    for (const route of this.routes ?? []) {
      const row = node('div'); row.className = 'settings-row'; const copy = node('div'); copy.className = 'row-copy';
      copy.append(node('strong', `${route.name} · ${appRouteTitle(route.kind)}`), node('small', `${route.endpoint}${route.publicKey ? ` · Public key: ${route.publicKey}` : ''} · Saved only · not connected`));
      const remove = button('Delete ' + route.name, () => {
        if (this.busy) return;
        const dialog = document.getElementById('app-dialog') as HTMLDialogElement, content = document.getElementById('app-dialog-content')!;
        const lifetime = new AbortController(); dialog.addEventListener('close', () => lifetime.abort(), { once: true });
        dialog.addEventListener('cancel', event => { if (this.busy) event.preventDefault(); }, { signal: lifetime.signal });
        const heading = node('h2', 'Delete route?'); heading.id = 'app-dialog-title';
        const confirm = button('Delete', () => {
          if (this.busy) return; this.busy = true; confirm.disabled = cancel.disabled = true;
          this.work = this.store.remove(route.id).then(routes => { this.routes = routes; dialog.close(); })
            .catch(error => { this.error(error); content.append(node('p', 'Route could not be deleted. Try again.')); })
            .finally(() => { this.busy = false; confirm.disabled = cancel.disabled = false; this.changed(); });
        });
        const cancel = button('Cancel', () => { if (!this.busy) dialog.close(); });
        content.replaceChildren(heading, node('p', `Delete ${route.name} and its locally stored configuration? This does not revoke it at your VPN or proxy provider or delete your downloaded file.`), cancel, confirm); dialog.showModal();
      }); remove.disabled = this.busy; row.append(copy, remove); saved.append(row);
    }
    container.append(add, saved);
  }
}
