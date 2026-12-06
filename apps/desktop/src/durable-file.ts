import { open } from 'node:fs/promises';

// Durable writes for the stores that replace a former file (#991 migrations).
// A renamed file whose data was never flushed can be empty after a power cut,
// and once the former file is deleted nothing else holds the record.

// Writes a new file (it must not exist yet) and flushes its data to disk.
export async function writeSynced(file: string, data: Uint8Array, mode = 0o600): Promise<void> {
  const handle = await open(file, 'wx', mode);
  try { await handle.writeFile(data); await handle.sync(); } finally { await handle.close(); }
}

// Flushes a directory's entries, such as a completed rename, to disk. Windows
// cannot open a directory for this, and NTFS journals the rename itself.
export async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}
