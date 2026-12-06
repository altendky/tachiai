// The license policy (#879) for the web and desktop attribution checks:
// whether a declared SPDX license expression is allowed by
// scripts/license-policy.json. packages/core-ffi/collect-licenses.py applies
// the same policy to Rust crates.
import { readFileSync } from 'node:fs';

const policy = JSON.parse(readFileSync(new URL('./license-policy.json', import.meta.url), 'utf8'));

// The identifiers an expression may use, for a component that is bundled
// into another file (anywhere) or ships as its own replaceable shared
// library or plug-in (separately-replaceable).
// Licenses the maintainer reviewed for a named component are allowed, and
// so are those pending review, which the checks report.
export const allowedLicenses = scope => new Set([...policy.anywhere, ...Object.keys(policy.reviewed), ...Object.keys(policy['pending-review']),
  ...scope === 'separately-replaceable' ? policy['separately-replaceable'] : []]);

// The identifiers in an expression that await the maintainer's review, each
// with the reason.
export const pendingReview = expression => (typeof expression === 'string' ? expression.match(/LicenseRef-[A-Za-z0-9.-]+/g) ?? [] : [])
  .filter(id => id in policy['pending-review']).map(id => `${id}: ${policy['pending-review'][id]}`);

// The identifiers in an expression that the maintainer reviewed for a named
// component, such as one that publishes no license text.
export const reviewedException = expression => (typeof expression === 'string' ? expression.match(/LicenseRef-[A-Za-z0-9.-]+/g) ?? [] : [])
  .filter(id => id in policy.reviewed);

// Whether some choice the expression offers uses only allowed licenses.
// npm's legacy "A/B" means A OR B; "A WITH B" is one license.
export function licenseAllowed(expression, scope = 'anywhere') {
  if (typeof expression !== 'string' || expression.trim() === '') return false;
  const allowed = allowedLicenses(scope);
  const tokens = expression.replace(/\//g, ' OR ').match(/\(|\)|[^\s()]+/g) ?? [];
  let index = 0;
  const peek = () => tokens[index];
  const take = () => { if (index >= tokens.length) throw Error('Unexpected end'); return tokens[index++]; };
  const atom = () => {
    if (peek() === '(') { take(); const value = or(); if (take() !== ')') throw Error('Unbalanced'); return value; }
    let name = take();
    if (['AND', 'OR', 'WITH', ')'].includes(name)) throw Error(`Unexpected ${name}`);
    if (peek() === 'WITH') { take(); name += ' WITH ' + take(); }
    return allowed.has(name);
  };
  const and = () => { let value = atom(); while (peek() === 'AND') { take(); value = atom() && value; } return value; };
  const or = () => { let value = and(); while (peek() === 'OR') { take(); value = and() || value; } return value; };
  try {
    const value = or();
    return index === tokens.length && value;
  } catch { return false; }
}

// A package's own license and notice files: the names npm and Cargo treat
// as license texts.
export const isLicenseFile = name => /^(licen[cs]e|copying|copyright|notice)/i.test(name);
