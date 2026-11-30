import { defineConfig } from '@playwright/test';
import { fileURLToPath } from 'node:url';
export default defineConfig({
  testDir: '.', testMatch: ['abema-app.owned.ts'], workers: 1, outputDir: '../build/abema-app-results',
  use: { channel: 'chrome', baseURL: 'http://127.0.0.1:4211/harness/', screenshot: 'off', video: 'off', trace: 'off' },
  projects: [
    { name: 'owned', grepInvert: /headed actual navigator source selection/ },
    { name: 'headed-source', grep: /headed actual navigator source selection/, use: { headless: false } },
  ],
  webServer: { command: 'node node_modules/vite/bin/vite.js --host 127.0.0.1 --port 4211 --strictPort', cwd: fileURLToPath(new URL('..', import.meta.url)),
    url: 'http://127.0.0.1:4211/harness/abema-app-worker-host.html', reuseExistingServer: false },
});
