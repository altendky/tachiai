import type { AppConfig, AppResource, ProviderReads } from './app-config';
import { pickerStreams } from './app-picker';
import { liveStatusReads } from './app-provider-data';
import type { PickerLiveEntry, PickerLiveEvent, PickerLiveLookup, PickerLiveRequest, PickerLiveState, PickerLiveStatus } from '../../../build/core/web/tachiai_core_web.js';

// The picker's live status for Twitch channels (#1223), as Android's
// PickerLiveStatuses: a placeholder until a fresh result arrives, never the
// saved availability; a failed check shows the unknown state. The shared
// core's picker_live_apply decides when to check, the same on every
// platform: this reports the setup reads, whether the picker is in front and
// whether Watch is active, and runs the checks the core asks for. It reads
// Helix through the instance's account and keeps the state for this session
// only. Nothing is written to the setup here; each fresh result also goes to
// record, as a read of the channel's live status for the provider-data store
// (#1995).
export type LiveStatusCore = Pick<typeof import('../../../build/core/web/tachiai_core_web.js'),
  'pickerLiveApply' | 'pickerLiveLookup' | 'pickerLiveStatusText' | 'twitchLiveBatches'>;
export interface LiveStatusReads {
  // Which of these broadcasters (at most 100) are live now.
  liveIds(instanceId: string, ids: string[], signal: AbortSignal): Promise<string[]>;
  // A login alias's broadcaster ID, or undefined when there is no such user.
  liveLogin(instanceId: string, login: string, signal: AbortSignal): Promise<string | undefined>;
}

export class PickerLiveStatuses {
  private state: PickerLiveState | null = null;
  private readonly controller = new AbortController();
  constructor(private readonly reads: LiveStatusReads | undefined, private readonly changed: () => void,
    private readonly now: () => number = Date.now,
    private readonly record: (reads: ProviderReads) => void = () => {}) {}
  // The stream's live status, or undefined when it shows its saved label.
  status(instanceId: string, streamId: string): PickerLiveStatus | undefined {
    return this.state?.entries.find(entry => entry.instance === instanceId && entry.stream === streamId)?.status;
  }
  // The setup was read.
  setup(core: LiveStatusCore, config: AppConfig) {
    this.apply(core, [{ kind: 'setup', streams: pickerStreams(config), nowMs: this.now() }]);
  }
  // Whether the picker is in front and whether Watch is starting or
  // playing; the core checks when the picker becomes visible.
  visible(core: LiveStatusCore, shown: boolean, watching: boolean) {
    const nowMs = this.now();
    this.apply(core, [{ kind: 'watch', active: watching, nowMs }, { kind: 'shown', shown, nowMs }]);
  }
  // The viewer's lookup of a configured broadcaster found it live or not
  // live, by the shared core's rule (#1382); any other failure says nothing.
  viewer(core: LiveStatusCore, instanceId: string, resource: AppResource, lookup: PickerLiveLookup) {
    const live = core.pickerLiveLookup(lookup);
    if (live == null) return;
    this.apply(core, [{ kind: 'viewer', instance: instanceId, resource: { provider: 'twitch', kind: resource.kind, identity: resource.identity,
      intent: resource.intent }, live, nowMs: this.now() }]);
  }
  // Stops the checks still running; their streams stay as they are.
  close() { this.controller.abort(); }
  private apply(core: LiveStatusCore, events: PickerLiveEvent[]) {
    if (this.controller.signal.aborted) return;
    const applied = core.pickerLiveApply(this.state, events);
    const changed = JSON.stringify(applied.state.entries) !== JSON.stringify(this.state?.entries ?? []);
    const previous = this.state?.entries ?? [];
    this.state = applied.state;
    if (changed) this.recordResults(previous, applied.state.entries);
    for (const request of applied.requests) void this.check(core, request);
    if (changed) this.changed();
  }
  // The live and offline results new in entries, as live-status reads.
  private recordResults(previous: readonly PickerLiveEntry[], entries: readonly PickerLiveEntry[]) {
    const known = new Set(previous.map(entry => JSON.stringify(entry)));
    const fresh = entries.filter(entry => (entry.status === 'live' || entry.status === 'offline') && !known.has(JSON.stringify(entry)));
    for (const instance of new Set(fresh.map(entry => entry.instance))) {
      this.record(liveStatusReads(instance, fresh.filter(entry => entry.instance === instance).map(entry => ({
        resource: { kind: entry.resource.kind, identity: entry.resource.identity, intent: entry.resource.intent as AppResource['intent'] },
        live: entry.status === 'live', atMs: entry.atMs }))));
    }
  }
  // One instance's check: its login aliases first, then its broadcasters in
  // reads of at most 100. Any failure leaves its streams unknown.
  private async check(core: LiveStatusCore, request: PickerLiveRequest) {
    const { instance, check } = request, signal = this.controller.signal, reads = this.reads;
    try {
      if (!reads) return;
      const ids = [...request.ids];
      for (const login of request.logins) {
        let id: string | undefined;
        try { id = await reads.liveLogin(instance, login, signal); } catch { id = undefined; }
        if (id !== undefined) ids.push(id);
        this.apply(core, [{ kind: 'resolved', instance, check, login, id: id ?? null }]);
      }
      for (const batch of core.twitchLiveBatches(ids)) {
        let live: string[] | null;
        try { live = await reads.liveIds(instance, batch, signal); } catch { live = null; }
        this.apply(core, [{ kind: 'batch', instance, check, ids: batch, live, nowMs: this.now() }]);
      }
    } finally { this.apply(core, [{ kind: 'ended', instance, check }]); }
  }
}
