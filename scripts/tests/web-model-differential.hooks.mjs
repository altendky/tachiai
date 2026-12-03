// Loads the web and desktop TypeScript sources under Node for the model
// differential test, without a bundler or new dependency: extensionless and
// `.js` relative imports resolve to the `.ts` source beside them, desktop's
// `#shared/*` resolves to the web source it is compiled from, and TypeScript
// is transformed by Node's own `stripTypeScriptTypes` (some sources use
// parameter properties, which plain type stripping refuses).
import { existsSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';

const webSource = new URL('../../apps/web/src/', import.meta.url);

export async function resolve(specifier, context, next) {
  if (specifier.startsWith('#shared/') && context.parentURL?.includes('/apps/desktop/src/')) {
    return next(new URL(`${specifier.slice('#shared/'.length)}.ts`, webSource).href, context);
  }
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.endsWith('.ts')) {
    const base = specifier.replace(/\.js$/, '');
    if (!/\.[cm]?[jt]s$/.test(base)) {
      const candidate = new URL(`${base}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) return next(candidate.href, context);
    }
  }
  return next(specifier, context);
}

export async function load(url, context, next) {
  if (!url.endsWith('.ts')) return next(url, context);
  const { source } = await next(url, { ...context, format: 'module' });
  return { format: 'module', shortCircuit: true, source: stripTypeScriptTypes(String(source), { mode: 'transform', sourceUrl: url }) };
}
