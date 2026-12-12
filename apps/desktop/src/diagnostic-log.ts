import { closeSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { IpcMain, WebContents } from 'electron';
import { validDiagnosticEvent, type DiagnosticField, type DiagnosticLimits, type DiagnosticTag } from '#shared/diagnostic-fields';
import { fromAppFrame } from './route-ipc.js';

// The diagnostics bridge's channel. The preload (preload.cts) uses the same name.
export const DIAGNOSTIC_CHANNELS = {
  record: 'tachiai:diagnostics:record',
} as const;

// Under the profile directory (userData): logs/diagnostics.log, and the older
// lines in diagnostics.1.log and diagnostics.2.log.
export const DIAGNOSTIC_LOG_DIRECTORY = 'logs';
export const DIAGNOSTIC_LOG_FILE = 'diagnostics.log';
// Each file stays under 1 MiB; at most three are kept.
export const DIAGNOSTIC_LOG_MAX_BYTES = 1024 * 1024;
export const DIAGNOSTIC_LOG_KEPT = 2;

// The shared core's line formatter (diagnostic_line), which redacts.
export interface DiagnosticCore { diagnosticLine(tag: DiagnosticTag, fields: DiagnosticField[]): string }

export interface DiagnosticOptions {
  maxBytes?: number;
  kept?: number;
  now?: () => Date;
}

// The desktop's diagnostics file (#1206): Android's logcat lines for the same
// provider, playback, route and feed events, each formatted and redacted by
// the shared core and written with its UTC time. Only structured events are
// accepted, never a free-text line. The file is size bounded and rotated; it
// stays on this device and is never uploaded or sent. Writing never throws:
// a diagnostic that cannot be written is dropped.
export class DiagnosticLog {
  readonly path: string;
  private readonly maxBytes: number;
  private readonly kept: number;
  private readonly now: () => Date;
  private size: number | undefined;

  constructor(readonly directory: string, private readonly core: DiagnosticCore, options: DiagnosticOptions = {}) {
    this.path = join(directory, DIAGNOSTIC_LOG_FILE);
    this.maxBytes = options.maxBytes ?? DIAGNOSTIC_LOG_MAX_BYTES;
    this.kept = options.kept ?? DIAGNOSTIC_LOG_KEPT;
    this.now = options.now ?? (() => new Date());
  }

  record(tag: DiagnosticTag, fields: DiagnosticField[]): void {
    let line: string;
    try { line = this.core.diagnosticLine(tag, fields); } catch { return; }
    // The core's lines are one line of printable ASCII; anything else is dropped.
    if (!/^[\x20-\x7e]+$/.test(line)) return;
    this.append(`${this.now().toISOString()} ${line}\n`);
  }

  private rotated(index: number): string { return join(this.directory, DIAGNOSTIC_LOG_FILE.replace(/\.log$/, `.${index}.log`)); }

  private append(text: string): void {
    try {
      const bytes = Buffer.byteLength(text);
      if (this.size === undefined) {
        mkdirSync(this.directory, { recursive: true, mode: 0o700 });
        try { this.size = statSync(this.path).size; } catch { this.size = 0; }
      }
      if (this.size > 0 && this.size + bytes > this.maxBytes) this.rotate();
      const fd = openSync(this.path, 'a', 0o600);
      try { writeSync(fd, text); } finally { closeSync(fd); }
      this.size += bytes;
    } catch {
      // Read the size again next time.
      this.size = undefined;
    }
  }

  private rotate(): void {
    if (this.kept <= 0) rmSync(this.path, { force: true });
    else {
      rmSync(this.rotated(this.kept), { force: true });
      for (let index = this.kept - 1; index >= 1; index--) {
        try { renameSync(this.rotated(index), this.rotated(index + 1)); } catch {}
      }
      renameSync(this.path, this.rotated(1));
    }
    this.size = 0;
  }
}

// Registers the bridge's handler. Like the routes bridge, a call is refused
// unless it comes from the app's top frame with exactly one of the page's
// tags (the core's diagnostic_page_tags) and its structured fields
// (validDiagnosticEvent); the core checks them again.
export function installDiagnosticIpc(ipc: IpcMain, appWindows: ReadonlySet<WebContents>, log: Pick<DiagnosticLog, 'record'>,
  tags: readonly DiagnosticTag[], limits: DiagnosticLimits): void {
  ipc.handle(DIAGNOSTIC_CHANNELS.record, (event, ...args: unknown[]) => {
    if (!fromAppFrame(event, appWindows) || args.length !== 2 || !validDiagnosticEvent(limits, tags, args[0], args[1])) throw Error('Refused');
    log.record(args[0] as DiagnosticTag, args[1]);
    return { ok: true };
  });
}
