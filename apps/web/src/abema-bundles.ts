// Pinned ABEMA public bundle identity, read from the one checked-in manifest.
import bundles from '../../../providers/abema/bundles.json';

type Pin = readonly [name: string, size: number, sha256: string];
const pinsFor = (set: string): readonly Pin[] => Object.freeze(bundles.bundles.flatMap(bundle =>
  bundle.web === set && bundle.name ? [Object.freeze([bundle.name, bundle.size, bundle.sha256] as const)] : []));

export const ABEMA_APP_VERSION: string = bundles.appVersion;
export const ABEMA_APP_PINS = pinsFor('core');
export const ABEMA_APP_STATIC_PINS: readonly Pin[] = Object.freeze([...ABEMA_APP_PINS, ...pinsFor('eme')]);
