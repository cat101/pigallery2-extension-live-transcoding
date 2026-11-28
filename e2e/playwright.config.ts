import {defineConfig, devices} from '@playwright/test';
import {BASE_URL} from './stack';

/**
 * End-to-end: a real PiGallery2 (Docker), a real FFmpeg and a real Chrome.
 *
 * channel 'chrome', not Playwright's Chromium: Chromium ships without the
 * H.264/AAC decoders, so every video here would fail to decode and the
 * "plays natively, no HLS" tests would fail for a reason unrelated to the code.
 * workers: 1 — one server, one cache folder, and a test restarts the server.
 */
export default defineConfig({
  testDir: '.',
  testMatch: '*.e2e.ts',
  outputDir: './run/playwright',
  globalSetup: './global-setup.ts',
  globalTeardown: './global-teardown.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 180_000,
  expect: {timeout: 30_000},
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: BASE_URL,
    channel: 'chrome',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    actionTimeout: 20_000,
  },
  projects: [{name: 'chrome', use: {...devices['Desktop Chrome'], channel: 'chrome'}}],
});
