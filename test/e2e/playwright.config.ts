import { fileURLToPath } from 'node:url'
import { defineConfig, devices } from '@playwright/test'

// Not pnpm exec: it puts vite in its own process group, which outlives Playwright's kill on Linux and hangs the run.
const vite = 'node node_modules/vite/bin/vite.js'

// The browser checks: test/e2e's pages built for production with the app's config, CSP included (harness mode
// in vite.config.ts), into test/out/harness, and served by vite preview. The app's own build never sees them.
export default defineConfig({
  testDir: '.',
  testMatch: '*.e2e.ts',
  timeout: 120_000,
  workers: 1, // nothing else runs while render.e2e.ts measures frames
  reporter: 'list', // the CI default, dot, prints no newline, so a GitHub log shows nothing until the end
  use: { baseURL: 'http://localhost:5199' },
  projects: [
    { name: 'chromium', testMatch: ['sign.e2e.ts', 'store.e2e.ts'], use: { ...devices['Desktop Chrome'] } },
    { name: 'pixel-7', testMatch: 'render.e2e.ts', use: { ...devices['Pixel 7'] } },
  ],
  webServer: {
    command: `${vite} build --mode harness && ${vite} preview --mode harness --port 5199 --strictPort`,
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    url: 'http://localhost:5199/render.html',
    timeout: 180_000, // the build runs first
    reuseExistingServer: !process.env.CI,
  },
})
