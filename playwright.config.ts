import { defineConfig, devices } from '@playwright/test';

/**
 * Playwright Configuration for SARA E2E Audit
 * Updated: 2026-02-06
 *
 * Projects:
 * - Desktop Chrome: 1920x1080 viewport
 * - Mobile: 430x932 viewport (iPhone dimensions)
 */
export default defineConfig({
  testDir: '/tmp/e2e',
  use: {
    headless: true,
    screenshot: 'only-on-failure',
    action: 'use',
    trace: 'retain-on-failure',
    // Capture console errors and logs
    ignoreHTTPSErrors: true,
  },
  projects: [
    {
      name: 'Desktop Chrome',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1920, height: 1080 },
        contextOptions: {
          recordVideo: {
            dir: 'test-results/videos/desktop/',
            size: { width: 1920, height: 1080 }
          }
        }
      },
    },
    {
      name: 'Mobile',
      use: {
        ...devices['iPhone 12 Mini'],
        viewport: { width: 430, height: 932 },
        contextOptions: {
          recordVideo: {
            dir: 'test-results/videos/mobile/',
            size: { width: 430, height: 932 }
          }
        }
      },
    },
  ],
  // Output directory for test results
  outputDir: 'test-results',
});
