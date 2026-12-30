import { HELLO, type Answered, type Asked } from './lib/link/courier'
import { actions } from './lib/link/server'

// The one page that can reach the link server (D97). It opens no PDFs, seals whatever goes out, and works only for
// OpenInk's own page around it.

const home = new URL('.', window.location.href).href

/** Another site's page around this one can't be read, and throws. */
function isInOpenInk() {
  try {
    const { origin, pathname } = window.parent.location
    return window.parent !== window && window.parent === window.top && [home, `${home}index.html`].includes(origin + pathname)
  } catch {
    return false
  }
}

window.addEventListener('message', ({ source, origin, data, ports: [port] }) => {
  if (data !== HELLO || !port || source !== window.parent || origin !== window.location.origin || !isInOpenInk()) return
  port.onmessage = async ({ data: { id, action, what } }: MessageEvent<Asked>) => {
    // `what` goes with its action; TypeScript can't see that through the lookup.
    const answer = Object.hasOwn(actions, action) ? await actions[action](what as never).catch(() => undefined) : undefined
    port.postMessage({ id, answer } satisfies Answered, answer instanceof Uint8Array ? [answer.buffer] : [])
  }
  port.postMessage(HELLO)
})
