import { mountSharedViewer } from './shared-viewer';
import { takePairBootstrap } from './pair-bootstrap';
import type { PairFixture } from './pair';

declare global { interface Window { pair: PairFixture } }

const base = import.meta.env.BASE_URL;
const bootstrap = takePairBootstrap([
  { id: 'a-dash', label: 'Fixture A · DASH', manifest: `${base}media/a/manifest.mpd`, kind: 'fixture' },
  { id: 'a-hls', label: 'Fixture A · HLS', manifest: `${base}media/a/master.m3u8`, kind: 'fixture' },
  { id: 'b-dash', label: 'Fixture B · DASH', manifest: `${base}media/b/manifest.mpd`, kind: 'fixture' },
  { id: 'b-hls', label: 'Fixture B · HLS', manifest: `${base}media/b/master.m3u8`, kind: 'fixture' },
  { id: 'quality-dash', label: 'Quality fixture · DASH', manifest: `${base}media/quality/manifest.mpd`, kind: 'fixture' },
] as const);
window.pair = (await mountSharedViewer(bootstrap)).pair;
