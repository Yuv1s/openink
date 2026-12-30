import { fileURLToPath } from 'node:url'
import { defineConfig, devices } from '@playwright/test'

// Not pnpm exec: it puts vite in its own process group, which outlives Playwright's kill on Linux and hangs the run.
const vite = 'node node_modules/vite/bin/vite.js'

// The link server's own tool, from server/ (pnpm -C server install) or from anywhere else on this machine.
const wrangler = process.env.WRANGLER ?? 'server/node_modules/wrangler/bin/wrangler.js'

const server = {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  timeout: 180_000, // the build runs first
  reuseExistingServer: !process.env.CI,
}

// The browser checks, each against a production build under vite preview. app.e2e.ts and offline.e2e.ts use the app itself, built
// into test/out/app so dist stays what was scanned. The rest use test/e2e's pages, built with the app's config, CSP
// included (harness mode in vite.config.ts), into test/out/harness. The app's own build never sees them.
const app = {
  baseURL: 'http://localhost:5198',
  // The first-run cards were seen, except where a test is about them.
  storageState: { cookies: [], origins: [{ origin: 'http://localhost:5198', localStorage: [{ name: 'openink-welcomed', value: 'yes' }] }] },
}
// Asking, signing, sending on and following, start to finish. In CI's own job, as most machines only have Chromium.
// Only there can what a worker sends be stood in for, so the others send without one.
const flow = { testMatch: ['request.e2e.ts', 'send.e2e.ts', 'sign-link.e2e.ts'], grep: /without a worker|two people are asked with the mouse|signed by one person, sent on|what was sent is on Home|a template is used again|a private window/ }

export default defineConfig({
  testDir: '.',
  testMatch: '*.e2e.ts',
  timeout: 120_000,
  workers: 1, // nothing else runs while render.e2e.ts measures frames
  reporter: 'list', // the CI default, dot, prints no newline, so a GitHub log shows nothing until the end
  use: { baseURL: 'http://localhost:5199' },
  projects: [
    { name: 'chromium', testMatch: ['sign.e2e.ts', 'store.e2e.ts'], use: { ...devices['Desktop Chrome'] } },
    {
      name: 'app',
      testMatch: ['app.e2e.ts', 'offline.e2e.ts', 'a11y.e2e.ts', 'request.e2e.ts', 'send.e2e.ts', 'link.e2e.ts', 'links.e2e.ts', 'sign-link.e2e.ts'],
      use: { ...devices['Desktop Chrome'], ...app },
    },
    { name: 'pixel-7', testMatch: 'render.e2e.ts', use: { ...devices['Pixel 7'] } },
    ...(process.env.OTHER_BROWSERS
      ? [
          { name: 'firefox', ...flow, use: { ...devices['Desktop Firefox'], ...app } },
          { name: 'webkit', ...flow, use: { ...devices['Desktop Safari'], ...app } },
        ]
      : []),
  ],
  webServer: [
    {
      ...server,
      command: `${vite} build --mode harness && ${vite} preview --mode harness --port 5199 --strictPort`,
      url: 'http://localhost:5199/render.html',
    },
    {
      ...server,
      env: { VITE_GMAIL_CLIENT: 'test-google', VITE_OUTLOOK_CLIENT: 'test-microsoft', VITE_LINK_SERVER: 'http://localhost:8798' }, // send.e2e.ts stands in for the first two
      // Its own port and folder, so it can run beside a preview of the app that somebody is trying out.
      command: `${vite} build --outDir test/out/app && ${vite} preview --outDir test/out/app --port 5198 --strictPort --bypass-lock`,
      url: 'http://localhost:5198/',
    },
    {
      // The link server itself, on Cloudflare's runtime on this machine.
      ...server,
      env: { CI: '1', WRANGLER_SEND_METRICS: 'false' },
      command: `node "${wrangler}" dev --local --config server/test/wrangler.jsonc --var ORIGIN:http://localhost:5198 --port 8798 --inspector-port 0 --persist-to test/out/links`,
      port: 8798,
    },
  ],
})
