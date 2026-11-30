// The route tests find route processes by parent and executable name. Linux
// and macOS match the command line with pgrep; Windows has no pgrep, so
// PowerShell lists them by parent process id there.
import { execFileSync } from 'node:child_process';

// The route processes' file name on this platform.
export const executable = name => process.platform === 'win32' ? `${name}.exe` : name;

export function childPids(parent, name) {
  try {
    const output = process.platform === 'win32'
      ? execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `Get-CimInstance Win32_Process -Filter "ParentProcessId=${Number(parent)} AND Name='${executable(name)}'" | ForEach-Object { $_.ProcessId }`],
      { encoding: 'utf8' })
      : execFileSync('pgrep', ['-P', String(parent), '-f', `/${name}$`], { encoding: 'utf8' });
    return output.split(/\r?\n/).filter(Boolean).map(Number);
  } catch { return []; }
}
