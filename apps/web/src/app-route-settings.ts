import { AppRouteError, APP_ROUTE_UNREADABLE, appRouteHelp, appRouteKindUnavailable, appRouteLabel, appRouteRefusal, appRouteTitle, parseAppRoute, validAppRouteName, APP_ROUTE_KINDS,
  type AppRouteImport, type AppRouteKind } from './app-route-profile';
import type { TachiaiModel } from './app-model';
import { loadAppModel } from './app-model-loader';
import { AppRouteStore, type AppRouteSummary } from './app-route-store';
import { desktopAppRoutes } from './app-route-desktop';
import type { PickerCore } from './app-picker';
import { BEFORE_CORE, renderText } from './core-text';
import type { RouteSettingsLine, SettingsLine } from '../../../build/core/web/tachiai_core_web.js';

const node = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) => { const value = document.createElement(tag); if (text !== undefined) value.textContent = text; return value; };
const button = (title: string, run: () => void) => { const value = node('button', title); value.type = 'button'; value.onclick = run; return value; };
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
  // info shows a titled help dialog, as the app's other Info controls do;
  // core is the shared core once loaded, whose English the screen shows
  // (#1317), as Android's does.
  constructor(private readonly changed: () => void, private readonly info: (title: string, text: string) => void = () => {},
    private readonly core: () => PickerCore | undefined = () => undefined) {
    this.store.subscribe(() => { void this.read(); }); void this.read();
  }
  summaries(): readonly AppRouteSummary[] { return this.routes ?? []; }
  get pending(): boolean { return this.busy; }
  async whenIdle(): Promise<void> { await this.work?.catch(() => {}); }
  label(id: string): string { return this.routes?.find(route => route.id === id)?.name ?? this.saySettings({ kind: 'savedRouteUnavailable' }, BEFORE_CORE.savedRouteUnavailable); }
  private say(line: RouteSettingsLine, before = '') { const core = this.core(); return core ? renderText(core.routeSettingsText(line)) : before; }
  private saySettings(line: SettingsLine, before = '') { const core = this.core(); return core ? renderText(core.settingsText(line)) : before; }
  // The core's Routes help (Android's), naming the kinds this app imports.
  async help(): Promise<string> { return appRouteHelp(await loadAppModel(), offered()); }
  leave() { this.generation++; this.draft = undefined; this.input = this.name = ''; this.manual = false; if (this.routes) this.message = ''; }
  // A file or paste over the limit, before the model reads it, in the core's English.
  private tooLarge() {
    const generation = this.generation;
    void loadAppModel().then(model => { if (generation === this.generation) { this.error(appRouteRefusal(model, 'size', offered())); this.changed(); } },
      () => { if (generation === this.generation) { this.message = this.unreadable(); this.changed(); } });
  }
  private error(error: AppRouteError) { this.message = error.message; }
  // Android's unreadable configuration: the model's text
  // (route_import_unreadable_text), or its copy if the model did not load.
  private unreadable() { return this.model ? renderText(this.model.routeImportUnreadableText()) : APP_ROUTE_UNREADABLE; }
  private async read() {
    const generation = ++this.readGeneration;
    try {
      const [routes, model] = await Promise.all([this.store.summaries(), loadAppModel()]);
      if (generation === this.readGeneration) { this.routes = routes; this.model = model; if (this.readFailed) this.message = ''; this.readFailed = false; }
    }
    // Android's line for saved routes that could not be read.
    catch { if (generation === this.readGeneration) {
      this.routes = undefined; this.message = this.say({ kind: 'savedRoutesUnreadable' }, BEFORE_CORE.savedRoutesUnreadable); this.readFailed = true;
    } }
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
      this.draft = draft; this.name = ''; this.message = this.say({ kind: 'reviewBeforeSaving' });
    } catch (error) {
      // An unexpected failure reads as Android's unreadable configuration.
      if (generation !== this.generation) return; this.draft = undefined; this.message = error instanceof AppRouteError ? error.message : this.unreadable();
    }
    this.changed();
  }
  render(container: HTMLElement) {
    const section = (title: string) => { const result = node('section'); result.className = 'settings-section'; result.append(node('h2', title)); return result; };
    if (this.message) { const status = node('p', this.message); status.setAttribute('role', 'alert'); container.append(status); }
    // The rest waits for the core's English.
    if (!this.core()) return;
    const say = (line: RouteSettingsLine) => this.say(line), saySettings = (line: SettingsLine) => this.saySettings(line);
    if (this.busy) { const status = node('p', say({ kind: 'processing' })); status.setAttribute('role', 'status'); container.append(status); }
    const add = section(this.draft ? say({ kind: 'importPreview' }) : saySettings({ kind: 'addRoute' }));
    const help = (title: string, text: string) => {
      const control = button('ⓘ', () => this.info(title, text)); control.className = 'icon-button'; control.setAttribute('aria-label', saySettings({ kind: 'infoAbout', title })); return control;
    };
    if (!this.draft) {
      const setup = node('div'); setup.className = 'button-stack';
      // Android's setup buttons open the provider's page, each with its steps in Info.
      // Their pages are the shared core's (route_setup_url).
      const core = this.core()!;
      for (const [title, url, info, steps, unavailable] of [
        [say({ kind: 'setUpProton' }), core.routeSetupUrl('proton'), say({ kind: 'protonSetup' }), say({ kind: 'protonSetupHelp' }), say({ kind: 'protonUnavailable' })],
        [say({ kind: 'setUpWindscribe' }), core.routeSetupUrl('windscribe'), say({ kind: 'windscribeSetup' }), say({ kind: 'windscribeSetupHelp' }),
          say({ kind: 'windscribeUnavailable' })]]) {
        const row = node('div'); row.className = 'setup-row';
        const open = button(title, () => { if (!window.open(url, '_blank', 'noopener,noreferrer') && !desktopAppRoutes()) { this.message = unavailable; this.changed(); } });
        open.disabled = this.busy; row.append(open, help(info, steps)); setup.append(row);
      }
      const file = node('input'); file.type = 'file'; file.hidden = true;
      file.onchange = () => {
        const selected = file.files?.[0], generation = this.generation; file.value = '';
        if (!selected || this.busy) return;
        this.busy = true; this.changed();
        // The model's import limit, before the file is read.
        this.work = loadAppModel().then(model => {
          if (generation !== this.generation) return;
          if (selected.size > model.modelLimits().routeImportLimit) { this.tooLarge(); return; }
          return selected.arrayBuffer().then(bytes => { if (generation === this.generation) return this.preview(new Uint8Array(bytes)); });
        })
          .catch(() => { if (generation === this.generation) { this.message = this.unreadable(); this.changed(); } })
          .finally(() => { this.busy = false; this.changed(); });
      };
      // As on Android, the route limit is reported when saving.
      const importFile = button(say({ kind: 'importFile' }), () => file.click()); importFile.disabled = this.busy;
      const manual = button(say({ kind: this.manual ? 'closeManualEntry' : 'enterManually' }), () => { this.manual = !this.manual; this.input = ''; this.changed(); }); manual.disabled = this.busy;
      manual.className = 'text-button';
      setup.append(file, importFile, manual); add.append(setup);
      if (this.manual) {
        const heading = node('div'); heading.className = 'section-heading'; heading.append(node('h2', say({ kind: 'manualImport' })), help(say({ kind: 'manualImport' }), say({ kind: 'manualImportHelp' }))); add.append(heading);
        const field = node('label'); field.className = 'name-field';
        const input = node('input'); input.type = 'password'; input.autocomplete = 'off'; input.spellcheck = false;
        if (this.model) input.maxLength = this.model.modelLimits().routeImportLimit;
        input.value = this.input ? '•'.repeat(Math.min(this.input.length, 64)) : ''; let pasted = !!this.input;
        // Android's label: the offered kinds' formats.
        field.append(node('span', this.model ? appRouteLabel(this.model, offered()) : ''), input);
        // Password inputs strip line breaks. Capture a multiline paste in the
        // private draft and show only an opaque placeholder until Preview.
        input.onpaste = event => {
          event.preventDefault(); const text = event.clipboardData?.getData('text') ?? '';
          // Over the model's import limit; before the model loads, Preview's parse refuses it.
          const limit = this.model?.modelLimits().routeImportLimit;
          if (limit !== undefined && new TextEncoder().encode(text).length > limit) { this.input = ''; input.value = ''; this.tooLarge(); return; }
          this.input = text; pasted = true; input.value = '•'.repeat(Math.min(text.length, 64)); input.select(); preview.disabled = !text;
        };
        input.onfocus = () => { if (pasted) input.select(); };
        input.oninput = () => { this.input = input.value.includes('•') ? '' : input.value; pasted = false; preview.disabled = !this.input; };
        const preview = button(say({ kind: 'previewImport' }), () => { if (this.input) void this.preview(this.input); }); preview.disabled = !this.input || this.busy;
        add.append(field, preview);
      }
    } else {
      const heading = add.querySelector('h2')!, row = node('div'); row.className = 'section-heading';
      heading.replaceWith(row); row.append(heading, help(say({ kind: 'savingRoute' }), say({ kind: 'savingRouteHelp' })));
      add.append(node('p', `${this.model ? appRouteTitle(this.model, this.draft.kind) : ''} · ${say({ kind: 'endpoint', endpoint: this.draft.endpoint })}`),
        ...this.draft.publicKey ? [node('p', say({ kind: 'publicKey', key: this.draft.publicKey }))] : [],
        node('p', say({ kind: 'credentialsHidden' })), node('p', say({ kind: 'notConnected' })));
      const field = node('label'); field.className = 'name-field'; const input = node('input'); input.value = this.name;
      if (this.model) input.maxLength = this.model.modelLimits().maxRouteName;
      field.append(node('span', say({ kind: 'routeName' })), input);
      const save = button(say({ kind: 'saveRoute' }), () => {
        if (this.busy || !this.draft || !this.model || !validAppRouteName(this.model, this.name.trim())) return;
        const draft = this.draft, name = this.name.trim(); this.busy = true; this.message = ''; this.changed();
        this.work = this.store.add(name, draft).then(routes => {
          this.routes = routes; this.draft = undefined; this.name = ''; this.message = say({ kind: 'saved' });
        }).catch(error => {
          // A kind this desktop build does not run keeps its own message
          // (UX-016); any other failure is Android's save failure.
          this.message = error instanceof AppRouteError && error.category === 'KIND' && this.model ? appRouteKindUnavailable(this.model).message
            : say({ kind: 'saveFailed' });
        }).finally(() => { this.busy = false; this.changed(); });
      }); save.disabled = this.busy || !this.model || !validAppRouteName(this.model, this.name.trim());
      input.oninput = () => { this.name = input.value; save.disabled = this.busy || !this.model || !validAppRouteName(this.model, this.name.trim()); };
      const discard = button(say({ kind: 'discardImport' }), () => { if (!this.busy) { this.draft = undefined; this.name = ''; this.changed(); } }); discard.disabled = this.busy;
      add.append(field, save, discard);
    }
    const saved = section(say({ kind: 'savedRoutes' }));
    if (!this.routes) saved.append(node('p', this.say({ kind: 'savedRoutesUnavailable' }, BEFORE_CORE.savedRoutesUnavailable)), button(saySettings({ kind: 'retry' }), () => { void this.read(); }));
    else if (!this.routes.length) saved.append(node('p', say({ kind: 'noSavedRoutes' })));
    for (const route of this.routes ?? []) {
      const row = node('div'); row.className = 'settings-row'; const copy = node('div'); copy.className = 'row-copy';
      copy.append(node('strong', `${route.name} · ${this.model ? appRouteTitle(this.model, route.kind) : ''}`), node('small', [route.endpoint, ...route.publicKey ? [say({ kind: 'publicKey', key: route.publicKey })] : [], say({ kind: 'savedOnly' })].join(' · ')));
      const remove = button(say({ kind: 'deleteRoute', name: route.name }), () => {
        if (this.busy) return;
        const dialog = document.getElementById('app-dialog') as HTMLDialogElement, content = document.getElementById('app-dialog-content')!;
        const lifetime = new AbortController(); dialog.addEventListener('close', () => lifetime.abort(), { once: true });
        dialog.addEventListener('cancel', event => { if (this.busy) event.preventDefault(); }, { signal: lifetime.signal });
        const heading = node('h2', say({ kind: 'deleteRouteQuestion' })); heading.id = 'app-dialog-title';
        const confirm = button(saySettings({ kind: 'delete' }), () => {
          if (this.busy) return; this.busy = true; confirm.disabled = cancel.disabled = true;
          this.work = this.store.remove(route.id).then(routes => { this.routes = routes; this.message = say({ kind: 'deleted' }); })
            .catch(() => { this.message = say({ kind: 'deleteFailed' }); })
            .finally(() => { this.busy = false; confirm.disabled = cancel.disabled = false; dialog.close(); this.changed(); });
        });
        const cancel = button(saySettings({ kind: 'cancel' }), () => { if (!this.busy) dialog.close(); });
        const actions = node('div'); actions.className = 'dialog-actions'; actions.append(cancel, confirm);
        content.replaceChildren(heading, node('p', say({ kind: 'deleteRouteDetail', name: route.name })), actions); dialog.showModal();
      }); remove.disabled = this.busy; row.append(copy, remove); saved.append(row);
    }
    container.append(add, saved);
  }
}
