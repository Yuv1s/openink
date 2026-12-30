import { day } from '@/certificate'
import { endOf, newCode, newOwner, readerOf, today } from '@/lib/link/code'
import { ask, hasLinks } from '@/lib/link/courier'
import type { Judged } from '@/lib/request/judge'
import { callOff, forgetLink, getRequest, keepLink, listLinks, listRequests, noteLink, reopenLink, startLink, type LinkRecord, type OpenLink, type StoppingLink } from '@/lib/store'
import { followHere, handedOver, importRequest, newestOf, noSpace, turnsHere } from '@/opening'
import { digestOf, judge, startsWith } from '@/requests'

// The links that requests go round by (BUILDPLAN §11, Phase 8). What each one is, is in the store; here it is made,
// opened, followed and stopped at the link server.

type Bytes = Uint8Array<ArrayBuffer>

/** Why the server didn't take something. */
export type Refused = 'large' | 'full' | 'limit' | 'away'

type Signer = Judged['turns'][number]['signer']
/** The link and what is here went different ways: who signed the first turn that differs, as each of the two has it. */
export interface Apart {
  here?: Signer
  there?: Signer
}
export type Brought = 'same' | 'taken' | 'over' | Apart | Refused

const EVERY_MS = 60_000

/** What people get. The code stays in their browser, as what is after a # goes to no server. */
export const urlOf = ({ code }: OpenLink) => `${new URL('.', window.location.href).href}#/sign/${code}`

/** The last day a link works, in words. */
export const lastDayOf = ({ endDay }: LinkRecord) => day(endOf(endDay).getTime() - 1)

/**
 * Of a request's links the one that is used: the one made here, or else the one that was opened last. `ended` when that
 * one is over, as another one that was opened can be somebody else's.
 */
export function inUse(links: readonly LinkRecord[]): OpenLink | 'ended' | undefined {
  const works = (link: LinkRecord): link is OpenLink => 'code' in link && link.endDay >= today()
  const out = links.filter((link): link is Exclude<LinkRecord, StoppingLink> => link.state !== 'making' && link.state !== 'stopping').sort((a, b) => b.at - a.at)
  const first = out.find((link) => works(link) && link.owner) ?? out[0]
  return first && (works(first) ? first : 'ended')
}

/** Asks the server to drop every link that is to be stopped, and gives those that it couldn't be asked about. */
export async function stopLinks(): Promise<StoppingLink[]> {
  const stopping = (await listLinks()).filter((link) => link.state === 'stopping')
  const left = await Promise.all(
    stopping.map(async (link) => {
      // Also when its last day seems over: this device's clock can be wrong, and only this can stop it.
      if ((await ask('stop', { reader: link.reader, owner: link.owner })) === 'away') return [link]
      await forgetLink(link.address)
      return []
    }),
  )
  return left.flat()
}

/**
 * Makes the link for a request that is kept here, from this file of it, which `first` people have signed. Gives why it
 * couldn't: `date` when this device's clock is wrong, `stopped` when that was done meanwhile, as in another tab or by the
 * `signal`. That one also stops a link whose answer was lost.
 */
export async function makeLink(requestId: string, pdf: Bytes, first: number, signal: AbortSignal): Promise<Refused | 'stopped' | 'date' | undefined> {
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
    if (answer !== 'conflict' && answer !== 'gone') return answer
    await forgetLink(link.address) // it was stopped or never taken, so nothing is there and nothing can be
    if (answer === 'gone') return 'date'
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

/** Reads what a link has, up to a part that nobody with the link sealed. */
async function partsIn(code: string, sizes: readonly number[]) {
  const parts: Bytes[] = []
  for (const [part, size] of sizes.entries()) {
    const read = await ask('read', { code, part, size })
    if (read === 'gone' || read === 'away') return read
    if (read === 'broken') break
    parts.push(read)
  }
  return parts
}

async function apart(ours: Bytes, theirs: Bytes, { turns }: Judged): Promise<Apart> {
  const mine = await judge(ours).catch(() => undefined) // that they are apart is known without it
  const at = turns.findIndex(({ end }) => !startsWith(ours, theirs.subarray(0, end)))
  return { here: mine?.turns[at]?.signer, there: turns[at]?.signer }
}

/**
 * How many of these turns are to be in a link. All of them in one that was made here. One that was opened may come from
 * anybody with an earlier copy, so that only gets what the person sent on or back.
 */
const dueIn = ({ owner, due = 0 }: OpenLink, turns: number) => (owner ? turns : Math.min(turns, due))

async function bring(link: OpenLink, isAgain = false): Promise<Brought> {
  const { address, requestId, code, first, sent } = link
  const note = (heard: Parameters<typeof noteLink>[1]) =>
    noteLink(address, heard).catch((error: unknown) => {
      if (noSpace(error)) return link // not even for that, so it stays as it was
      throw error
    })
  const over = async (state: 'ended' | 'broken') => {
    await note({ state })
    return 'over' as const
  }
  const looked = await ask('look', { code })
  if (looked === 'gone') return over('ended')
  if (looked === 'away') return looked
  const request = await getRequest(requestId)
  if (!request) return 'over' // deleted meanwhile, which stops the link
  const { documentId } = request
  const { pdf } = await newestOf(request)
  // `sent` is only for turns in the file that is kept, as that one stays and only grows. Another is gone with this window.
  const isKept = pdf === request.pdf
  const last = first + looked.sizes.length - 1
  if (isKept && request.turns === last && sent >= last) return 'same'
  const ours = new Uint8Array(await pdf.arrayBuffer())

  if (!isKept || request.turns < last || sent < last) {
    const parts = await partsIn(code, looked.sizes)
    if (parts === 'gone') return over('ended')
    if (parts === 'away') return parts
    const good = await goodOf(parts, requestId, first)
    if (!good) return over('broken')
    const { bytes: theirs, judged, unclear } = good
    // Before anything is noted: what the link has says nothing of the turns here then, whatever comes after it.
    if (!startsWith(ours, theirs) && !startsWith(theirs, ours)) return apart(ours, theirs, judged)
    if (!isKept && ours.length <= theirs.length) await handedOver(documentId, address)
    const there = judged.turns.length
    const isTaken = ours.length < theirs.length
    if (isTaken) {
      if (isKept) await note({ sent: request.turns }) // also when there is no room for the rest
      const how = (await followHere(theirs, judged))?.how
      if (!how) return 'over' // deleted meanwhile
      if (how === 'other') return 'away' // signed in another tab meanwhile, and the next look says by whom
    }
    const now = await note({ ...(!unclear && { state: there < last ? 'broken' : 'live' }), ...((isKept || isTaken) && { sent: there }) })
    if (isTaken) return 'taken'
    if (unclear) throw unclear
    if (there < last || now?.state !== 'live') return 'over' // it stopped working, or is to be stopped
  }

  if (dueIn(link, turnsHere(request)) > last) {
    const mine = await judge(ours)
    if (!mine) return {} // it was judged as it was taken, so this can't be
    const ends = [mine.sent, ...mine.turns.map(({ end }) => end)]
    const due = dueIn(link, mine.turns.length)
    for (let turn = last; turn < due; turn++) {
      const added = await ask('add', { code, part: turn + 1 - first, bytes: ours.slice(ends[turn], ends[turn + 1]) })
      if (added === 'gone') return over('ended')
      if (added === 'conflict') return isAgain ? 'away' : bring(link, true) // somebody was faster, or it had arrived and the answer was lost
      if (added !== 'added') return added
      if (isKept) await note({ sent: turn + 1 })
    }
    if (!isKept && due === mine.turns.length) await handedOver(documentId, address)
  }
  return 'same'
}

const looks = new Map<string, { at: number; coming: Promise<Brought> }>()
// Links that another look does nothing for. Only for as long as this window is open, so the next one tries once more.
const stuck = new Map<string, Apart | 'large'>()

/**
 * Brings a link and what is here together: takes what others signed, and adds what is due there. `same`: the server has
 * all that is due, and nothing that isn't here. `taken` changed the request here, `over` only the link. Where the two went
 * different ways, both stay as they are. Throws when something in the link couldn't be judged or kept, once what is good
 * before it was taken.
 */
export function bringUp(link: OpenLink): Promise<Brought> {
  const { address } = link
  const before = Promise.resolve(looks.get(address)?.coming).catch(() => {}) // two at once would take or add the same turn twice
  const coming = before
    .then(() => bring(link))
    .then((how) => {
      if (typeof how === 'object' || how === 'large') stuck.set(address, how)
      else if (how !== 'away' && how !== 'limit' && how !== 'full') stuck.delete(address)
      return how
    })
  looks.set(address, { at: performance.now(), coming })
  return coming
}

/** The same, but at most once a minute. */
export function lookAt(link: OpenLink) {
  const known = looks.get(link.address)
  return known && performance.now() - known.at < EVERY_MS ? known.coming : bringUp(link)
}

/** Whether somebody signed one copy through the link and somebody else another one, as far as this window has seen. */
export const isParted = ({ address }: LinkRecord) => typeof stuck.get(address) === 'object'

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
  let full: unknown
  for (const link of links) {
    const request = requests.find(({ id }) => id === link.requestId)
    if (link.state !== 'live' || !request || link.sent >= request.people.length) continue
    if (stuck.has(link.address)) {
      isNew ||= isParted(link) // it may have come out while this looked at another
      continue
    }
    try {
      const how = await lookAt(link)
      isNew ||= how === 'taken' || how === 'over' || typeof how === 'object'
    } catch (error) {
      // Any other says nothing of the link, such as a check that ran out of time. The next look tries again.
      if (noSpace(error)) full = error
    }
  }
  if (full) throw full
  return isNew
}

/** Adds what is due in a link and isn't there yet, at most once a minute. */
export async function sendWaiting(): Promise<void> {
  if (!hasLinks) return
  const [links, requests] = await Promise.all([listLinks(), listRequests()])
  for (const link of links) {
    const request = requests.find(({ id }) => id === link.requestId)
    if (link.state === 'live' && request && dueIn(link, turnsHere(request)) > link.sent && !stuck.has(link.address)) await lookAt(link).catch(() => {})
  }
}

/** Does this now, and each time the window comes to the front. Gives what ends that. */
export function whenInFront(look: () => void) {
  const now = () => {
    if (!document.hidden) look()
  }
  now()
  window.addEventListener('focus', now)
  document.addEventListener('visibilitychange', now)
  return () => {
    window.removeEventListener('focus', now)
    document.removeEventListener('visibilitychange', now)
  }
}

/**
 * Opens a link that somebody was sent, as a file that was dropped on Home, and gives its document. `gone`: it ended or
 * was stopped. `bad`: what it has isn't something to sign. What is on this device already opens in any case. Throws when
 * it couldn't be checked or kept.
 */
export async function openLink(code: string): Promise<{ id: string } | 'bad' | 'gone' | 'away'> {
  const { reader, address, endDay } = await readerOf(code)
  const known = (await listLinks()).find((link) => link.address === address)
  const request = known && (await getRequest(known.requestId))
  if (request) {
    await reopenLink(address).catch(() => {}) // so what is signed now goes back through this one
    if (known.state === 'live') await bringUp(known).catch(() => {})
    return { id: request.documentId }
  }
  const looked = await ask('look', { code })
  if (typeof looked === 'string') return looked
  const parts = await partsIn(code, looked.sizes)
  if (typeof parts === 'string') return parts
  const [start] = parts
  const judged = start && (await judge(start))
  if (!judged) return 'bad'
  const [requestId, first, digest] = [judged.manifest.id, judged.turns.length, await digestOf(start)]
  const last = first + looked.sizes.length - 1
  const good = (parts.length > 1 && (await goodOf(parts, requestId, first))) || { bytes: start, judged, unclear: undefined }
  const sent = good.judged.turns.length
  const id = await importRequest(good.bytes, good.judged)
  await keepLink({ address, requestId, endDay, code, reader, digest, first, sent, state: sent < last && !good.unclear ? 'broken' : 'live', at: Date.now() })
  return { id }
}
