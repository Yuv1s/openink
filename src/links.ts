import { day } from '@/certificate'
import { endOf, newCode, newOwner, readerOf, today } from '@/lib/link/code'
import { ask, hasLinks } from '@/lib/link/courier'
import { callOff, forgetLink, getRequest, listLinks, listRequests, noteLink, startLink, StoreError, type LinkRecord, type OpenLink, type StoppingLink } from '@/lib/store'
import { followHere, newestOf } from '@/opening'
import { digestOf, judge, startsWith } from '@/requests'

// The links that requests go round by (BUILDPLAN §11, Phase 8). What each one is, is in the store; here it is made,
// followed and stopped at the link server.

type Bytes = Uint8Array<ArrayBuffer>

/** Why the server didn't take something. */
export type Refused = 'large' | 'full' | 'limit' | 'away'

const EVERY_MS = 60_000

/** What people get. The code stays in their browser, as what is after a # goes to no server. */
export const urlOf = ({ code }: OpenLink) => `${new URL('.', window.location.href).href}#/sign/${code}`

/** The last day a link works, in words. */
export const lastDayOf = ({ endDay }: LinkRecord) => day(endOf(endDay).getTime() - 1)

/** Of a request's links the one to send out, `ended` when that is all that is left of them, or nothing. */
export function inUse(links: readonly LinkRecord[]): OpenLink | 'ended' | undefined {
  const out = links.filter(({ state }) => state !== 'making' && state !== 'stopping')
  const [first] = out
    .filter((link): link is OpenLink => 'code' in link && link.endDay >= today())
    .sort((a, b) => Number(!!b.owner) - Number(!!a.owner) || b.at - a.at) // one made here comes before one that was only opened
  return first ?? (out.length ? 'ended' : undefined)
}

/** Asks the server to drop every link that is to be stopped, and gives those that it couldn't be asked about. */
export async function stopLinks(): Promise<StoppingLink[]> {
  const stopping = (await listLinks()).filter((link) => link.state === 'stopping')
  const left = await Promise.all(
    stopping.map(async (link) => {
      if (link.endDay >= today() && (await ask('stop', { reader: link.reader, owner: link.owner })) === 'away') return [link]
      await forgetLink(link.address)
      return []
    }),
  )
  return left.flat()
}

/**
 * Makes the link for a request that is kept here, from this file of it, which `first` people have signed. Gives why it
 * couldn't: `stopped` when that was done meanwhile, as in another tab or by the `signal`. That one also stops a link
 * whose answer was lost.
 */
export async function makeLink(requestId: string, pdf: Bytes, first: number, signal: AbortSignal): Promise<Refused | 'stopped' | undefined> {
  const digest = await digestOf(pdf)
  for (let isAgain = false; ; isAgain = true) {
    if (signal.aborted) return 'stopped'
    const code = newCode()
    const link = await startLink({ ...(await readerOf(code)), requestId, code, owner: newOwner(), digest, first, sent: 0, state: 'making', at: Date.now() })
    stopLinks().catch(() => {}) // the ones it takes the place of
    if (link.state === 'live') return undefined
    const off = () => void callOff(link.address).then(stopLinks).catch(() => {})
    if (signal.aborted) off()
    signal.addEventListener('abort', off, { once: true })
    const answer = await ask('make', { code: link.code, owner: link.owner, pdf })
    if (answer === 'large' || answer === 'full' || answer === 'limit') signal.removeEventListener('abort', off) // nothing is there
    if (answer === 'made') return (await noteLink(link.address, { state: 'live', sent: first }))?.state === 'live' ? undefined : 'stopped'
    if (answer !== 'conflict') return answer
    await forgetLink(link.address) // it was stopped, so nothing is there and nothing can be
    if (isAgain) return 'stopped'
  }
}

/**
 * The most of these parts that is a good version of the request. Whoever has the link can add something else after that.
 * `unclear` is why more of them couldn't be judged, which doesn't say that they are bad.
 */
async function goodOf(parts: Bytes[], requestId: string, first: number) {
  let unclear: unknown
  for (; parts.length; parts.pop()) {
    const bytes = new Uint8Array(await new Blob(parts).arrayBuffer())
    try {
      const judged = await judge(bytes)
      if (judged?.manifest.id === requestId && judged.turns.length === first + parts.length - 1) return { bytes, judged, unclear }
    } catch (error) {
      unclear ??= error
    }
  }
  if (unclear) throw unclear
}

/**
 * Brings a link and what is here together: takes what others signed, and adds what the server lacks. `taken` changed
 * the request here, `over` only the link, and with `other` the two went different ways, so both stay as they are.
 * Throws when something in the link couldn't be judged or kept, once what is good before it was taken.
 */
export async function bringUp({ address, requestId, endDay, code, first, sent }: OpenLink): Promise<'same' | 'taken' | 'over' | 'other' | Refused> {
  const over = async (state: 'ended' | 'broken') => {
    await noteLink(address, { state })
    return 'over' as const
  }
  if (endDay < today()) return over('ended')
  const looked = await ask('look', { code })
  if (looked === 'gone') return over('ended')
  if (looked === 'away') return looked
  const request = await getRequest(requestId)
  if (!request) return 'same' // deleted meanwhile, which stops the link
  const { pdf } = await newestOf(request)
  const last = first + looked.sizes.length - 1
  if (pdf === request.pdf && request.turns === last && sent >= last) return 'same'

  const parts: Bytes[] = []
  for (const [part, size] of looked.sizes.entries()) {
    const read = await ask('read', { code, part, size })
    if (read === 'gone') return over('ended')
    if (read === 'away') return read
    if (read === 'broken') break
    parts.push(read)
  }
  const good = await goodOf(parts, requestId, first)
  if (!good) return over('broken')
  const [theirs, ours] = [good.bytes, new Uint8Array(await pdf.arrayBuffer())]
  const there = good.judged.turns.length
  let isTaken = false
  if (!startsWith(ours, theirs)) {
    const how = startsWith(theirs, ours) && (await followHere(theirs, good.judged))?.how
    isTaken = how === 'grew' || how === 'same'
    if (!isTaken && there === last) return 'other'
  }
  if (good.unclear) {
    await noteLink(address, { sent: there })
    if (isTaken) return 'taken'
    throw good.unclear
  }
  const now = await noteLink(address, { state: there < last ? 'broken' : 'live', sent: there })
  if (isTaken) return 'taken'
  if (there < last) return 'over'
  if (ours.length === theirs.length || now?.state !== 'live') return 'same' // or it is to be stopped
  const mine = await judge(ours)
  if (!mine) return 'other' // it was judged as it was taken, so this can't be
  const ends = [mine.sent, ...mine.turns.map(({ end }) => end)]
  for (let turn = there; turn < mine.turns.length; turn++) {
    const added = await ask('add', { code, part: turn + 1 - first, bytes: ours.slice(ends[turn], ends[turn + 1]) })
    if (added === 'gone') return over('ended')
    if (added === 'conflict') return 'away' // somebody was faster: the next look says who
    if (added !== 'added') return added
    await noteLink(address, { sent: turn + 1 })
  }
  return 'same'
}

let lookedAt = -Infinity

/**
 * Looks at every link that isn't complete yet, at most once a minute, and tries again to stop those that have to go.
 * True when Home has something new to show. Throws when somebody signed and there is no room for it.
 */
export async function followLinks(): Promise<boolean> {
  if (!hasLinks || performance.now() - lookedAt < EVERY_MS) return false
  lookedAt = performance.now()
  stopLinks().catch(() => {})
  const [links, requests] = await Promise.all([listLinks(), listRequests()])
  let isNew = false
  let full: StoreError | undefined
  for (const link of links) {
    const request = requests.find(({ id }) => id === link.requestId)
    if (link.state !== 'live' || !request || link.sent >= request.people.length) continue
    try {
      const how = await bringUp(link)
      isNew ||= how === 'taken' || how === 'over'
    } catch (error) {
      // Any other says nothing of the link, such as a check that ran out of time. The next look tries again.
      if (error instanceof StoreError && error.reason === 'no-space') full = error
    }
  }
  if (full) throw full
  return isNew
}
