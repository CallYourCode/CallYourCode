import {defineConfig} from '@playwright/test';
import {resolve} from 'node:path';

const port = Number(process.env.CYC_OFFLINE_PORT || 8398);
export default defineConfig({
  testDir: './e2e/offline',
  testMatch: 'bubble-width.spec.ts',
  workers: 1,
  retries: 0,
  timeout: 90_000,
  reporter: 'list',
  use: {headless: true},
  projects: ['chromium', 'webkit'].map((browserName) => ({
    name: browserName,
    use: {browserName: browserName as 'chromium' | 'webkit'}
  })),
  webServer: {
    command: `python3 -m http.server ${port} --protocol HTTP/1.1 --directory ${JSON.stringify(resolve(process.env.CYC_WIDTH_DIST || 'dist'))} --bind 127.0.0.1`,
    url: `http://127.0.0.1:${port}/`,
    reuseExistingServer: false
  }
});
