import { keyOf, LINK_LIMITS, readerOf, sha256 } from './code'
import { SEAL, seal, unseal } from './seal'

// The five things the courier can do at the link server (courier.html, D97). Only the courier may load this.

const SERVER = import.meta.env.VITE_LINK_SERVER ?? ''
const QUICK = 20_000
/** An upload or a download. The offline worker gives up then too (LONGEST in lib/send/mail.ts). */
const LONGEST = 10 * 60_000
const AGAIN = [2, 5, 10, 15, 25] // seconds, when the server is busy

/** What each thing takes and gives. `away` is anything that isn't the server's own answer, and changes nothing. */
export interface Actions {
  /** `gone`: the server takes no link with that last day, so the clock here is wrong. */
  make: [{ code: string; owner: string; pdf: Uint8Array<ArrayBuffer> }, 'made' | 'conflict' | 'large' | 'full' | 'limit' | 'gone' | 'away']
  look: [{ code: string }, { sizes: number[] } | 'gone' | 'away']
  /** `size` is what looking said. `broken`: it isn't what somebody with the link sealed. */
  read: [{ code: string; part: number; size: number }, Uint8Array<ArrayBuffer> | 'broken' | 'gone' | 'away']
  add: [{ code: string; part: number; bytes: Uint8Array<ArrayBuffer> }, 'added' | 'conflict' | 'large' | 'full' | 'limit' | 'gone' | 'away']
  stop: [{ reader: string; owner: string }, 'stopped' | 'gone' | 'away']
}

type Doing = { [A in keyof Actions]: (what: Actions[A][0]) => Promise<Actions[A][1]> }

export const actions: Doing = {
  async make({ code, owner, pdf }) {
    if (pdf.length + SEAL > LINK_LIMITS.file) return 'large'
    const mark = await upload('POST', 'envelope', code, 0, pdf, { 'X-Owner': await sha256(owner) })
    if (mark === 'added' || mark === 'same') return 'made'
    return mark === 'conflict' || mark === 'large' || mark === 'full' || mark === 'limit' || mark === 'gone' ? mark : 'away'
  },

  async look({ code }) {
    const { reader } = await readerOf(code)
    const said = await markOf(await call('GET', 'envelope', reader, QUICK))
    if (said?.openink !== 'here') return said?.openink === 'gone' ? 'gone' : 'away'
    const { sizes } = said
    const { parts, file, turn, envelope } = LINK_LIMITS
    const isRight =
      Array.isArray(sizes) &&
      sizes.length > 0 &&
      sizes.length <= parts &&
      sizes.every((size, part) => Number.isInteger(size) && size > SEAL && size <= (part ? turn : file)) &&
      sizes.reduce((sum, size) => sum + size, 0) <= envelope
    return isRight ? { sizes } : 'away'
  },

  async read({ code, part, size }) {
    const { reader } = await readerOf(code)
    const response = await call('GET', `parts/${part}`, reader, LONGEST)
    if (response?.status !== 200) return (await markOf(response))?.openink === 'gone' ? 'gone' : 'away'
    const sealed = await take(response, size)
    if (!sealed) return 'away'
    return (await unseal(await keyOf(code), part, sealed)) ?? 'broken'
  },

  async add({ code, part, bytes }) {
    if (bytes.length + SEAL > LINK_LIMITS.turn || part >= LINK_LIMITS.parts) return 'large'
    const mark = await upload('PUT', `parts/${part}`, code, part, bytes)
    return mark === 'added' || mark === 'conflict' || mark === 'large' || mark === 'full' || mark === 'limit' || mark === 'gone' ? mark : 'away'
  },

  async stop({ reader, owner }) {
    // They go as they are, so nothing else may: a mix-up would show the server a link's own code.
    if (!/^\d{5}\.[\w-]{43}$/.test(reader) || !/^[\w-]{43}$/.test(owner)) return 'away'
    const mark = (await markOf(await call('DELETE', 'envelope', reader, QUICK, { headers: { 'X-Owner': owner } })))?.openink
    return mark === 'stopped' || mark === 'gone' ? mark : 'away'
  },
}

/** Sealed once, so that trying again sends the same bytes. */
async function upload(method: string, path: string, code: string, part: number, bytes: Uint8Array<ArrayBuffer>, headers = {}) {
  const [{ reader }, sealed] = await Promise.all([readerOf(code), keyOf(code).then((key) => seal(key, part, bytes))])
  for (const wait of [...AGAIN, undefined]) {
    const mark = (await markOf(await call(method, path, reader, LONGEST, { headers, body: sealed })))?.openink
    if (mark !== 'busy' || !wait) return mark
    await new Promise((done) => setTimeout(done, wait * 1000))
  }
}

function call(method: string, path: string, reader: string, time: number, { headers, body }: { headers?: object; body?: Uint8Array<ArrayBuffer> } = {}) {
  return fetch(`${SERVER}/v1/${path}`, {
    method,
    body,
    headers: { ...headers, Authorization: `Bearer ${reader}`, ...(body && { 'Content-Type': 'application/octet-stream' }) },
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(time),
  }).catch(() => undefined)
}

/** What the server itself said. Anything else in between says nothing about a link. */
async function markOf(response?: Response): Promise<{ openink?: unknown; sizes?: unknown } | undefined> {
  if (!response) return
  const said: unknown = await response.json().catch(() => undefined)
  return said && typeof said === 'object' ? said : undefined
}

/** Exactly `size` bytes, or nothing. */
async function take(response: Response, size: number) {
  const bytes = new Uint8Array(size)
  let at = 0
  try {
    for (const reader = response.body!.getReader(); ; ) {
      const { done, value } = await reader.read()
      if (done) return at === size ? bytes : undefined
      if (at + value.length > size) return void reader.cancel()
      bytes.set(value, at)
      at += value.length
    }
  } catch {
    return
  }
}
