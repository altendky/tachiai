import { modelResource, type AppAvailability, type AppResource, type AppService, type ProviderReads } from './app-config';
import type { AppReplayLength } from './app-services';
import type { Availability, ProviderDataEntry, StreamField } from '../../../build/core/node/tachiai_model_web.js';

// Provider reads for the provider-data store (#1995), as Android builds them:
// the model decides which fields a listing, a refresh, a replay-length read
// and a live check read, so these only pass the provider's answer. Each is
// built when the store's merge runs, with the time of the read.

// What a catalog answer states of one entry (Android's CatalogEntry.providerData).
export interface ProviderEntry { resource: AppResource; title: string; availability?: AppAvailability; scheduledStartMs?: number; durationSeconds?: number;
  broadcastTimes?: { startEpochMs: number; endEpochMs: number } }
const entry = (instance: string, service: AppService, value: ProviderEntry): ProviderDataEntry => ({ instance, service: { kind: service },
  resource: modelResource(value.resource), title: value.title, availability: (value.availability ?? 'UNKNOWN').toLowerCase() as Availability,
  scheduledStartMs: value.scheduledStartMs ?? null, durationSeconds: value.durationSeconds ?? null, broadcastTimes: value.broadcastTimes ?? null });

// A listing's or a lookup's entries.
export const listedReads = (instance: string, service: AppService, entries: readonly ProviderEntry[], readAtMs = Date.now()): ProviderReads =>
  model => entries.map(value => model.providerDataListed(entry(instance, service, value), readAtMs));
// A Refresh metadata answer, with the fields the refresh did not read.
export const refreshedReads = (instance: string, service: AppService, value: ProviderEntry, unread: readonly StreamField[], readAtMs = Date.now()): ProviderReads =>
  model => [model.providerDataRefreshed(entry(instance, service, value), [...unread], readAtMs)];
// Broadcasts' real replay lengths.
export const replayLengthReads = (instance: string, lengths: readonly AppReplayLength[], readAtMs = Date.now()): ProviderReads =>
  model => model.providerDataReplayLengths(instance, lengths.map(length => ({ resource: modelResource(length.resource), seconds: length.seconds })), readAtMs);
// Live channels' live status, each read when its result arrived.
export const liveStatusReads = (instance: string, results: readonly { resource: AppResource; live: boolean; atMs: number }[]): ProviderReads =>
  model => results.map(result => model.providerDataLiveStatus(instance, modelResource(result.resource), result.live, result.atMs));
