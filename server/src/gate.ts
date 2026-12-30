import { DurableObject } from 'cloudflare:workers'
import { blockOf, clock, DAY, LIMITS, today } from './limits.ts'
import type { Env } from './worker.ts'

/** The day the networks are counted for, and the key that hides them. */
interface Counting {
  day: number
  key: Uint8Array<ArrayBuffer>
  networks: number
}

/**
 * Counts what is stored, by the day it ends, and what each network added today.
 * It only ever adds: a sum goes when its day is over, never because something said that it was deleted (D101).
 */
export class Gate extends DurableObject<Env> {
  async take(kind: 'link' | 'turn', bytes: number, endDay: number, network: string): Promise<'ok' | 'full' | 'limit'> {
    const { kv } = this.ctx.storage
    let counting = this.#counting()
    const block = blockOf(network)
    const shares = [{ name: network, most: LIMITS.perNetwork }, ...(block === network ? [] : [{ name: block, most: LIMITS.perBlock }])]
    let hashes: string[]
    for (;;) {
      const { day, key } = counting
      hashes = await Promise.all(shares.map(({ name }) => keyed(key, name)))
      counting = this.#counting()
      if (counting.day === day) break // or midnight came in between, and the hashes are yesterday's
    }
    const size = bytes + LIMITS.overhead
    const counted = shares.map(({ most }, at) => {
      const key = `network/${hashes[at]}`
      const known = kv.get<{ links: number; bytes: number }>(key)
      return { key, most, isNew: !known, links: (known?.links ?? 0) + (kind === 'link' ? 1 : 0), bytes: (known?.bytes ?? 0) + size }
    })
    if (counted.some(({ most, links, bytes }) => links > most.links || bytes > most.bytes)) return 'limit'
    const networks = counting.networks + counted.filter(({ isNew }) => isNew).length
    if (networks > LIMITS.networks) return 'full' // which isn't this network's doing

    const sums = Object.entries(kv.get<Record<string, number>>('sums') ?? {}).filter(([day]) => Number(day) + LIMITS.grace >= today())
    if (sums.reduce((sum, [, stored]) => sum + stored, size) > LIMITS.total[kind]) return 'full'

    const next = Object.fromEntries(sums)
    next[endDay] = (next[endDay] ?? 0) + size
    this.ctx.storage.transactionSync(() => {
      kv.put('sums', next)
      for (const { key, links, bytes } of counted) kv.put(key, { links, bytes })
      kv.put('counting', { ...counting, networks })
    })
    return 'ok'
  }

  /** At midnight, so that no network is kept past its day. */
  async alarm() {
    const counting = this.ctx.storage.kv.get<Counting>('counting')
    if (counting && counting.day < today()) this.#forget()
    else if (counting) await this.ctx.storage.setAlarm(clock.now() + DAY / 24)
  }

  #counting(): Counting {
    const { kv } = this.ctx.storage
    const known = kv.get<Counting>('counting')
    if (known?.day === today()) return known
    this.#forget()
    const counting = { day: today(), key: crypto.getRandomValues(new Uint8Array(32)), networks: 0 }
    kv.put('counting', counting)
    void this.ctx.storage.setAlarm((counting.day + 1) * DAY)
    return counting
  }

  #forget() {
    const { kv } = this.ctx.storage
    this.ctx.storage.transactionSync(() => {
      for (const key of Array.from(kv.list({ prefix: 'network/' }), ([key]) => key)) kv.delete(key)
      kv.delete('counting')
    })
  }
}

async function keyed(key: Uint8Array<ArrayBuffer>, network: string) {
  const hmac = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return new Uint8Array(await crypto.subtle.sign('HMAC', hmac, new TextEncoder().encode(network))).toHex()
}
