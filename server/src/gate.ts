import { DurableObject } from 'cloudflare:workers'
import { clock, DAY, LIMITS, today } from './limits.ts'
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
    let hash: string
    for (;;) {
      const { day, key } = counting
      hash = await keyed(key, network)
      counting = this.#counting()
      if (counting.day === day) break // or midnight came in between, and the hash is yesterday's
    }
    const known = kv.get<{ links: number; bytes: number }>(`network/${hash}`)
    if (!known && counting.networks >= LIMITS.networks) return 'limit'
    const links = (known?.links ?? 0) + (kind === 'link' ? 1 : 0)
    const sent = (known?.bytes ?? 0) + bytes
    if (links > LIMITS.perNetwork.links || sent > LIMITS.perNetwork.bytes) return 'limit'

    const sums = Object.entries(kv.get<Record<string, number>>('sums') ?? {}).filter(([day]) => Number(day) + LIMITS.grace >= today())
    const size = bytes + LIMITS.overhead
    if (sums.reduce((sum, [, stored]) => sum + stored, size) > LIMITS.total[kind]) return 'full'

    const next = Object.fromEntries(sums)
    next[endDay] = (next[endDay] ?? 0) + size
    this.ctx.storage.transactionSync(() => {
      kv.put('sums', next)
      kv.put(`network/${hash}`, { links, bytes: sent })
      if (!known) kv.put('counting', { ...counting, networks: counting.networks + 1 })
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
