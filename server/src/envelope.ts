import { DurableObject } from 'cloudflare:workers'
import { blockOf, clock, DAY, LIMITS, today } from './limits.ts'
import type { Env } from './worker.ts'

interface Kept {
  endDay: number
  /** SHA-256 of the owner token, in hex. */
  owner: string
  sizes: number[]
  /** Nothing but this mark is left. */
  stopped?: true
}

export interface Upload {
  part: number
  endDay: number
  length: number
  network: string
  /** With part 0 only. */
  owner?: string
}

export type Taken = 'added' | 'same' | 'conflict' | 'gone' | 'large' | 'full' | 'limit' | 'busy' | 'broken'

/** What all uploads in this process hold, as objects can share its memory. */
let held = 0
/** And how much of it each network's block does, so that one can't keep out all others. */
const holding = new Map<string, number>()

/** What the server holds for one link. Its name is the address, so whoever reaches it has the reader token. */
export class Envelope extends DurableObject<Env> {
  #uploading = false

  /** Only reads: an object that never wrote anything stops existing by itself. */
  #kept() {
    return this.ctx.storage.kv.get<Kept>('envelope')
  }

  look() {
    const kept = this.#kept()
    return kept && !kept.stopped && today() <= kept.endDay ? { sizes: kept.sizes, endDay: kept.endDay } : undefined
  }

  read(part: number): { size: number; body: ReadableStream<Uint8Array> } | undefined {
    const size = this.look()?.sizes[part]
    if (size === undefined) return undefined
    const { kv } = this.ctx.storage
    let piece = 0
    const body = new ReadableStream({
      type: 'bytes',
      pull: (controller) => {
        const bytes = this.look() && kv.get<Uint8Array<ArrayBuffer>>(`part/${part}/${piece++}`)
        // Stopped or ended while it was read: an error, or what came so far would look whole.
        if (!bytes) return controller.error(new Error('gone'))
        controller.enqueue(bytes)
        if (piece * LIMITS.piece >= size) controller.close()
      },
    })
    return { size, body }
  }

  async add(upload: Upload, body: ReadableStream<Uint8Array>): Promise<Taken> {
    const block = blockOf(upload.network)
    const theirs = (holding.get(block) ?? 0) + upload.length
    const early = this.#refuses(upload) ?? (this.#uploading || held + upload.length > LIMITS.uploads || theirs > LIMITS.uploads / 2 ? 'busy' : undefined)
    if (early) {
      // Read to its end and dropped: cut off, the sender might never hear why.
      await readAll(body, upload.length)
      return early
    }
    this.#uploading = true
    held += upload.length
    holding.set(block, theirs)
    try {
      const bytes = new Uint8Array(upload.length)
      if (!(await readAll(body, upload.length, bytes))) return 'broken'
      const late = this.#refuses(upload)
      if (late) return late
      const room = await this.env.GATE.getByName('gate').take(upload.part ? 'turn' : 'link', upload.length, upload.endDay, upload.network)
      if (room !== 'ok') return room
      // From here to the end nothing else gets a turn, so what is checked still holds as it is written.
      const last = this.#refuses(upload)
      if (last) return last
      this.#write(upload, bytes)
      return 'added'
    } finally {
      this.#uploading = false
      held -= upload.length
      const left = holding.get(block)! - upload.length
      if (left) holding.set(block, left)
      else holding.delete(block)
    }
  }

  /** Leaves a mark, also where nothing is yet, so that nothing can be put behind this link any more. */
  async stop(owner: string, endDay: number, network: string): Promise<'stopped' | 'gone' | 'full' | 'limit'> {
    const isOthers = () => {
      const kept = this.#kept()
      return today() > endDay || (kept !== undefined && kept.owner !== owner)
    }
    if (isOthers()) return 'gone'
    if (!this.#kept()) {
      const room = await this.env.GATE.getByName('gate').take('link', 0, endDay, network)
      if (room !== 'ok') return room
      if (isOthers()) return 'gone'
    }
    const { kv } = this.ctx.storage
    this.ctx.storage.transactionSync(() => {
      for (const key of Array.from(kv.list({ prefix: 'part/' }), ([key]) => key)) kv.delete(key)
      kv.put('envelope', { endDay, owner, sizes: [], stopped: true } satisfies Kept)
    })
    await this.ctx.storage.setAlarm(endOf(endDay))
    return 'stopped'
  }

  async alarm() {
    const kept = this.#kept()
    if (kept && today() <= kept.endDay) return this.ctx.storage.setAlarm(endOf(kept.endDay))
    // Cloudflare tries a failed alarm only a few times. So the next one is stored first, where a deletion that breaks
    // this object can't take it along; one that works does. A full database may refuse it, and can still delete.
    const isStored = await this.ctx.storage.setAlarm(clock.now() + DAY / 24).then(() => this.ctx.storage.sync()).then(() => true, () => false)
    try {
      await this.ctx.storage.deleteAll()
    } catch (error) {
      if (!isStored) throw error
    }
  }

  #refuses({ part, endDay, length, owner }: Upload): Taken | undefined {
    if (today() > endDay) return 'gone'
    const kept = this.#kept()
    if (part === 0) {
      if (!kept) return undefined
      return !kept.stopped && kept.owner === owner ? 'same' : 'conflict'
    }
    if (!kept || kept.stopped) return 'gone'
    if (kept.sizes.length !== part) return 'conflict'
    if (part >= LIMITS.parts || kept.sizes.reduce((sum, size) => sum + size, length) > LIMITS.envelope) return 'large'
    return undefined
  }

  #write({ part, endDay, owner = '' }: Upload, bytes: Uint8Array<ArrayBuffer>) {
    const { kv } = this.ctx.storage
    this.ctx.storage.transactionSync(() => {
      const kept = this.#kept() ?? { endDay, owner, sizes: [] }
      for (let at = 0, piece = 0; at < bytes.length; at += LIMITS.piece, piece++) {
        kv.put(`part/${part}/${piece}`, bytes.slice(at, at + LIMITS.piece))
      }
      kv.put('envelope', { ...kept, sizes: [...kept.sizes, bytes.length] } satisfies Kept)
    })
    // Not waited for: it is stored together with the parts, or neither is.
    if (part === 0) void this.ctx.storage.setAlarm(endOf(endDay))
  }
}

/** A few minutes after midnight, when the day's allowance is new, and not all in one second. */
const endOf = (endDay: number) => (endDay + 1) * DAY + 5 * 60_000 + Math.floor(Math.random() * 30 * 60_000)

/** Whether exactly `length` bytes came, and in time. */
async function readAll(body: ReadableStream<Uint8Array>, length: number, into?: Uint8Array) {
  const reader = body.getReader()
  const end = Date.now() + LIMITS.start
  let at = 0
  try {
    for (;;) {
      // Only what has arrived buys more time, not what was announced.
      const next = await within(Math.min(LIMITS.idle, end + (at / LIMITS.pace) * 1000 - Date.now()), reader.read())
      if (next.done) return at === length
      if (at + next.value.length > length) return false
      into?.set(next.value, at)
      at += next.value.length
    }
  } catch {
    return false
  } finally {
    void reader.cancel().catch(() => {})
  }
}

function within<T>(time: number, work: Promise<T>) {
  let timer: ReturnType<typeof setTimeout>
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('late')), time)
  })
  return Promise.race([work, late]).finally(() => clearTimeout(timer))
}
