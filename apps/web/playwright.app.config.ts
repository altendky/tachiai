import { execFileSync } from 'node:child_process';
import { defineConfig } from '@playwright/test';
// The app suite's server port: TACHIAI_APP_PORT, or 4204 when reusing an
// existing server, or else a free port, so concurrent runs from separate
// checkouts do not collide. The choice is put in the environment, where the
// workers (and tests/app-origin.ts) read the same value.
process.env.TACHIAI_APP_PORT ??= process.env.TACHIAI_APP_EXISTING_SERVER === '1' ? '4204' : execFileSync(process.execPath, ['-e',
  "const s = require('node:net').createServer().listen(0, '127.0.0.1', () => { process.stdout.write(String(s.address().port)); s.close(); });"],
{ encoding: 'utf8' });
const origin = `http://127.0.0.1:${process.env.TACHIAI_APP_PORT}`;
export default defineConfig({
  testDir: './tests', testMatch: ['app-shell.spec.ts', 'app-integration.spec.ts', 'twitch-app-account.spec.ts', 'app-twitch-account-desktop.spec.ts', 'app-viewer.spec.ts', 'app-route.spec.ts', 'app-playback.spec.ts', 'abema-app-catalog.spec.ts', 'app-updates.spec.ts', 'app-abema-account.spec.ts', 'app-pair-offset.spec.ts', 'app-replay-positions.spec.ts', 'app-transport.spec.ts', 'app-twitch-seek.spec.ts', 'app-scrub-previews.spec.ts', 'app-episodes.spec.ts', 'app-feed-states.spec.ts', 'app-picker.spec.ts', 'app-providers.spec.ts', 'app-setup-migration.spec.ts', 'app-provider-text.spec.ts'], workers: 1, outputDir: 'build/app-results',
  use: { channel: 'chrome', baseURL: `${origin}/harness/`, screenshot: 'off', video: 'off', trace: 'off' },
  webServer: { command: `node node_modules/vite/bin/vite.js --host 127.0.0.1 --port ${process.env.TACHIAI_APP_PORT} --strictPort`,
    url: `${origin}/harness/app.html`, reuseExistingServer: process.env.TACHIAI_APP_EXISTING_SERVER === '1' },
});
