// Development diagnostics only: one WireGuard export on stdin, admitted by the
// shared model (#1499), whose transport values for route-trial go to stdout.
// Nothing is printed on failure; the export is never echoed. Needs the Node
// model module that scripts/build-web-core.sh builds.
const { join } = require('node:path');
const model = require(join(__dirname, '..', '..', '..', 'build', 'core', 'node', 'tachiai_model_web.js'));
let size = 0;
const chunks = [];
process.stdin.on('data', chunk => { size += chunk.length; if (size > 8192) process.exit(1); chunks.push(chunk); });
process.stdin.on('end', () => {
  const bytes = new Uint8Array(Buffer.concat(chunks));
  let route;
  try {
    route = model.admitRouteImport(bytes, [{ kind: 'wireguard' }]);
    process.stdout.write(model.revealRouteTransport(route));
  } catch { process.exitCode = 1; } finally { route?.free(); bytes.fill(0); chunks.forEach(chunk => chunk.fill(0)); }
});
