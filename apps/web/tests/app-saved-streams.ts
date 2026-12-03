import type { Page } from '@playwright/test';

// New setups start without configured streams, as on Android (#967). Tests
// that need streams save these, the former built-in ones, as a user's saved
// setup would hold them. The default instances' A/B choice was ABEMA News
// and Izgonnabemei. The built-in Twitch live entries named a login, which
// the shared picker refuses as unsupported, as Android does (#991), so these
// name broadcasters instead, with the titles the built-in entries showed.
export const SAVED_STREAMS = {
  abema: [
    { id: '75bd57ba-c5fc-3463-bd77-095104506aa6', title: 'ABEMA · News · Live', resource: { kind: 'channel', identity: 'abema-news', intent: 'CHANNEL' }, availability: 'UNKNOWN' },
    { id: 'a7a67d48-ec3a-3010-86ae-83488418b3f5', title: 'ABEMA · Sumo · Replay', resource: { kind: 'episode', identity: '394-72_s10_p8529', intent: 'VIDEO' }, availability: 'UNKNOWN' },
  ],
  twitch: [
    { id: '2c20ce41-4509-3e0e-9fb0-70b587271f95', title: 'Izgonnabemei · Live', resource: { kind: 'broadcaster', identity: '100000001', intent: 'CHANNEL' }, availability: 'UNKNOWN' },
    { id: '34dea2b1-eefd-3337-a9d1-b9171cd0cdae', title: 'Chillhop Radio · Live', resource: { kind: 'broadcaster', identity: '100000002', intent: 'CHANNEL' }, availability: 'UNKNOWN' },
    { id: '4b8ebc48-a448-39fd-be0f-02aaee86a7da', title: 'Virtual Japan · Live', resource: { kind: 'broadcaster', identity: '123', intent: 'CHANNEL' }, availability: 'UNKNOWN' },
    { id: 'a26c30c2-1f45-34c1-a8f2-e5c6b1da6a09', title: 'Twitch · Rocket League · Replay', resource: { kind: 'video', identity: '2080217716', intent: 'VIDEO' }, availability: 'UNKNOWN' },
  ],
} as const;

// Module source that gives a config these streams and the former default
// A/B choice. Use inside a store.change callback, where `name` is the config.
export const withSavedStreams = (name: string) => `{ const saved = ${JSON.stringify(SAVED_STREAMS)};
  ${name}.providers[0].streams = structuredClone(saved.abema); ${name}.providers[1].streams = structuredClone(saved.twitch);
  ${name}.assignments = { A: { itemId: saved.abema[0].id, instanceId: ${name}.providers[0].id }, B: { itemId: saved.twitch[0].id, instanceId: ${name}.providers[1].id } }; }`;

// Saves them into the page's setup, as a user's earlier session would have.
export async function saveStreams(page: Page): Promise<void> {
  await page.evaluate(async saved => {
    const { AppConfigStore } = await import('/harness/src/app-config.ts');
    await new AppConfigStore().change(config => {
      config.providers[0].streams = structuredClone(saved.abema) as any; config.providers[1].streams = structuredClone(saved.twitch) as any;
      config.assignments = { A: { itemId: saved.abema[0].id, instanceId: config.providers[0].id }, B: { itemId: saved.twitch[0].id, instanceId: config.providers[1].id } };
      return config;
    });
  }, SAVED_STREAMS);
}
