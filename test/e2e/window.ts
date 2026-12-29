import { test as base } from '@playwright/test'

// Playwright's own contexts are private windows. WebKit stores things another way in those, so there it gets a normal one.
export const test = base.extend({
  context: async ({ context, browserName, playwright, baseURL, viewport, hasTouch, isMobile, deviceScaleFactor, serviceWorkers }, give) => {
    if (browserName !== 'webkit') return give(context)
    const normal = await playwright.webkit.launchPersistentContext('', { baseURL, viewport, hasTouch, isMobile, deviceScaleFactor, serviceWorkers })
    await normal.addInitScript(() => localStorage.setItem('openink-welcomed', 'yes'))
    await give(normal)
    await normal.close()
  },
})
