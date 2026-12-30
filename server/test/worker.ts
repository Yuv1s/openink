// The real server, with what tests need to move: the clock, the limits, the network and what fails.
import server, { Envelope as RealEnvelope, Gate as RealGate, type Env } from '../src/worker.ts'
import type { Namespace } from 'cloudflare:workers'
import { clock, DAY, LIMITS } from '../src/limits.ts'

let ahead = 0
clock.now = () => Date.now() + ahead
/** What fails: `write`, `full`, `delete`, `alarm`, `count` (before it is counted) or `reply` (after). */
let failing = ''
let blocked = ''

export class Envelope extends RealEnvelope {
  constructor(...args: ConstructorParameters<typeof RealEnvelope>) {
    super(...args)
    const { storage } = this.ctx
    const { transactionSync, deleteAll, setAlarm } = storage
    storage.transactionSync = (work) =>
      transactionSync.call(storage, () => {
        const result = work()
        if (failing === 'write') throw new Error('write')
        if (failing === 'full') throw new Error('database or disk is full: SQLITE_FULL')
        return result
      }) as ReturnType<typeof work>
    storage.deleteAll = () => (failing.includes('delete') ? Promise.reject(new Error('delete')) : deleteAll.call(storage))
    storage.setAlarm = (time) => (failing.includes('alarm') ? Promise.reject(new Error('alarm')) : setAlarm.call(storage, time))
  }

  /** Cloudflare keeps `alarm` itself to itself. */
  ring() {
    return this.alarm()
  }

  /** Reads part 0, with its last day over after the first piece. */
  async readPastEnd() {
    const reader = this.read(0)!.body.getReader()
    await reader.read()
    ahead += DAY
    try {
      while (!(await reader.read()).done);
      return 'whole'
    } catch {
      return 'cut'
    }
  }

  async inside() {
    const { sql, kv } = this.ctx.storage
    const size = sql.databaseSize
    return { size, alarm: await this.ctx.storage.getAlarm(), keys: Array.from(kv.list({ prefix: '' }), ([key]) => key) }
  }
}

export class Gate extends RealGate {
  constructor(...args: ConstructorParameters<typeof RealGate>) {
    super(...args)
    const { storage } = this.ctx
    const { transactionSync } = storage
    storage.transactionSync = (work) =>
      transactionSync.call(storage, () => {
        const result = work()
        if (failing === 'count') throw new Error('count')
        return result
      }) as ReturnType<typeof work>
  }

  async take(...what: Parameters<RealGate['take']>) {
    const room = await super.take(...what)
    if (failing === 'reply') throw new Error('reply')
    return room
  }

  ring() {
    return this.alarm()
  }

  async inside() {
    const { kv } = this.ctx.storage
    return { sums: kv.get<Record<string, number>>('sums') ?? {}, alarm: await this.ctx.storage.getAlarm(), keys: Array.from(kv.list({ prefix: '' }), ([key]) => key) }
  }

  /** One network twice, with midnight while the first is being counted. */
  async midnight(endDay: number, network: string) {
    const first = this.take('link', 1, endDay, network)
    ahead += DAY
    return Promise.all([first, this.take('link', 1, endDay, network)])
  }
}

interface TestEnv extends Env {
  ENVELOPES: Namespace<Envelope>
  GATE: Namespace<Gate>
}

export default {
  async fetch(request: Request, env: TestEnv) {
    const url = new URL(request.url)
    if (url.pathname === '/test/set') {
      const set = (await request.json()) as { ahead?: number; failing?: string; blocked?: string; limits?: object }
      ahead = set.ahead ?? 0
      failing = set.failing ?? ''
      blocked = set.blocked ?? ''
      Object.assign(LIMITS, set.limits)
      return Response.json(LIMITS)
    }
    if (url.pathname === '/test/alarm') {
      await env.ENVELOPES.getByName(url.searchParams.get('address')!).ring()
      return new Response()
    }
    if (url.pathname === '/test/inside') return Response.json(await env.ENVELOPES.getByName(url.searchParams.get('address')!).inside())
    if (url.pathname === '/test/past') return new Response(await env.ENVELOPES.getByName(url.searchParams.get('address')!).readPastEnd())
    const gate = env.GATE.getByName('gate')
    if (url.pathname === '/test/gate') return Response.json(await gate.inside())
    if (url.pathname === '/test/gate/alarm') {
      await gate.ring()
      return new Response()
    }
    if (url.pathname === '/test/gate/midnight') return Response.json(await gate.midnight(Number(url.searchParams.get('day')), url.searchParams.get('network')!))
    const headers = new Headers(request.headers)
    headers.set('CF-Connecting-IP', headers.get('X-Test-Network') ?? '192.0.2.1')
    return server.fetch(new Request(request, { headers }), { ...env, BLOCKED: blocked })
  },
}
