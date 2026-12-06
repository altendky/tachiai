// The local inspection build (#1207): an unpackaged run that
// scripts/inspect.sh starts on the user's own profile, with Chromium's remote
// debugging on loopback. Packaged builds never read the switch, so no
// installed or CI-published build can turn it on.
export const INSPECT_PORT_VARIABLE = 'TACHIAI_DESKTOP_INSPECT_PORT';

// The remote debugging port, or undefined when inspection is off. Electron
// binds it to 127.0.0.1 only. A value that is not a port is refused rather
// than ignored, so a session never runs without the inspection it asked for.
export function inspectionPort(packaged: boolean, environment: Readonly<Record<string, string | undefined>>): number | undefined {
  if (packaged) return undefined;
  const value = environment[INSPECT_PORT_VARIABLE];
  if (value === undefined || value === '') return undefined;
  if (!/^[1-9][0-9]{0,4}$/.test(value) || Number(value) < 1024 || Number(value) > 65535)
    throw new RangeError(`${INSPECT_PORT_VARIABLE} must be a port from 1024 to 65535`);
  return Number(value);
}
