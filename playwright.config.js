import { defineConfig, devices } from '@playwright/test';

const PORT = 5174;
// Lets machines with a preinstalled Chromium reuse it instead of downloading one.
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined;

export default defineConfig({
  testDir: './e2e',
  // Safe to parallelise: every test signs in as its own user, so ledgers never overlap.
  fullyParallel: true,
  workers: 2,
  // CI retries once only to capture a trace (tracing every run costs about a quarter of
  // the time). A test that needs the retry still fails the build.
  retries: process.env.CI ? 1 : 0,
  failOnFlakyTests: !!process.env.CI,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://localhost:${PORT}/treasury-dashboard/`,
    trace: process.env.CI ? 'on-first-retry' : 'retain-on-failure',
    screenshot: 'only-on-failure',
    launchOptions: executablePath ? { executablePath } : {},
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: `npx vite --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}/treasury-dashboard/`,
    // Emulator mode; HMR off so network emulation never triggers a dev-server reload.
    env: { VITE_USE_FIREBASE_EMULATORS: 'true', E2E_NO_HMR: '1' },
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
