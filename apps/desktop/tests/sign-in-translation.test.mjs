// Sign-in page translation on desktop (#1936): the text engine's recognizer
// framing, the recognizer models' download checks, the stored Translate
// checkbox and the reader's capture, recognition, translation and chips
// through the shared core's rules.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { loadCore, loadModel } from '../dist/core.js';
import { SignInSettingsStore } from '../dist/sign-in-settings-store.js';
import { SignInTextReader } from '../dist/sign-in-translation.js';
import { parseLines, TextEngine, TextEngineError } from '../dist/text-engine.js';
import { TextRecognition } from '../dist/text-recognition.js';

const core = loadCore();
const model = loadModel();

// ---- The text engine's recognizer

const u32 = value => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); return bytes; };
const i32 = value => { const bytes = Buffer.alloc(4); bytes.writeInt32LE(value); return bytes; };
const string = value => { const bytes = Buffer.from(value, 'utf8'); return Buffer.concat([u32(bytes.length), bytes]); };
const box = ({ left, top, width, height }) => Buffer.concat([i32(left), i32(top), i32(width), i32(height)]);
const linesBody = lines => Buffer.concat([u32(lines.length), ...lines.map(line => Buffer.concat([string(line.text), box(line.bounds),
  Buffer.from([line.vertical ? 1 : 0]), u32(line.characters.length), ...line.characters.map(character => Buffer.concat([string(character.text), box(character.bounds)]))]))]);
const framed = (id, status, rest = Buffer.alloc(0)) => {
  const body = Buffer.concat([u32(id), Buffer.from([status]), rest]);
  return Buffer.concat([u32(body.length), body]);
};

// Reads a recognizer request as the crate does.
function readRequest(body) {
  let at = 5;
  const next = () => { const value = body.readUInt32LE(at); at += 4; return value; };
  const text = () => { const length = next(), value = body.subarray(at, at + length).toString('utf8'); at += length; return value; };
  const id = body.readUInt32LE(0), op = body[4];
  if (op === 4) return { id, op, detection: text(), recognition: text(), threads: next(), japaneseOnly: body[at] === 1 };
  if (op === 5) {
    const width = next(), height = next(), bytesPerRow = next(), format = body[at++], length = next();
    return { id, op, width, height, bytesPerRow, format, pixels: body.subarray(at, at + length) };
  }
  return { id, op };
}

function fakeProcess(reply) {
  const child = new EventEmitter(), stdout = new PassThrough(), requests = [];
  let buffer = Buffer.alloc(0);
  child.exitCode = null; child.signalCode = null; child.stdout = stdout;
  child.kill = signal => { child.signalCode = signal; queueMicrotask(() => child.emit('exit', null, signal)); };
  child.stdin = new Writable({
    write(chunk, _encoding, callback) {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE(0)) {
        const length = buffer.readUInt32LE(0), request = readRequest(buffer.subarray(4, 4 + length));
        buffer = buffer.subarray(4 + length); requests.push(request);
        const result = reply(request);
        if (result) setImmediate(() => stdout.write(result));
      }
      callback();
    },
    final(callback) { child.exitCode = 0; queueMicrotask(() => child.emit('exit', 0, null)); callback(); },
  });
  child.requests = requests;
  return child;
}

const LINE = { text: 'ログイン', bounds: { left: 10, top: 20, width: 120, height: 40 }, vertical: false,
  characters: [{ text: 'ロ', bounds: { left: 10, top: 20, width: 30, height: 40 } }] };

test('the recognizer is loaded and reads a picture as the crate frames it', async () => {
  const child = fakeProcess(request => request.op === 5 ? framed(request.id, 0, linesBody([LINE])) : framed(request.id, 0));
  const engine = new TextEngine(() => process.execPath, () => {}, 60_000, () => child);
  await engine.loadRecognizer({ detection: '/models/det.onnx', recognition: '/models/rec.onnx' }, 2, true);
  const pixels = new Uint8Array(4 * 3 * 2).fill(255);
  const lines = await engine.recognize({ pixels, width: 3, height: 2, bytesPerRow: 12, format: 'bgra' });
  assert.deepEqual(lines, [LINE]);
  await engine.unloadRecognizer();
  assert.deepEqual(child.requests.map(request => request.op), [4, 5, 6]);
  assert.deepEqual({ ...child.requests[0], id: 0 }, { id: 0, op: 4, detection: '/models/det.onnx', recognition: '/models/rec.onnx', threads: 2, japaneseOnly: true });
  assert.deepEqual([child.requests[1].width, child.requests[1].height, child.requests[1].bytesPerRow, child.requests[1].format], [3, 2, 12, 0]);
  assert.deepEqual(new Uint8Array(child.requests[1].pixels), pixels);
  engine.stop();
});

test('a recognizer the engine cannot run is unsupported, and a failed reading names no text', async () => {
  const child = fakeProcess(request => framed(request.id, request.op === 4 ? 6 : 5));
  const engine = new TextEngine(() => process.execPath, () => {}, 60_000, () => child);
  await assert.rejects(engine.loadRecognizer({ detection: 'd', recognition: 'r' }, 2, true),
    error => error instanceof TextEngineError && error.kind === 'unsupported');
  await assert.rejects(engine.recognize({ pixels: new Uint8Array(4), width: 1, height: 1, bytesPerRow: 4, format: 'rgba' }),
    error => error instanceof TextEngineError && error.kind === 'recognize');
  engine.stop();
});

test('recognized lines that do not fit their answer are refused', () => {
  const body = Buffer.concat([u32(1), Buffer.from([0]), linesBody([LINE])]);
  assert.deepEqual(parseLines(body), [LINE]);
  assert.equal(parseLines(body.subarray(0, body.length - 1)), undefined);
  assert.equal(parseLines(Buffer.concat([u32(1), Buffer.from([0]), u32(1_000_000)])), undefined);
});

// ---- The recognizer's models

test('recognizer models are downloaded only as the core allows, and wrong files are never kept', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tachiai-recognition-'));
  try {
    const asked = [];
    const fetch = async (url, _signal, redirect) => {
      asked.push({ url, cdn: redirect('https://cdn-lfs-cn-1.modelscope.cn/file'), elsewhere: redirect('https://example.com/file') });
      const body = Buffer.from('not the model');
      return { status: 200, length: body.length, body: (async function* () { yield body; })() };
    };
    const engine = { loadRecognizer: async () => assert.fail('no model was installed'), recognize: async () => [], unloadRecognizer: async () => {} };
    const recognition = new TextRecognition(core, root, fetch, engine);
    const frame = { pixels: new Uint8Array(4), width: 1, height: 1, bytesPerRow: 4, format: 'bgra' };
    // Nothing is fetched unless a checkbox or switch allows it.
    await assert.rejects(recognition.recognize(frame, false));
    assert.equal(asked.length, 0);
    await assert.rejects(recognition.recognize(frame, true));
    const set = core.frameTextModelSet();
    assert.ok(asked.length >= 1);
    for (const request of asked) {
      assert.ok(set.files.some(file => file.url === request.url));
      assert.equal(request.cdn, true);
      assert.equal(request.elsewhere, false);
    }
    const leftover = existsSync(join(root, set.directory)) ? readdirSync(join(root, set.directory)) : [];
    assert.deepEqual(leftover, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// ---- The stored checkbox

test('the Translate checkbox is off the first time, then as this device left it', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'tachiai-sign-in-settings-'));
  try {
    const store = new SignInSettingsStore(directory, () => model);
    assert.equal(await store.translate(), false);
    await store.setTranslate(true);
    assert.equal(await new SignInSettingsStore(directory, () => model).translate(), true);
    const stored = JSON.parse(readFileSync(join(directory, 'model-sign-in-settings.json'), 'utf8'));
    assert.equal(stored.translate, true);
    await store.setTranslate(false);
    assert.equal(await store.translate(), false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('an unreadable stored checkbox shows off and is left in place', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'tachiai-sign-in-settings-'));
  try {
    const file = join(directory, 'model-sign-in-settings.json');
    writeFileSync(file, '{ not json');
    const store = new SignInSettingsStore(directory, () => model);
    assert.equal(await store.translate(), false);
    await store.setTranslate(true);
    assert.equal(readFileSync(file, 'utf8'), '{ not json');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

// ---- The reader

const waitFor = async (check, ms = 8_000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw Error('timed out');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};

function readerFixture({ lines = [[LINE]], capture } = {}) {
  const shown = [], logs = [], pictures = [];
  let calls = 0;
  const page = {
    pageSize: () => ({ width: 400, height: 300 }),
    capture: capture ?? (async (width, height) => {
      const pixels = new Uint8Array(width * height * 4).fill(255);
      pictures.push({ width, height });
      return { pixels, width, height };
    }),
  };
  const recognize = async () => lines[Math.min(calls++, lines.length - 1)].map(line => ({ ...line }));
  const translations = new Map();
  const makeTranslator = () => ({
    cached: text => translations.get(text) ?? null,
    translate: async text => { const value = text === 'ログイン' ? 'Log in' : null; if (value) translations.set(text, value); return value; },
  });
  const reader = new SignInTextReader(core, recognize, makeTranslator, value => shown.push(value), line => logs.push(line));
  return { reader, page, shown, logs, pictures, recognized: () => calls };
}

test('a checked page is captured once settled, read, translated and shown as chips', async () => {
  const { reader, page, shown, logs, pictures } = readerFixture();
  reader.start(page);
  await waitFor(() => shown.some(value => value?.chips.some(chip => chip.text === 'Log in')));
  const size = core.signInTextCaptureSize(400, 300);
  assert.deepEqual(pictures[0], { width: size.width, height: size.height });
  const last = shown.findLast(value => value);
  assert.equal(last.width, size.width);
  assert.equal(last.height, size.height);
  reader.stop();
  assert.equal(shown.at(-1), undefined);
  assert.equal(reader.running, false);
  // Only the core's closed lines: never the page's text or its translation.
  assert.ok(logs.length > 0);
  for (const line of logs) assert.ok(!line.includes('ログイン') && !line.includes('Log in'), line);
});

test('a page that moved removes its chips until it is read again', async () => {
  const { reader, page, shown } = readerFixture();
  reader.start(page);
  await waitFor(() => shown.some(value => value?.chips.length));
  const before = shown.length;
  reader.pageChanged('loadStarted');
  assert.equal(shown.length, before + 1);
  assert.equal(shown.at(-1), undefined);
  reader.pageChanged('loaded');
  await waitFor(() => shown.at(-1)?.chips.length > 0);
  reader.stop();
});

test('a capture that fails is logged without detail and shows nothing', async () => {
  const { reader, page, shown, logs } = readerFixture({ capture: async () => undefined });
  reader.start(page);
  await waitFor(() => logs.includes(core.signInTextFailedLine('capture')));
  assert.deepEqual(shown.filter(Boolean), []);
  reader.stop();
});
