// The shared core's Node build for tests run in Node, and its client and scope
// (twitch_account_policy), which the synthetic Twitch answers name.
import { createRequire } from 'node:module';
import type { TwitchProofCore } from '../src/twitch-proof';

export const twitchNodeCore: TwitchProofCore = createRequire(import.meta.url)('../../../build/core/node/tachiai_core_web.js');
export const { clientId: TWITCH_PROOF_CLIENT, catalogScope: TWITCH_PROOF_SCOPE } = twitchNodeCore.twitchAccountPolicy();
