// Runs the shared conformance vectors (conformance/) through the JavaScript
// bindings of tachiai-core and tachiai-model: the browser ES modules or the
// Node modules, keyed by their exports.json module names. Inputs are named
// arguments; build/core/exports.json gives each function's module, parameter
// order and how values cross the binding. Results are compared as plain JSON
// values, so `null` stands for an absent value exactly as in the Rust and
// Kotlin runners.
//
// Beyond plain values (see packages/model/tests/conformance/main.rs):
// bytes are {"utf8": …} or {"hex": …}; an opaque argument is the call that
// produces it, {"$call": …, "input": {…}}; an opaque result is compared
// through the suite's `view`; a function that throws has the result
// {"ok": value} or {"error": detail}. No output or error may contain a canary
// secret, except reveal_* results and bytes.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const CANARY = 'CANARY';

export async function loadSuites(root) {
  const files = [];
  const walk = async directory => {
    const entries = (await readdir(directory, { withFileTypes: true }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name.endsWith('.json')) files.push(full);
    }
  };
  await walk(root);
  return Promise.all(files.map(async file => ({ file, ...JSON.parse(await readFile(file, 'utf8')) })));
}

export async function loadExports(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

export function bytesFromJson(value) {
  const keys = value && typeof value === 'object' ? Object.keys(value) : [];
  if (keys.length === 1 && keys[0] === 'utf8' && typeof value.utf8 === 'string') {
    return new TextEncoder().encode(value.utf8);
  }
  if (keys.length === 1 && keys[0] === 'hex' && /^([0-9a-fA-F]{2})*$/.test(value.hex)) {
    return Uint8Array.from(value.hex.match(/../g) ?? [], pair => parseInt(pair, 16));
  }
  throw new Error('bytes are written {"utf8": …} or {"hex": …}');
}

export function bytesToJson(bytes) {
  try {
    return { utf8: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) };
  } catch {
    return { hex: Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('') };
  }
}

class Runner {
  constructor(modules, exports) {
    this.modules = modules;
    this.functions = new Map(exports.functions.map(entry => [entry.rust, entry]));
    this.handles = [];
  }

  entry(name) {
    const entry = this.functions.get(name);
    if (!entry) throw new Error(`\`${name}\` is not exported`);
    if (typeof this.modules[entry.module]?.[entry.binding] !== 'function') throw new Error(`${entry.binding} is not reachable from JavaScript`);
    return entry;
  }

  argument(value, kind) {
    if (kind === 'bytes') return bytesFromJson(value);
    if (kind !== 'opaque') return value;
    const keys = value && typeof value === 'object' ? Object.keys(value).sort() : [];
    if (keys.join() !== '$call,input') throw new Error('an opaque argument is written {"$call": …, "input": {…}}');
    const outcome = this.call(value.$call, value.input);
    if (outcome.error !== undefined) throw new Error(`its call failed with ${JSON.stringify(outcome.error)}`);
    return outcome.value;
  }

  // { value } or { error }, with values still in binding form.
  call(name, input, viewed) {
    const entry = this.entry(name);
    const unknown = Object.keys(input).filter(key => !entry.parameters.includes(key));
    if (unknown.length) throw new Error(`unknown arguments ${unknown.join(', ')}`);
    const args = entry.parameters.map((parameter, index) => (
      viewed !== undefined && entry.parameterKinds[index] === 'opaque'
        ? viewed
        : this.argument(input[parameter], entry.parameterKinds[index])));
    let value;
    try {
      value = this.modules[entry.module][entry.binding](...args);
    } catch (error) {
      if (entry.throws && error instanceof Error && error.name === entry.throws && error.detail !== undefined) {
        return { error: error.detail, text: `${error} ${error.message}` };
      }
      throw error;
    }
    if (entry.returns === 'opaque') this.handles.push(value);
    return { value };
  }

  render(value, entry, view) {
    if (entry.returns === 'bytes') return bytesToJson(value);
    if (entry.returns !== 'opaque') return value;
    if (!view) throw new Error("an opaque result needs the suite's `view`");
    return this.call(view, {}, value).value;
  }

  free() {
    for (const handle of this.handles.splice(0)) handle.free();
  }
}

// Returns one message per failing case; an empty list means every case passed.
export function runSuites(modules, suites, exports) {
  const failures = [];
  for (const suite of suites) {
    const runner = new Runner(modules, exports);
    let entry;
    try {
      entry = runner.entry(suite.function);
    } catch (error) {
      failures.push(`${suite.file}: ${error.message}`);
      continue;
    }
    const reveals = suite.function.startsWith('reveal_');
    for (const testCase of suite.cases) {
      const where = `${suite.file}: ${testCase.name}`;
      try {
        const outcome = runner.call(suite.function, testCase.input);
        let actual;
        if (outcome.error !== undefined) {
          actual = { error: outcome.error };
        } else {
          const value = runner.render(outcome.value, entry, suite.view);
          actual = entry.throws ? { ok: value } : value;
        }
        if (!isDeepStrictEqual(actual, testCase.expected)) {
          failures.push(`${where}: expected ${JSON.stringify(testCase.expected)}, got ${JSON.stringify(actual)}`);
        }
        const text = `${JSON.stringify(actual)} ${outcome.text ?? ''}`;
        if (!reveals && entry.returns !== 'bytes' && text.includes(CANARY)) {
          failures.push(`${where}: a canary secret reached the output`);
        }
      } catch (error) {
        failures.push(`${where}: threw ${error}`);
      } finally {
        runner.free();
      }
    }
  }
  return failures;
}
