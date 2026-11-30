// The route tests find route processes by parent and executable name. Linux
// and macOS match the command line with pgrep; Windows has no pgrep, so
// PowerShell lists them there, among all descendants of the parent (the
// process Playwright starts there need not be the one that spawns them).
import { execFileSync } from 'node:child_process';

// The route processes' file name on this platform.
export const executable = name => process.platform === 'win32' ? `${name}.exe` : name;

const WINDOWS_DESCENDANTS = `
$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name
$found = @{}; $queue = [System.Collections.Generic.Queue[int]]::new(); $queue.Enqueue([int]$env:TACHIAI_TEST_PARENT)
while ($queue.Count -gt 0) {
  $current = $queue.Dequeue()
  foreach ($child in $all | Where-Object { $_.ParentProcessId -eq $current -and -not $found.ContainsKey([int]$_.ProcessId) }) {
    $found[[int]$child.ProcessId] = $child.Name; $queue.Enqueue([int]$child.ProcessId)
  }
}
$found.GetEnumerator() | Where-Object { $_.Value -eq $env:TACHIAI_TEST_NAME } | ForEach-Object { $_.Key }`;

export function childPids(parent, name) {
  try {
    const output = process.platform === 'win32'
      ? execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_DESCENDANTS],
        { encoding: 'utf8', env: { ...process.env, TACHIAI_TEST_PARENT: String(Number(parent)), TACHIAI_TEST_NAME: executable(name) } })
      : execFileSync('pgrep', ['-P', String(parent), '-f', `/${name}$`], { encoding: 'utf8' });
    return output.split(/\r?\n/).filter(Boolean).map(Number);
  } catch { return []; }
}
