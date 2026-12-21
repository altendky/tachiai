import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { routeEnvironment } from './route-process.js';

// The text engine process (#950): the shared Bergamot translator, built as
// `tachiai-text-engine` (packages/text-engine), which main starts on first
// need and talks to over its stdin and stdout with framed messages (the
// crate's documentation has their layout). It has no network code and
// writes no files; it reads only the model files main names. Its stderr is
// discarded, and its failures are kinds without text or paths. It ends after
// an idle period, which frees its models' memory, and with the app; a crash
// ends only it, and every loaded model is then forgotten (`ended`).

const OP_LOAD = 1, OP_TRANSLATE = 2, OP_UNLOAD = 3;
// Its answers' status bytes.
const STATUS = ['ok', 'modelLoad', 'translate', 'notLoaded', 'malformed'] as const;
export type TextEngineFailure = Exclude<(typeof STATUS)[number], 'ok'> | 'ended';
// The crate's FRAME_MAX_BYTES.
const FRAME_MAX_BYTES = 64 * 1024 * 1024;
// An idle engine ends after this long, freeing its memory; the next text
// starts it again and loads its model (about 100 ms).
export const TEXT_ENGINE_IDLE_MS = 60_000;
// After its input ends, how long it has to exit before it is killed.
const STOP_GRACE_MS = 2_000;

// A failure of one request, named by its kind only.
export class TextEngineError extends Error {
  constructor(readonly kind: TextEngineFailure) { super(kind); }
}

// The files of one model, as paths on this device.
export interface TextEngineFiles { model: string; shortlist: string; sourceVocabulary: string; targetVocabulary: string }

type Spawn = (path: string) => Pick<ChildProcess, 'stdin' | 'stdout' | 'on' | 'kill' | 'exitCode' | 'signalCode'>;
const spawnEngine: Spawn = path => nodeSpawn(path, [], { stdio: ['pipe', 'pipe', 'ignore'], env: routeEnvironment(), windowsHide: true });

interface Pending { resolve: (texts: string[]) => void; reject: (error: TextEngineError) => void }

const encoder = new TextEncoder(), decoder = new TextDecoder('utf-8', { fatal: true });
const u32 = (value: number) => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); return bytes; };
const text = (value: string) => { const bytes = encoder.encode(value); return Buffer.concat([u32(bytes.length), bytes]); };

// A request's frame.
export function requestFrame(id: number, op: number, fields: readonly string[], texts?: readonly string[]): Buffer {
  const body = Buffer.concat([u32(id), Buffer.from([op]), ...fields.map(text),
    ...(texts ? [u32(texts.length), ...texts.map(text)] : [])]);
  return Buffer.concat([u32(body.length), body]);
}

// An answer's body: its id, status and any translations, or undefined when it
// cannot be read.
export function parseAnswer(body: Buffer): { id: number; status: number; texts?: string[] } | undefined {
  if (body.length < 5) return undefined;
  const id = body.readUInt32LE(0), status = body[4];
  if (body.length === 5) return { id, status };
  let at = 5;
  const next = () => { if (at + 4 > body.length) throw Error(); const value = body.readUInt32LE(at); at += 4; return value; };
  try {
    const count = next(), texts: string[] = [];
    if (count > (body.length - at) / 4) return undefined;
    for (let index = 0; index < count; index++) {
      const length = next(); if (at + length > body.length) return undefined;
      texts.push(decoder.decode(body.subarray(at, at + length))); at += length;
    }
    return at === body.length ? { id, status, texts } : undefined;
  } catch { return undefined; }
}

export class TextEngine {
  private child?: ReturnType<Spawn>;
  private buffer = Buffer.alloc(0);
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private idle?: ReturnType<typeof setTimeout>;
  // `path` names the binary, which may be missing (an unsupported build);
  // `ended` runs whenever a started engine ends, so its models are forgotten.
  constructor(private readonly path: () => string | undefined, private readonly ended: () => void,
    private readonly idleMs = TEXT_ENGINE_IDLE_MS, private readonly spawn: Spawn = spawnEngine) {}

  // Whether this build has the engine.
  get available(): boolean { const path = this.path(); return !!path && existsSync(path); }
  get running(): boolean { return !!this.child; }

  load(key: string, files: TextEngineFiles): Promise<void> {
    return this.send(OP_LOAD, [key, files.model, files.shortlist, files.sourceVocabulary, files.targetVocabulary]).then(() => {});
  }

  translate(key: string, texts: readonly string[]): Promise<string[]> {
    return this.send(OP_TRANSLATE, [key], texts).then(translations => {
      if (translations.length !== texts.length) throw new TextEngineError('malformed');
      return translations;
    });
  }

  // Unloading an engine that is not running has nothing to do.
  unload(key: string): Promise<void> {
    if (!this.child) return Promise.resolve();
    return this.send(OP_UNLOAD, [key]).then(() => {});
  }

  // Ends the engine: its input closes, and it is killed if it does not exit.
  stop(): void {
    const child = this.child; if (!child) return;
    this.finish(child);
    try { child.stdin?.end(); } catch { /* Already gone. */ }
    const kill = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }, STOP_GRACE_MS);
    kill.unref?.();
  }

  private send(op: number, fields: readonly string[], texts?: readonly string[]): Promise<string[]> {
    return new Promise((resolve, reject) => {
      const child = this.child ?? this.start();
      if (!child?.stdin) { reject(new TextEngineError('ended')); return; }
      if (this.idle) { clearTimeout(this.idle); this.idle = undefined; }
      const id = this.nextId; this.nextId = this.nextId >= 0xffff_fff0 ? 1 : this.nextId + 1;
      const frame = requestFrame(id, op, fields, texts);
      if (frame.length - 4 > FRAME_MAX_BYTES) { reject(new TextEngineError('malformed')); return; }
      this.pending.set(id, { resolve, reject });
      child.stdin.write(frame, error => { if (error) this.fail(child); });
    });
  }

  private start(): ReturnType<Spawn> | undefined {
    const path = this.path();
    if (!path || !existsSync(path)) return undefined;
    let child: ReturnType<Spawn>;
    try { child = this.spawn(path); } catch { return undefined; }
    this.child = child; this.buffer = Buffer.alloc(0);
    child.stdout?.on('data', (chunk: Buffer) => this.receive(child, chunk));
    child.stdin?.on('error', () => this.fail(child));
    child.on('error', () => this.fail(child));
    child.on('exit', () => this.fail(child));
    return child;
  }

  private receive(child: ReturnType<Spawn>, chunk: Buffer): void {
    if (child !== this.child) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32LE(0);
      if (length > FRAME_MAX_BYTES) { this.fail(child); return; }
      if (this.buffer.length < 4 + length) return;
      const body = this.buffer.subarray(4, 4 + length); this.buffer = this.buffer.subarray(4 + length);
      const answer = parseAnswer(body), waiting = answer && this.pending.get(answer.id);
      // An answer that cannot be read, or to no request, means the stream cannot be followed.
      if (!answer || !waiting) { this.fail(child); return; }
      this.pending.delete(answer.id);
      if (answer.status === 0) waiting.resolve(answer.texts ?? []);
      else waiting.reject(new TextEngineError(STATUS[answer.status] && answer.status > 0 ? STATUS[answer.status] as TextEngineFailure : 'malformed'));
    }
    if (!this.pending.size && this.child === child) {
      this.idle = setTimeout(() => { this.idle = undefined; if (!this.pending.size) this.stop(); }, this.idleMs);
      this.idle.unref?.();
    }
  }

  // The engine ended or cannot be followed: every request waiting on it fails.
  private fail(child: ReturnType<Spawn>): void {
    if (child !== this.child) return;
    this.finish(child);
    try { child.kill('SIGKILL'); } catch { /* Already gone. */ }
  }

  private finish(child: ReturnType<Spawn>): void {
    if (child !== this.child) return;
    this.child = undefined; this.buffer = Buffer.alloc(0);
    if (this.idle) { clearTimeout(this.idle); this.idle = undefined; }
    const waiting = [...this.pending.values()]; this.pending.clear();
    for (const request of waiting) request.reject(new TextEngineError('ended'));
    this.ended();
  }
}
