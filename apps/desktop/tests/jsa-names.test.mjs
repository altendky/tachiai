// Checking for a new JSA names list on desktop (#1906), as Android's
// JsaNamesUpdatesTest and the iPhone's JsaNamesUpdatesTests: the check's
// requests through the shared core's rules, the store, the steps and the
// Electron request. Answers are synthetic, in the real answers' shape, with
// ids and a basho no shipped list has.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadCore } from '../dist/core.js';
import { electronJsaNamesFetch, jsaNamesCheck, JsaNamesStorage, JsaNamesUpdates } from '../dist/jsa-names.js';

const core = loadCore();
const limits = core.jsaNamesUpdateLimits(), requests = core.jsaBanzukeRequests();
const BASHO = 100_001;
const STORED = [{ edition: 100_000, entries: [{ id: 900_001, source: '甲山', reading: 'こうやま', english: 'Koyama' }] }];
const banzuke = (...rikishi) => JSON.stringify({ basho_id: BASHO,
  BanzukeTable: rikishi.map(([id, shikona]) => ({ banzuke_id: 1, rikishi_id: id, shikona })) });
const profile = (shikona, reading) => `<html><body><span class="fntXL">${shikona} 太郎</span><br>(${reading} たろう)</body></html>`;
// Every division but the first lists a rikishi the stored list knows, as the JSA's are never empty.
const divisions = first => new Map(requests.map((request, index) => [request.url,
  { kind: 'text', text: index === 0 ? first : banzuke([900_001, 'Koyama']) }]));

// A clock whose waits pass at once; a stopped wait rejects.
function fakeClock(start = 1_800_000_000_000) {
  const clock = { wall: start, mono: 0 };
  return Object.assign(clock, {
    wallMs: () => clock.wall, monotonicMs: () => clock.mono,
    advance: ms => { clock.wall += ms; clock.mono += ms; },
    sleep: async (ms, signal) => { if (signal.aborted) throw Error('Stopped'); clock.advance(ms); },
  });
}

// The answers by URL; one without an answer is refused. Notes each request and the clock's time then.
function server(answers, clock = fakeClock()) {
  const asked = [];
  const fetch = async (url, form, maxBytes) => {
    assert.equal(maxBytes, 1 << 20);
    asked.push({ url, form, atMs: clock.mono });
    const answer = answers.get(url) ?? { kind: 'refused' };
    if (answer === 'throws') throw Error('network');
    return answer;
  };
  return { fetch, asked, clock };
}
const check = (served, signal = new AbortController().signal) => jsaNamesCheck(core, STORED, served.fetch, served.clock, signal);

// ---- A check

test('a new rikishi is read from its profile, one request at a time', async () => {
  const answers = divisions(banzuke([900_001, 'Koyama'], [900_002, 'Otsuyama']));
  answers.set(core.jsaProfileUrl(900_002), { kind: 'text', text: profile('乙山', 'おつやま') });
  const served = server(answers), outcome = await check(served);
  assert.equal(outcome.result, 'complete');
  assert.equal(outcome.requests, 7);
  // The banzuke's six divisions in order as forms, then only the unknown rikishi's profile.
  assert.deepEqual(served.asked.map(asked => asked.url), [...requests.map(request => request.url), core.jsaProfileUrl(900_002)]);
  assert.deepEqual(served.asked.map(asked => asked.form), [...requests.map(request => request.form), undefined]);
  for (let index = 1; index < served.asked.length; index++)
    assert.ok(served.asked[index].atMs - served.asked[index - 1].atMs >= limits.requestIntervalMs);
  const lists = outcome.update?.lists ?? [];
  assert.deepEqual(lists.map(list => list.edition), [BASHO, 100_000]);
  assert.deepEqual(lists[0].entries, [
    { id: 900_001, source: '甲山', reading: 'こうやま', english: 'Koyama' },
    { id: 900_002, source: '乙山', reading: 'おつやま', english: 'Otsuyama' },
  ]);
});

test('a refused division ends the check without a list', async () => {
  const answers = divisions(banzuke([900_001, 'Koyama']));
  answers.set(requests[2].url, { kind: 'refused' });
  const served = server(answers), outcome = await check(served);
  assert.equal(outcome.result, 'failed');
  assert.equal(outcome.update ?? undefined, undefined);
  assert.equal(served.asked.length, 3);
});

test('a network failure stops reading profiles and keeps what was read', async () => {
  const answers = divisions(banzuke([900_002, 'Otsuyama'], [900_003, 'Heiyama'], [900_004, 'Teiyama']));
  answers.set(core.jsaProfileUrl(900_002), { kind: 'text', text: profile('乙山', 'おつやま') });
  answers.set(core.jsaProfileUrl(900_003), 'throws');
  const served = server(answers), outcome = await check(served);
  assert.equal(outcome.result, 'failed');
  assert.equal(served.asked.length, 8);
  assert.deepEqual(outcome.update.lists[0].entries.map(entry => entry.id), [900_001, 900_002]);
});

test('a refused profile is skipped', async () => {
  const answers = divisions(banzuke([900_002, 'Otsuyama'], [900_003, 'Heiyama']));
  answers.set(core.jsaProfileUrl(900_003), { kind: 'text', text: profile('丙山', 'へいやま') });
  const served = server(answers), outcome = await check(served);
  assert.equal(outcome.result, 'incomplete');
  assert.equal(served.asked.length, 8);
  assert.deepEqual(outcome.update.lists[0].entries.map(entry => entry.id), [900_001, 900_003]);
});

test('a stopped check makes no further request', async () => {
  const stop = new AbortController(), served = server(divisions(banzuke([900_002, 'Otsuyama'])));
  const fetch = served.fetch;
  served.fetch = async (...args) => { const answer = await fetch(...args); if (served.asked.length === 2) stop.abort(); return answer; };
  const outcome = await check(served, stop.signal);
  assert.equal(outcome.result, 'stopped');
  assert.equal(outcome.update ?? undefined, undefined);
  assert.equal(outcome.requests, 2);
  assert.equal(served.asked.length, 2);
});

// ---- Storage

const folder = () => mkdtempSync(join(tmpdir(), 'tachiai-jsa-names-'));

test('the store is written and read as the core keeps it', async () => {
  const directory = folder();
  try {
    const storage = new JsaNamesStorage(core, join(directory, 'jsa-names'));
    assert.deepEqual(await storage.read(), storage.empty);
    const store = { check: { checkedAtEpochMs: 1_800_000_000_000, failures: 2 },
      lists: [{ edition: BASHO, entries: [{ id: 900_002, source: '乙山', reading: 'おつやま', english: 'Otsuyama' }] }] };
    await storage.write(store);
    assert.deepEqual(await storage.read(), store);
    assert.equal(readFileSync(storage.file, 'utf8'), core.jsaNamesStoreEncode(store));
    assert.equal(existsSync(`${storage.file}.new`), false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('an unreadable or oversized store is nothing', async () => {
  const directory = folder();
  try {
    const storage = new JsaNamesStorage(core, directory);
    writeFileSync(storage.file, 'not a store');
    assert.deepEqual(await storage.read(), storage.empty);
    writeFileSync(storage.file, core.jsaNamesStoreEncode(storage.empty) + ' '.repeat(limits.storeMaxBytes));
    assert.deepEqual(await storage.read(), storage.empty);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

// ---- Steps

function updates(directory, served) {
  const changes = [], lines = [];
  const names = new JsaNamesUpdates(core, new JsaNamesStorage(core, directory), served.fetch, lists => changes.push(lists),
    line => lines.push(line), served.clock);
  return { names, changes, lines };
}

test('a due check is stored, used and logged, then waits a day', async () => {
  const directory = folder();
  try {
    const answers = divisions(banzuke([900_001, 'Koyama'], [900_002, 'Otsuyama']));
    answers.set(core.jsaProfileUrl(900_002), { kind: 'text', text: profile('乙山', 'おつやま') });
    const served = server(answers), { names, changes, lines } = updates(directory, served);
    await names.storage.write({ check: names.storage.empty.check, lists: STORED });
    assert.equal(await names.step(), limits.checkIntervalMs);
    assert.equal(served.asked.length, 7);
    const stored = await names.storage.read();
    assert.deepEqual(stored.check, { checkedAtEpochMs: served.clock.wall, failures: 0 });
    assert.deepEqual(stored.lists.map(list => list.edition), [BASHO, 100_000]);
    // Only the result, the number of requests and the time.
    assert.deepEqual(lines, ['TachiaiFrameText NAMES_UPDATE result=COMPLETE count=7 elapsedMs=9000']);
    // The stored lists, then the new ones, go to the page's glossary at once.
    assert.deepEqual(changes.map(lists => lists.map(list => list.edition)), [[100_000], [BASHO, 100_000]]);
    assert.deepEqual(names.lists, changes.at(-1));
    // The glossary built with them knows the new name.
    const glossary = core.sumoGlossary(names.lists);
    assert.deepEqual(core.providerTextGlossary(glossary, '乙山', ['大相撲'], true), { kind: 'literal', text: 'Otsuyama' });
    // A later step only waits for the rest of the day.
    served.clock.advance(60_000);
    assert.equal(await names.step(), limits.checkIntervalMs - 60_000);
    assert.equal(served.asked.length, 7);
    assert.equal(changes.length, 2);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('a failed check backs off', async () => {
  const directory = folder();
  try {
    const served = server(new Map()), { names, changes, lines } = updates(directory, served);
    assert.equal(await names.step(), limits.retryFirstMs);
    assert.equal(served.asked.length, 1);
    const stored = await names.storage.read();
    assert.equal(stored.check.failures, 1);
    assert.deepEqual(stored.lists, []);
    assert.deepEqual(changes, []);
    assert.deepEqual(lines, ['TachiaiFrameText NAMES_UPDATE result=FAILED count=1 elapsedMs=0']);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('a store that cannot be written is an error', async () => {
  const directory = folder();
  try {
    // A file where the folder should be.
    const blocked = join(directory, 'jsa-names');
    writeFileSync(blocked, '');
    const served = server(new Map()), { names, lines } = updates(blocked, served);
    assert.equal(await names.step(), limits.retryFirstMs);
    assert.deepEqual(lines, ['TachiaiFrameText NAMES_UPDATE result=ERROR']);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('checks run while resumed, and a pause stops one before its next request', async () => {
  const directory = folder();
  try {
    const served = server(divisions(banzuke([900_002, 'Otsuyama'])));
    let names;
    const fetch = async (...args) => { const answer = await served.fetch(...args); if (served.asked.length === 2) names.pause(); return answer; };
    names = new JsaNamesUpdates(core, new JsaNamesStorage(core, directory), fetch, () => {}, () => {}, served.clock);
    names.resume();
    names.resume();
    // The stopped check is stored as not completed, and nothing more is asked.
    for (let tries = 0; tries < 100 && (await names.storage.read()).check.failures === 0; tries++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal((await names.storage.read()).check.failures, 1);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(served.asked.length, 2);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

// ---- The Electron request

// A request that answers with `respond(request)` once ended.
function fakeRequest(respond) {
  const made = [];
  const request = options => {
    const outgoing = new EventEmitter();
    Object.assign(outgoing, { options, headers: {}, written: [], aborted: false });
    outgoing.setHeader = (name, value) => { outgoing.headers[name] = value; };
    outgoing.write = chunk => { outgoing.written.push(chunk); };
    outgoing.abort = () => { outgoing.aborted = true; };
    outgoing.end = () => { setImmediate(() => respond(outgoing)); };
    made.push(outgoing);
    return outgoing;
  };
  return { request, made };
}
const response = (status, chunks, headers = {}) => outgoing => {
  const answer = new EventEmitter();
  Object.assign(answer, { statusCode: status, headers });
  outgoing.emit('response', answer);
  setImmediate(() => { for (const chunk of chunks) answer.emit('data', Buffer.from(chunk)); answer.emit('end'); });
};

test('the JSA is asked over its own session with the core\'s User-Agent, and only a whole answer of 200 is read', async () => {
  const session = { partition: 'jsa' };
  const ok = fakeRequest(response(200, ['{"basho', '_id":1}']));
  const fetch = electronJsaNamesFetch(ok.request, session, limits);
  assert.deepEqual(await fetch(requests[0].url, requests[0].form, 100), { kind: 'text', text: '{"basho_id":1}' });
  const [post] = ok.made;
  assert.deepEqual(post.options, { method: 'POST', url: requests[0].url, session, redirect: 'manual', useSessionCookies: false,
    cache: 'no-store', referrerPolicy: 'no-referrer', credentials: 'omit' });
  assert.deepEqual(post.headers, { 'User-Agent': limits.userAgent, 'Content-Type': 'application/x-www-form-urlencoded' });
  assert.deepEqual(post.written, [requests[0].form]);
  await fetch(core.jsaProfileUrl(900_002), undefined, 100);
  assert.equal(ok.made[1].options.method, 'GET');
  assert.deepEqual(ok.made[1].written, []);

  const answer = async (respond, maxBytes = 100) => electronJsaNamesFetch(fakeRequest(respond).request, session, limits)(requests[0].url, undefined, maxBytes);
  assert.deepEqual(await answer(response(404, ['missing'])), { kind: 'refused' });
  assert.deepEqual(await answer(response(200, ['x'.repeat(60), 'x'.repeat(60)])), { kind: 'refused' });
  assert.deepEqual(await answer(response(200, [], { 'content-length': '500' })), { kind: 'refused' });
  assert.deepEqual(await answer(outgoing => outgoing.emit('redirect')), { kind: 'refused' });
  assert.deepEqual(await answer(outgoing => outgoing.emit('error')), { kind: 'unreached' });
  // Only HTTPS is asked.
  const plain = fakeRequest(response(200, ['x']));
  assert.deepEqual(await electronJsaNamesFetch(plain.request, session, limits)('http://www.sumo.or.jp/', undefined, 100), { kind: 'refused' });
  assert.equal(plain.made.length, 0);
});
