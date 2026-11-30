import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests',
  testMatch: /\.spec\.ts$/,
  fullyParallel: false,
  workers: 1,
  timeout: 60000,
  reporter: [['list']],
  use: { screenshot: 'off', video: 'off', trace: 'off' },
});
