import type { Actions } from './server'

// The app's side of the courier (D97): it opens courier.html as a hidden frame, once, and asks it over a channel of
// their own. The app itself can't reach the link server.

/** Whether this copy of OpenInk has a link server. */
export const hasLinks = !!import.meta.env.VITE_LINK_SERVER

export const HELLO = 'openink-courier'
export type Asked = { [A in keyof Actions]: { id: number; action: A; what: Actions[A][0] } }[keyof Actions]
export interface Answered {
  id: number
  /** Not there if it went wrong in a way that nobody thought of. */
  answer?: Actions[keyof Actions][1]
}

let courier: Promise<MessagePort> | undefined
const waiting = new Map<number, (answer: Answered['answer']) => void>()
let last = 0

function open() {
  return new Promise<MessagePort>((resolve, reject) => {
    const frame = document.createElement('iframe')
    frame.hidden = true
    frame.title = 'Link courier'
    const { port1, port2 } = new MessageChannel()
    const late = setTimeout(() => {
      frame.remove()
      reject(new Error('no courier'))
    }, 20_000)
    port1.onmessage = ({ data }: MessageEvent<Answered | typeof HELLO>) => {
      if (data === HELLO) {
        clearTimeout(late)
        return resolve(port1)
      }
      waiting.get(data.id)?.(data.answer)
      waiting.delete(data.id)
    }
    let isLoaded = false
    frame.onload = () => {
      if (isLoaded) return lost(frame) // loaded again, it has forgotten what it was asked
      isLoaded = true
      frame.contentWindow!.postMessage(HELLO, window.location.origin, [port2])
    }
    frame.src = new URL('courier.html', new URL('.', window.location.href)).href
    document.body.append(frame)
  })
}

/** Nobody waits for an answer that can't come any more, and the next question opens a new one. */
function lost(frame: HTMLIFrameElement) {
  frame.remove()
  courier = undefined
  for (const answer of waiting.values()) answer(undefined)
  waiting.clear()
}

/** Has the courier do one thing. Whatever keeps it from that is `away`. */
export async function ask<A extends keyof Actions>(action: A, what: Actions[A][0]): Promise<Actions[A][1] | 'away'> {
  if (!hasLinks) return 'away'
  courier ??= open()
  try {
    const port = await courier
    const id = ++last
    const answer = new Promise<Answered['answer']>((resolve) => waiting.set(id, resolve))
    port.postMessage({ id, action, what } as Asked)
    return ((await answer) as Actions[A][1] | undefined) ?? 'away'
  } catch {
    courier = undefined
    return 'away'
  }
}
