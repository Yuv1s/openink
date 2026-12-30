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

/** Firefox says this of its own accord as a PDF opens. It names no file of ours, and everything still works. */
export const FIREFOX_SAYS = 'The execution of microtasks on this page was reordered to avoid unsafe execution.'

/** The link server, run on this machine. */
export const SERVER = 'http://localhost:8798'
/** What the link server takes in a day, and in one turn. Every test comes from one network, and would soon have made its 20 links. */
export const take = ({ links = 1e6, day = 1e12, bytes = 1e15, turn = 16 * 1024 * 1024 } = {}) =>
  fetch(`${SERVER}/test/set`, { method: 'POST', body: JSON.stringify({ limits: { turn, perNetwork: { links, bytes: day }, total: { link: bytes, turn: bytes } } }) })
