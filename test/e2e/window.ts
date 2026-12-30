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

/** The link server, run on this machine. */
export const SERVER = 'http://localhost:8798'
/** What the link server takes in a day. Every test comes from one network, and would soon have made its 20 links. */
export const take = ({ links = 1e6, bytes = 1e15 } = {}) =>
  fetch(`${SERVER}/test/set`, { method: 'POST', body: JSON.stringify({ limits: { perNetwork: { links, bytes: 1e12 }, total: { link: bytes, turn: bytes } } }) })
