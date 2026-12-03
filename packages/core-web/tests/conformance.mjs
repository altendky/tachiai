// Runs the shared conformance vectors (conformance/) through a JavaScript
// binding of tachiai-core: the browser ES module or the Node module. Inputs
// are named arguments; build/core/exports.json gives each function's
// parameter order. Results are compared as plain JSON values, so `null`
// stands for an absent value exactly as in the Rust and Kotlin runners.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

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

// Returns one message per failing case; an empty list means every case passed.
export function runSuites(core, suites, exports) {
  const functions = new Map(exports.functions.map(entry => [entry.rust, entry]));
  const failures = [];
  for (const suite of suites) {
    const entry = functions.get(suite.function);
    if (!entry) {
      failures.push(`${suite.file}: \`${suite.function}\` is not exported`);
      continue;
    }
    const target = core[entry.binding];
    if (typeof target !== 'function') {
      failures.push(`${suite.file}: ${entry.binding} is not reachable from JavaScript`);
      continue;
    }
    for (const testCase of suite.cases) {
      const where = `${suite.file}: ${testCase.name}`;
      const unknown = Object.keys(testCase.input).filter(key => !entry.parameters.includes(key));
      if (unknown.length) {
        failures.push(`${where}: unknown arguments ${unknown.join(', ')}`);
        continue;
      }
      let actual;
      try {
        actual = target(...entry.parameters.map(name => testCase.input[name]));
      } catch (error) {
        failures.push(`${where}: threw ${error}`);
        continue;
      }
      if (!isDeepStrictEqual(actual, testCase.expected)) {
        failures.push(`${where}: expected ${JSON.stringify(testCase.expected)}, got ${JSON.stringify(actual)}`);
      }
    }
  }
  return failures;
}
