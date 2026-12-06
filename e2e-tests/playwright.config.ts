import { defineConfig, devices } from '@playwright/test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Specs take `test` from ./fixtures/test, which records client-library coverage
// when COVERAGE is set. A spec importing '@playwright/test' directly would run
// fine but contribute nothing to the report, so refuse to start instead.
const testDir = './tests';
const direct = readdirSync(testDir)
  .filter((f) => f.endsWith('.ts'))
  .filter((f) => /from ['"]@playwright\/test['"]/.test(readFileSync(join(testDir, f), 'utf8')));
if (direct.length > 0) {
  throw new Error(`Import test/expect from '../fixtures/test', not '@playwright/test': ${direct.join(', ')}`);
}

/**
 * See https://playwright.dev/docs/test-configuration.
 */
export default defineConfig({
  testDir,
  globalSetup: './fixtures/global-setup.ts',
  globalTeardown: './fixtures/global-teardown.ts',
  
  /* Run tests in files in parallel */
  fullyParallel: false,
  
  /* Fail the build on CI if you accidentally left test.only in the source code. */
  forbidOnly: !!process.env.CI,
  
  /* Retry on CI only */
  retries: process.env.CI ? 2 : 0,
  
  /* Opt out of parallel tests on CI. */
  workers: 1,
  
  /* Reporter to use. See https://playwright.dev/docs/test-reporters */
  reporter: [['line'], ['html']],
  
  /* Shared settings for all the projects below. See https://playwright.dev/docs/api/class-testoptions. */
  use: {
    /* Base URL to use in actions like `await page.goto('/')`. */
    baseURL: process.env.BASE_URL || 'http://localhost:8352',
    
    /* Run tests in headless mode */
    headless: true,
    
    /* Collect trace when retrying the failed test. See https://playwright.dev/docs/trace-viewer */
    trace: 'on-first-retry',
    
    /* Screenshot on failure */
    screenshot: 'only-on-failure',
    
    /* Video on failure */
    video: 'retain-on-failure',
  },

  /* Configure projects for major browsers */
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],

  /* Run your local dev server before starting the tests */
  webServer: {
    command: 'echo "Using Docker Compose for services"',
    url: process.env.BASE_URL || 'http://localhost:8352',
    reuseExistingServer: true,
    timeout: 120 * 1000,
  },
});
