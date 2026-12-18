import { fileURLToPath } from 'node:url'
import { defineConfig, devices } from '@playwright/test'

// The browser check: Vite's dev server serves test/e2e/sign.html, which the production build never sees.
export default defineConfig({
  testDir: '.',
  testMatch: '*.e2e.ts',
  timeout: 120_000,
  use: { baseURL: 'http://localhost:5199' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'pnpm exec vite --port 5199 --strictPort',
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    url: 'http://localhost:5199/test/e2e/sign.html',
    reuseExistingServer: !process.env.CI,
  },
})
