import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests', testMatch: ['app-shell.spec.ts', 'app-integration.spec.ts', 'twitch-app-account.spec.ts', 'app-twitch-account-desktop.spec.ts', 'app-viewer.spec.ts', 'app-route.spec.ts', 'app-playback.spec.ts', 'abema-app-catalog.spec.ts', 'app-updates.spec.ts', 'app-abema-account.spec.ts', 'app-pair-offset.spec.ts', 'app-replay-positions.spec.ts', 'app-transport.spec.ts', 'app-twitch-seek.spec.ts', 'app-episodes.spec.ts', 'app-feed-states.spec.ts', 'app-picker.spec.ts', 'app-providers.spec.ts', 'app-setup-migration.spec.ts'], workers: 1, outputDir: 'build/app-results',
  use: { channel: 'chrome', baseURL: 'http://127.0.0.1:4204/harness/', screenshot: 'off', video: 'off', trace: 'off' },
  webServer: { command: 'node node_modules/vite/bin/vite.js --host 127.0.0.1 --port 4204 --strictPort',
    url: 'http://127.0.0.1:4204/harness/app.html', reuseExistingServer: process.env.TACHIAI_APP_EXISTING_SERVER === '1' },
});
