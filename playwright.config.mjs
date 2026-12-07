// End-to-end tests: the real page in a headless Chromium, driven like a user would.
// Run with `npm run test:e2e` (first time: `npx playwright install chromium`).
import { defineConfig } from '@playwright/test';

const PORT = 8791;

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 60_000,
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://127.0.0.1:${PORT}/`,
    viewport: { width: 1440, height: 900 },
    acceptDownloads: true,
    // no service worker: every test sees the files on disk, never a cached copy
    serviceWorkers: 'block',
  },
  webServer: {
    command: `python3 -m http.server ${PORT} --bind 127.0.0.1`,
    url: `http://127.0.0.1:${PORT}/index.html`,
    reuseExistingServer: !process.env.CI,
    stderr: 'ignore',   // http.server logs every request there
  },
});
