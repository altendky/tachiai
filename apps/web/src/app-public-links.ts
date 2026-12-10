import type { AppResource, AppService, AppStream } from './app-config';
import { modelError, wellFormed, type TachiaiModel } from './app-model';
import { loadAppModel } from './app-model-loader';
import { loadCatalogCore, type CatalogCore } from './app-catalog-paging';

type ModelIntent = ReturnType<TachiaiModel['parseAbemaLink']>['resource']['intent'];
const INTENTS: Partial<Record<string, AppResource['intent']>> = { channel: 'CHANNEL', broadcast: 'BROADCAST', video: 'VIDEO', collection: 'COLLECTION' };
const appIntent = (intent: ModelIntent) => INTENTS[intent.kind];

// The model's public-link parsers (Android's, with decision Q2: surrounding
// white space trimmed, any scheme case). A refused link is undefined; a
// string that is not well-formed is refused before it reaches the binding.
export function abemaPublicLink(model: TachiaiModel, input: string): Omit<AppStream, 'id'> | undefined {
  if (!wellFormed(input)) return;
  let entry: ReturnType<TachiaiModel['parseAbemaLink']>;
  try { entry = model.parseAbemaLink(input); } catch (error) { if (modelError(error, 'LinkError')) return; throw error; }
  const intent = appIntent(entry.resource.intent);
  if (!intent) return;
  return { resource: { kind: entry.resource.kind, identity: entry.resource.identity, intent }, title: entry.title, availability: 'UNKNOWN' };
}
export type TwitchPublicInput = { kind: 'login' | 'broadcaster' | 'video'; identity: string };
export function twitchPublicInput(model: TachiaiModel, input: string): TwitchPublicInput | undefined {
  if (!wellFormed(input)) return;
  let parsed: ReturnType<TachiaiModel['parseTwitchInput']>;
  try { parsed = model.parseTwitchInput(input); } catch (error) { if (modelError(error, 'LinkError')) return; throw error; }
  return parsed.kind === 'login' ? { kind: 'login', identity: parsed.login } :
    { kind: parsed.kind === 'videoId' ? 'video' : 'broadcaster', identity: parsed.id };
}

// A Twitch video's unchecked title is the core's (Android's
// twitchUncheckedVideoTitle), loaded with the page's core.
type TitleCore = Pick<CatalogCore, 'twitchUncheckedVideoTitle'>;
let titles: Promise<TitleCore> | undefined;
// Supplies an already loaded core instead, for Node test runs of this source,
// which has no page to load the browser module from.
export function provideTwitchTitles(core: TitleCore): void { titles = Promise.resolve(core); }

// Native's local import contracts: public syntax only, with availability
// left unknown. Twitch login aliases require an authenticated metadata lookup.
export async function localPublicLink(service: AppService, input: string): Promise<Omit<AppStream, 'id'> | undefined> {
  const model = await loadAppModel();
  if (service === 'abema') return abemaPublicLink(model, input);
  const parsed = twitchPublicInput(model, input);
  if (parsed?.kind !== 'video') return;
  const core = await (titles ??= loadCatalogCore());
  return { resource: { kind: 'video', identity: parsed.identity, intent: 'VIDEO' },
    title: core.twitchUncheckedVideoTitle(parsed.identity), availability: 'UNKNOWN' };
}

export const samePublicResource = (a: AppStream['resource'], b: AppStream['resource']) =>
  a.kind === b.kind && a.identity === b.identity && a.intent === b.intent;
