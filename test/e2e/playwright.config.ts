import { fileURLToPath } from 'node:url'
import { defineConfig, devices } from '@playwright/test'

// The browser check: Vite's dev server serves test/e2e/sign.html, which the production build never sees.
export default defineConfig({
  testDir: '.',
  testMatch: '*.e2e.ts',
  timeout: 120_000,
  reporter: 'list', // the CI default, dot, prints no newline, so a GitHub log shows nothing until the end
  use: { baseURL: 'http://localhost:5199' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    // Not pnpm exec: it puts vite in its own process group, which outlives Playwright's kill on Linux and hangs the run.
    command: 'node node_modules/vite/bin/vite.js --port 5199 --strictPort',
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    url: 'http://localhost:5199/test/e2e/sign.html',
    reuseExistingServer: !process.env.CI,
  },
})
