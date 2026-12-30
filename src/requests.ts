import type { Judged } from '@/lib/request/judge'
import type { Manifest } from '@/lib/request/layer'
import { isSame } from '@/lib/request/ask'
import { sameBytes } from '@/lib/sign/verify'
import { addDocument, getRequest, listLinks, setSent, StoreError, takeRequest, type RequestRecord } from '@/lib/store'
import { askWriter, WriterError } from '@/lib/writer'

// The requests on this device (BUILDPLAN §11): each is the file last accepted, and takes the place of the one before it
// only when it grew from it.

const JUDGE_TIMEOUT_MS = 20_000

type Bytes = Uint8Array<ArrayBuffer>

/** What a request comes to, or nothing when it isn't as OpenInk makes them. Throws when it couldn't be checked. */
export async function judge(bytes: Bytes): Promise<Judged | undefined> {
  try {
    return (await askWriter({ judge: bytes }, AbortSignal.timeout(JUDGE_TIMEOUT_MS))).judged
  } catch (error) {
    if (error instanceof WriterError && error.reason === 'unreadable') return undefined
    throw error
  }
}

/** SHA-256, in hex. */
export async function digestOf(bytes: Bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** What is kept of a judged file, apart from whose document it is. */
export async function recordOf(bytes: Bytes, { manifest, turns }: { manifest: Manifest; turns: number }, here: boolean): Promise<Omit<RequestRecord, 'documentId'>> {
  return {
    id: manifest.id,
    people: manifest.people.map(({ name, email }) => ({ name, email })),
    turns,
    pdf: new Blob([bytes], { type: 'application/pdf' }),
    digest: await digestOf(bytes),
    here,
  }
}

export const startsWith = (bytes: Bytes, start: Bytes) => bytes.length >= start.length && sameBytes(bytes.subarray(0, start.length), start)

/**
 * Follows a request that came back. `same` changed nothing, `grew` was taken, `older` is one that the file here grew
 * from, and `other` grew another way, so the one here stays. Nothing when this device doesn't have the request.
 * `looseOf` gives a newer file that a document has and there was no room for. It counts only where it grew from the one here.
 */
export async function follow(bytes: Bytes, { manifest, turns }: Judged, looseOf: (documentId: string) => Blob | undefined) {
  const known = await getRequest(manifest.id)
  if (!known) return undefined
  const { documentId } = known
  const stored = new Uint8Array(await known.pdf.arrayBuffer())
  const held = looseOf(documentId)
  const signed = held && new Uint8Array(await held.arrayBuffer())
  const loose = signed && startsWith(signed, stored) ? signed : undefined
  const newest = loose ?? stored
  if (!loose && sameBytes(bytes, newest)) return { documentId, how: 'same' as const }
  if (startsWith(bytes, newest)) {
    const next = manifest.people.at(turns.length)
    // What was signed here, now that there is room. And one that goes round by a link still goes on from here, unless it came back for the sender to sign.
    const here = bytes.length === newest.length || (known.here && !!next && !isSame(next, manifest.sender) && (await listLinks(manifest.id)).length > 0)
    await takeRequest({ ...(await recordOf(bytes, { manifest, turns: turns.length }, here)), documentId }, known.digest)
    return { documentId, how: 'grew' as const }
  }
  return { documentId, how: startsWith(newest, bytes) ? ('older' as const) : ('other' as const) }
}

/** Keeps a request that the person has just saved or shared, as a document of its own. Doing so again only notes the time. */
export async function keepSent({ pdf, manifest }: { pdf: Blob; manifest: Manifest }, pageCount: number, isSent: boolean) {
  const bytes = new Uint8Array(await pdf.arrayBuffer())
  const record = await recordOf(bytes, { manifest, turns: 0 }, true)
  if (!(await getRequest(manifest.id))) {
    try {
      return void (await addDocument(`${manifest.title}.pdf`, bytes, pageCount, { ...record, ...(isSent && { sentAt: Date.now() }) }))
    } catch (error) {
      if (!(error instanceof StoreError && error.reason === 'changed')) throw error // a second tap was first
    }
  }
  if (isSent) await setSent(manifest.id, record.digest)
}
