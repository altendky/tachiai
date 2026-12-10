import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { expect, test } from '@playwright/test';
import { formatCodec, playheadFormat } from '../src/formats';
import type { TimingCore } from '../src/player';

// The web's copy of the shared core's codec rule and format limits, which the
// ABEMA provider frame uses because it cannot compile the core, must give every
// one of the core's own answers (#1495).
const core: TimingCore = createRequire(import.meta.url)('../../../build/core/node/tachiai_core_web.js');
const vectors = (path: string) => JSON.parse(readFileSync(new URL(`../../../conformance/${path}.json`, import.meta.url), 'utf8'));

test('the web copy of quality_codec_of_codecs gives the core answers', () => {
  const suite = vectors('viewer/quality/codec-of-codecs');
  const failed = suite.cases.flatMap((item: any) =>
    formatCodec(item.input.codecs, item.input.kind) === item.expected.toUpperCase() ? [] : [item.name]);
  expect(failed).toEqual([]);
  expect(suite.cases.length).toBeGreaterThan(20);
});

test('the web copy keeps the core quality format limits', () => {
  const limits = core.qualityFormatLimits();
  const at = (field: string, value: number, kind: 'video' | 'audio' = 'video') =>
    (playheadFormat({ contentType: kind, codecs: kind === 'video' ? 'avc1.64001f' : 'opus', [field]: value }) as any)?.[
      { bandwidth: 'declaredBitrateBps', width: 'width', frameRate: 'frameRate', channelsCount: 'channelCount',
        audioSamplingRate: 'sampleRateHz' }[field]!];
  for (const [field, max, kind] of [['bandwidth', limits.bitrateMaxBps, 'video'], ['width', limits.sizeMax, 'video'],
    ['frameRate', limits.frameRateMax, 'video'], ['channelsCount', limits.channelsMax, 'audio'],
    ['audioSamplingRate', limits.sampleRateMaxHz, 'audio']] as const) {
    expect(at(field, max, kind)).toBe(max);
    expect(at(field, max + 1, kind)).toBeUndefined();
  }
});
