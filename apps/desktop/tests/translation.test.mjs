// Provider text translation on desktop (#950): the text engine process's
// framing and lifecycle, the translation bridge's checks, and the models'
// download, check, load and translation through the shared core's rules.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { loadCore } from '../dist/core.js';
import { APP_ENTRY } from '../dist/policy.js';
import { parseAnswer, requestFrame, TextEngine, TextEngineError } from '../dist/text-engine.js';
import { electronModelFetch, installTranslationIpc, TRANSLATION_CHANNELS } from '../dist/translation-ipc.js';
import { TranslationModels } from '../dist/translation-models.js';

// ---- The text engine

const u32 = value => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); return bytes; };
const string = value => { const bytes = Buffer.from(value, 'utf8'); return Buffer.concat([u32(bytes.length), bytes]); };
const answer = (id, status, texts) => {
  const body = Buffer.concat([u32(id), Buffer.from([status]), ...(texts ? [u32(texts.length), ...texts.map(string)] : [])]);
  return Buffer.concat([u32(body.length), body]);
};

// Reads a request body as the crate does.
function readRequest(body) {
  let at = 5;
  const next = () => { const value = body.readUInt32LE(at); at += 4; return value; };
  const text = () => { const length = next(), value = body.subarray(at, at + length).toString('utf8'); at += length; return value; };
  const id = body.readUInt32LE(0), op = body[4], key = text();
  if (op === 1) return { id, op, key, files: [text(), text(), text(), text()] };
  if (op === 2) { const count = next(); return { id, op, key, texts: Array.from({ length: count }, text) }; }
  return { id, op, key };
}

// A process that answers through `reply(request)`: a status and any texts,
// or undefined to stay silent.
function fakeProcess(reply) {
  const child = new EventEmitter(), stdout = new PassThrough(), requests = [];
  let buffer = Buffer.alloc(0);
  child.exitCode = null; child.signalCode = null; child.stdout = stdout; child.killed = [];
  child.kill = signal => { child.killed.push(signal); child.signalCode = signal; queueMicrotask(() => child.emit('exit', null, signal)); };
  child.stdin = new Writable({
    write(chunk, _encoding, callback) {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE(0)) {
        const length = buffer.readUInt32LE(0), request = readRequest(buffer.subarray(4, 4 + length));
        buffer = buffer.subarray(4 + length); requests.push(request);
        const result = reply(request);
        if (result) setImmediate(() => stdout.write(answer(request.id, result[0], result[1])));
      }
      callback();
    },
    final(callback) { child.exitCode = 0; queueMicrotask(() => child.emit('exit', 0, null)); callback(); },
  });
  child.requests = requests;
  return child;
}

test('requests and answers are framed as the engine crate reads and writes them', () => {
  const frame = requestFrame(7, 2, ['ja-en'], ['大相撲', '']);
  assert.equal(frame.readUInt32LE(0), frame.length - 4);
  assert.deepEqual(readRequest(frame.subarray(4)), { id: 7, op: 2, key: 'ja-en', texts: ['大相撲', ''] });
  assert.deepEqual(parseAnswer(answer(7, 0, ['Grand Sumo', '']).subarray(4)), { id: 7, status: 0, texts: ['Grand Sumo', ''] });
  assert.deepEqual(parseAnswer(answer(8, 3).subarray(4)), { id: 8, status: 3 });
  // Cut, overlong or invalid UTF-8 answers cannot be read.
  const good = answer(9, 0, ['abc']).subarray(4);
  assert.equal(parseAnswer(good.subarray(0, good.length - 1)), undefined);
  assert.equal(parseAnswer(Buffer.concat([good, Buffer.from([0])])), undefined);
  assert.equal(parseAnswer(Buffer.concat([u32(1), Buffer.from([0]), u32(1), u32(1), Buffer.from([0xff])])), undefined);
  assert.equal(parseAnswer(Buffer.from([1, 0, 0])), undefined);
});

test('the engine starts on first use, loads and translates, and names failures by kind', async () => {
  const started = [];
  let ended = 0;
  const engine = new TextEngine(() => process.execPath, () => ended++, 60_000, path => {
    const child = fakeProcess(request => request.op === 2
      ? request.key === 'ja-en' ? [0, request.texts.map(text => `en:${text}`)] : [3]
      : request.op === 1 && request.files[0].endsWith('missing') ? [1] : [0]);
    started.push({ path, child }); return child;
  });
  assert.equal(engine.available, true);
  assert.equal(engine.running, false);
  await engine.unload('ja-en');
  assert.equal(started.length, 0, 'unloading a stopped engine starts nothing');
  await engine.load('ja-en', { model: 'm', shortlist: 's', sourceVocabulary: 'v', targetVocabulary: 'v' });
  assert.deepEqual(await engine.translate('ja-en', ['相撲', '']), ['en:相撲', 'en:']);
  await assert.rejects(engine.translate('ko-en', ['x']), error => error instanceof TextEngineError && error.kind === 'notLoaded');
  await assert.rejects(engine.load('ko-en', { model: 'missing', shortlist: 's', sourceVocabulary: 'v', targetVocabulary: 'v' }),
    error => error instanceof TextEngineError && error.kind === 'modelLoad');
  assert.equal(started.length, 1);
  assert.equal(started[0].path, process.execPath);
  assert.deepEqual(started[0].child.requests.map(request => request.op), [1, 2, 2, 1]);
  assert.equal(ended, 0);
  engine.stop();
  assert.equal(engine.running, false);
  assert.equal(ended, 1, 'a stopped engine has no models');
});

test('an engine that ends fails what waits on it, and the next request starts another', async () => {
  let ended = 0, silent = true;
  const children = [];
  const engine = new TextEngine(() => process.execPath, () => ended++, 60_000, () => {
    const child = fakeProcess(request => silent ? undefined : [0, request.texts]); children.push(child); return child;
  });
  const waiting = engine.translate('ja-en', ['相撲']);
  await new Promise(resolve => setImmediate(resolve));
  children[0].emit('exit', null, 'SIGSEGV');
  await assert.rejects(waiting, error => error.kind === 'ended');
  assert.equal(ended, 1);
  assert.equal(engine.running, false);
  silent = false;
  assert.deepEqual(await engine.translate('ja-en', ['相撲']), ['相撲']);
  assert.equal(children.length, 2);
  engine.stop();
});

test('an answer the engine cannot have sent ends it', async () => {
  let ended = 0;
  const engine = new TextEngine(() => process.execPath, () => ended++, 60_000, () => fakeProcess(request => [0, [...request.texts, 'extra']]));
  await assert.rejects(engine.translate('ja-en', ['相撲']), error => error.kind === 'malformed');
  const children = [];
  const other = new TextEngine(() => process.execPath, () => ended++, 60_000, () => {
    const child = fakeProcess(() => undefined); children.push(child); return child;
  });
  const waiting = other.translate('ja-en', ['相撲']);
  await new Promise(resolve => setImmediate(resolve));
  children[0].stdout.write(answer(999, 0, ['x']));
  await assert.rejects(waiting, error => error.kind === 'ended');
  assert.deepEqual(children[0].killed, ['SIGKILL']);
  engine.stop();
});

test('an idle engine ends, freeing its models', async () => {
  let ended = 0;
  const engine = new TextEngine(() => process.execPath, () => ended++, 20, () => fakeProcess(request => [0, request.texts]));
  await engine.translate('ja-en', ['相撲']);
  assert.equal(engine.running, true);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(engine.running, false);
  assert.equal(ended, 1);
});

test('a build without the engine has none', async () => {
  const engine = new TextEngine(() => join(tmpdir(), 'no-such-tachiai-text-engine'), () => {}, 60_000,
    () => assert.fail('nothing is started'));
  assert.equal(engine.available, false);
  await assert.rejects(engine.translate('ja-en', ['相撲']), error => error.kind === 'ended');
  assert.equal(new TextEngine(() => undefined, () => {}).available, false);
});

// ---- The bridge

const frame = (url, top = true) => ({ url, origin: new URL(url).protocol === 'tachiai:' ? `tachiai://${new URL(url).host}` : new URL(url).origin,
  parent: top ? null : {}, processId: 1, routingId: top ? 1 : 2 });

test('the translation bridge answers the app top frame only, with checked arguments', async () => {
  const sender = { mainFrame: { processId: 1, routingId: 1 } }, handlers = new Map(), calls = [];
  let models = {
    supportsTarget: async target => { calls.push(['supportsTarget', target]); return target === 'en' ? true : undefined; },
    supportsPair: async () => false,
    prepare: async source => { if (source === 'ko') throw Error('no'); },
    translate: async text => `en:${text}`,
  };
  const lists = [{ edition: 100_001, entries: [{ id: 900_002, source: '乙山', reading: 'おつやま', english: 'Otsuyama' }] }];
  const settings = [];
  installTranslationIpc({ handle: (channel, handler) => handlers.set(channel, handler), on: (channel, handler) => handlers.set(channel, handler) },
    new Set([sender]), () => models, () => lists, value => settings.push(value));
  assert.deepEqual([...handlers.keys()], Object.values(TRANSLATION_CHANNELS));
  const app = { sender, senderFrame: frame(APP_ENTRY) }, call = (channel, event, ...args) => handlers.get(channel)(event, ...args);
  assert.deepEqual(await call(TRANSLATION_CHANNELS.supportsTarget, app, 'en', true), { ok: true, value: true });
  assert.deepEqual(await call(TRANSLATION_CHANNELS.supportsTarget, app, 'zh-Hant', false), { ok: true, value: null });
  assert.deepEqual(await call(TRANSLATION_CHANNELS.supportsPair, app, 'ja', 'en', true), { ok: true, value: false });
  assert.deepEqual(await call(TRANSLATION_CHANNELS.prepare, app, 'ja', 'en', true), { ok: true });
  assert.deepEqual(await call(TRANSLATION_CHANNELS.prepare, app, 'ko', 'en', true), { ok: false, category: 'unavailable' });
  assert.deepEqual(await call(TRANSLATION_CHANNELS.translate, app, '相撲', 'ja', 'en'), { ok: true, value: 'en:相撲' });
  // The glossary's stored JSA names lists (#1906).
  assert.deepEqual(await call(TRANSLATION_CHANNELS.glossaryLists, app), { ok: true, value: lists });
  // The stored text settings, for sign-in page translation (#1936): only
  // from the app's top frame, one argument, which main checks with the model.
  call(TRANSLATION_CHANNELS.textSettings, app, { providerText: [] });
  call(TRANSLATION_CHANNELS.textSettings, { sender, senderFrame: frame('tachiai://abema/harness/abema-app-player.html', false) }, {});
  call(TRANSLATION_CHANNELS.textSettings, app, {}, 'extra');
  assert.deepEqual(settings, [{ providerText: [] }]);
  for (const [channel, event, ...args] of [
    [TRANSLATION_CHANNELS.translate, { sender, senderFrame: frame('tachiai://abema/harness/abema-app-player.html', false) }, '相撲', 'ja', 'en'],
    [TRANSLATION_CHANNELS.translate, { sender: { mainFrame: sender.mainFrame }, senderFrame: frame(APP_ENTRY) }, '相撲', 'ja', 'en'],
    [TRANSLATION_CHANNELS.translate, app, '相撲', 'ja'],
    [TRANSLATION_CHANNELS.translate, app, 'x'.repeat(8_001), 'ja', 'en'],
    [TRANSLATION_CHANNELS.translate, app, '相撲', '../ja', 'en'],
    [TRANSLATION_CHANNELS.supportsTarget, app, 'en', 'yes'],
    [TRANSLATION_CHANNELS.supportsPair, app, 'ja', 'EN', true],
    [TRANSLATION_CHANNELS.prepare, app, 'ja', 'en', true, 'extra'],
    [TRANSLATION_CHANNELS.glossaryLists, app, 'extra'],
    [TRANSLATION_CHANNELS.glossaryLists, { sender, senderFrame: frame('tachiai://abema/harness/abema-app-player.html', false) }],
  ]) await assert.rejects(call(channel, event, ...args), /Refused/);
  models = undefined;
  assert.deepEqual(await call(TRANSLATION_CHANNELS.translate, app, '相撲', 'ja', 'en'), { ok: false, category: 'unavailable' });
  // The glossary needs no engine.
  assert.deepEqual(await call(TRANSLATION_CHANNELS.glossaryLists, app), { ok: true, value: lists });
  assert.deepEqual(calls, [['supportsTarget', 'en'], ['supportsTarget', 'zh-Hant']]);
});

// ---- The models

const RECORDS_URL = 'https://firefox.settings.services.mozilla.com/v1/buckets/main/collections/translations-models-v2/records';
const ATTACHMENTS = 'https://firefox-settings-attachments.cdn.mozilla.net/';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// A models list with one Japanese-to-English set per size class, and the
// compressed files it names.
function collection() {
  const files = new Map(), data = [];
  for (const architecture of ['base', 'base-memory']) {
    for (const [fileType, name] of [['model', 'model.jaen.intgemm.alphas.bin'], ['lex', 'lex.50.50.jaen.s2t.bin'], ['vocab', 'vocab.jaen.spm']]) {
      const content = Buffer.from(`${architecture} ${name} `.repeat(50)), compressed = zstdCompressSync(content);
      const location = `main-workspace/translations-models-v2/${architecture}-${name}.zst`;
      files.set(ATTACHMENTS + location, compressed);
      data.push({ sourceLanguage: 'ja', targetLanguage: 'en', version: '3.0', architecture, name, fileType,
        filter_expression: architecture === 'base' ? "env.appinfo.OS != 'Android'" : "env.appinfo.OS == 'Android'",
        decompressedHash: sha256(content), decompressedSize: content.length,
        attachment: { hash: sha256(compressed), size: compressed.length, location, mimetype: 'application/zstd' } });
    }
  }
  return { records: Buffer.from(JSON.stringify({ data })), files };
}

function fakeFetch(served) {
  const asked = [];
  const fetch = async url => {
    asked.push(url);
    const body = url === RECORDS_URL ? served.records : served.files.get(url);
    if (!body) return { status: 404, body: (async function* () {})() };
    return { status: 200, body: (async function* () { for (let at = 0; at < body.length; at += 97) yield body.subarray(at, at + 97); })() };
  };
  return { fetch, asked };
}

function fakeEngine() {
  const calls = [];
  return { calls, load: async (key, files) => { calls.push(['load', key, files]); },
    translate: async (key, texts) => { calls.push(['translate', key, texts]); return texts.map(text => `en:${text}`); },
    unload: async key => { calls.push(['unload', key]); } };
}

test('models are fetched only while translation is on, checked, kept and loaded through the core', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tachiai-models-')), core = loadCore();
  try {
    const served = collection(), { fetch, asked } = fakeFetch(served), engine = fakeEngine();
    const models = new TranslationModels(core, root, fetch, engine);
    // Off, with no list stored: nothing is known and nothing is fetched.
    assert.equal(await models.supportsTarget('en', false), undefined);
    assert.deepEqual(asked, []);
    assert.equal(await models.supportsTarget('en', true), true);
    assert.equal(await models.supportsPair('ja', 'en', true), true);
    assert.equal(await models.supportsPair('ko', 'en', true), false);
    assert.deepEqual(asked, [RECORDS_URL], 'the list is fetched once');
    await models.prepare('ja', 'en', true);
    // Desktop takes the larger models, as Firefox desktop does.
    const directory = join(root, 'translation-models', 'ja-en', '3.0-base');
    assert.deepEqual(asked.slice(1).map(url => url.slice(ATTACHMENTS.length)).sort(),
      ['base-lex.50.50.jaen.s2t.bin.zst', 'base-model.jaen.intgemm.alphas.bin.zst', 'base-vocab.jaen.spm.zst']
        .map(name => `main-workspace/translations-models-v2/${name}`));
    assert.equal(readFileSync(join(directory, 'vocab.jaen.spm'), 'utf8'), 'base vocab.jaen.spm '.repeat(50));
    assert.ok(existsSync(join(directory, 'installed')));
    assert.equal(await models.translate('相撲', 'ja', 'en'), 'en:相撲');
    assert.equal(await models.translate('場所', 'ja', 'en'), 'en:場所');
    assert.deepEqual(engine.calls.map(([kind, key]) => [kind, key]),
      [['load', 'translation-models/ja-en/3.0-base'], ['translate', 'translation-models/ja-en/3.0-base'],
        ['translate', 'translation-models/ja-en/3.0-base']]);
    assert.deepEqual(engine.calls[0][2], { model: join(directory, 'model.jaen.intgemm.alphas.bin'),
      shortlist: join(directory, 'lex.50.50.jaen.s2t.bin'), sourceVocabulary: join(directory, 'vocab.jaen.spm'),
      targetVocabulary: join(directory, 'vocab.jaen.spm') });
    // An ended engine loads the set again when next needed.
    models.engineEnded();
    await models.translate('相撲', 'ja', 'en');
    assert.deepEqual(engine.calls.slice(3).map(([kind]) => kind), ['load', 'translate']);

    // A new instance reads what is stored: no download again.
    const again = fakeFetch(served), other = new TranslationModels(core, root, again.fetch, fakeEngine());
    await other.prepare('ja', 'en', true);
    assert.deepEqual(again.asked, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a file that does not match its record installs nothing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tachiai-models-')), core = loadCore();
  try {
    const served = collection(), url = [...served.files.keys()].find(key => key.includes('base-vocab'));
    served.files.set(url, Buffer.concat([served.files.get(url).subarray(0, -1), Buffer.from([0])]));
    const { fetch } = fakeFetch(served), engine = fakeEngine(), models = new TranslationModels(core, root, fetch, engine);
    await assert.rejects(models.prepare('ja', 'en', true));
    const directory = join(root, 'translation-models', 'ja-en', '3.0-base');
    assert.equal(existsSync(join(directory, 'installed')), false);
    assert.equal(existsSync(join(directory, 'vocab.jaen.spm')), false);
    await assert.rejects(models.translate('相撲', 'ja', 'en'));
    assert.deepEqual(engine.calls, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('model downloads send the core\'s User-Agent, not a browser\'s', async () => {
  // Mozilla's attachments CDN answers 406 to a User-Agent naming Chrome,
  // Electron's default (#1951).
  const core = loadCore();
  const agent = core.translationModelLimits().userAgent;
  assert.ok(agent.length > 0 && !agent.includes('Chrome/'));
  const headers = new Map();
  const request = () => {
    const outgoing = new EventEmitter();
    outgoing.setHeader = (name, value) => headers.set(name, value);
    outgoing.followRedirect = () => {};
    outgoing.abort = () => {};
    outgoing.end = () => queueMicrotask(() => outgoing.emit('response', Object.assign(new PassThrough(), { statusCode: 200 })));
    return outgoing;
  };
  const response = await electronModelFetch(request, undefined, agent)('https://example.test/model.zst', new AbortController().signal);
  assert.equal(response.status, 200);
  assert.equal(headers.get('User-Agent'), agent);
});
