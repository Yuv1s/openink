import type { Namespace } from 'cloudflare:workers'
import { Envelope, type Taken } from './envelope.ts'
import { Gate } from './gate.ts'
import { LIMITS, today } from './limits.ts'

export { Envelope, Gate }

export interface Env {
  ENVELOPES: Namespace<Envelope>
  GATE: Namespace<Gate>
  /** The origins whose pages may read the answers, with spaces between. */
  ORIGIN: string
  /** Addresses of reported links, with spaces between. */
  BLOCKED: string
}

/** Only an answer with this mark says something about a link; anything else is "couldn't reach it". */
const answer = (status: number, openink: string, more: object = {}) => Response.json({ openink, ...more }, { status })

const gone = () => answer(404, 'gone')

const STATUS: Record<Taken | 'stopped', number> = {
  added: 201,
  same: 200,
  stopped: 200,
  broken: 400,
  gone: 404,
  conflict: 409,
  large: 413,
  limit: 429,
  busy: 503,
  full: 507,
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get('Origin')
    const isOurs = origin !== null && env.ORIGIN.split(' ').includes(origin)
    let response: Response
    try {
      response = origin !== null && !isOurs ? new Response(null, { status: 403 }) : request.method === 'OPTIONS' ? new Response(null, { status: 204 }) : await route(request, env)
    } catch (error) {
      // Cloudflare's own words for no room left on the account, which trying again won't change.
      response = String(error).includes('SQLITE_FULL') ? answer(STATUS.full, 'full') : new Response(null, { status: 500 })
    }
    const headers = new Headers(response.headers)
    headers.set('Cache-Control', 'no-store')
    headers.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; sandbox")
    headers.set('Referrer-Policy', 'no-referrer')
    headers.set('Vary', 'Origin')
    headers.set('X-Content-Type-Options', 'nosniff')
    if (isOurs) {
      headers.set('Access-Control-Allow-Origin', origin)
      if (request.method === 'OPTIONS') {
        headers.set('Access-Control-Allow-Headers', 'authorization, content-type, x-owner')
        headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE')
        headers.set('Access-Control-Max-Age', '7200')
      }
    }
    return new Response(response.body, { status: response.status, headers })
  },
}

async function route(request: Request, env: Env): Promise<Response> {
  const { method, headers } = request
  const [, isEnvelope, digits] = /^\/v1\/(?:(envelope)|parts\/(\d{1,2}))$/.exec(new URL(request.url).pathname) ?? []
  const part = Number(digits ?? 0)
  const isKnown = isEnvelope ? ['GET', 'POST', 'DELETE'].includes(method) : digits !== undefined && (method === 'GET' || (method === 'PUT' && part > 0))
  if (!isKnown) return new Response(null, { status: 404 })

  const [, days, token] = /^Bearer (\d{5})\.([\w-]{43})$/.exec(headers.get('Authorization') ?? '') ?? []
  const endDay = Number(days)
  // One day more than a link lasts, for a clock that is ahead.
  if (!token || endDay < today() || endDay > today() + LIMITS.days + 1) return gone()
  const address = await sha256(`${days}.${token}`)
  if (env.BLOCKED.split(/\s+/).includes(address)) return gone()
  const envelope = env.ENVELOPES.getByName(address)
  const network = networkOf(headers.get('CF-Connecting-IP') ?? '')

  if (method === 'GET') {
    if (isEnvelope) {
      const found = await envelope.look()
      return found ? answer(200, 'here', found) : gone()
    }
    const found = await envelope.read(part)
    if (!found) return gone()
    return new Response(found.body, {
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment', 'Content-Length': String(found.size) },
    })
  }

  const owner = headers.get('X-Owner') ?? ''
  if (method === 'DELETE') {
    if (!/^[\w-]{43}$/.test(owner)) return gone()
    const how = await envelope.stop(await sha256(owner), endDay, network)
    return answer(STATUS[how], how)
  }

  if (method === 'POST' && !/^[\da-f]{64}$/.test(owner)) return answer(400, 'broken')
  const length = headers.get('Content-Length') ?? ''
  if (!/^[1-9]\d{0,8}$/.test(length) || !request.body) return answer(411, 'broken')
  if (Number(length) > (part ? LIMITS.turn : LIMITS.file)) return answer(413, 'large')
  const how = await envelope.add({ part, endDay, length: Number(length), network, ...(part ? {} : { owner }) }, request.body)
  return answer(STATUS[how], how)
}

async function sha256(text: string) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).toHex()
}

/** An IPv4 address, or the first 64 bits of an IPv6 one, which is what one line has. */
export function networkOf(address: string) {
  if (!address.includes(':')) return address
  const [start, end] = address.toLowerCase().split('::')
  const groups = start.split(':').filter(Boolean)
  if (end !== undefined) {
    const last = end.split(':').filter(Boolean)
    while (groups.length + last.length < 8) groups.push('0')
    groups.push(...last)
  }
  return groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '')).join(':')
}
