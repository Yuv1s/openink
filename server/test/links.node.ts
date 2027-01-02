// The server on Cloudflare's own runtime, on this machine and without an account. It is asked over HTTP, as the app will.
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, test } from 'node:test'

const PORT = 8797
const HOST = `http://127.0.0.1:${PORT}`
const ORIGIN = 'https://openinkapp.com'
const DAY = 24 * 60 * 60 * 1000
const MB = 1024 * 1024
const today = Math.floor(Date.now() / DAY)
const folder = mkdtempSync(join(tmpdir(), 'openink-links-'))

let server: ChildProcess
let limits: typeof import('../src/limits.ts').LIMITS

before(async () => {
  const wrangler = process.env.WRANGLER ?? join(import.meta.dirname, '../node_modules/wrangler/bin/wrangler.js')
  const config = join(import.meta.dirname, 'wrangler.jsonc')
  server = spawn(process.execPath, [wrangler, 'dev', '--local', '--config', config, '--port', String(PORT), '--inspector-port', '0', '--persist-to', folder], {
    env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let said = ''
  for (const stream of [server.stdout!, server.stderr!]) stream.on('data', (text) => (said += text))
  for (let tries = 0; ; tries++) {
    const ready = await fetch(`${HOST}/test/set`, { method: 'POST', body: '{}', signal: AbortSignal.timeout(2000) }).catch(() => undefined)
    if (ready?.ok) {
      limits = (await ready.json()) as typeof limits
      break
    }
    assert.ok(tries < 40 && server.exitCode === null, said)
    await sleep(500)
  }
})

async function stopServer() {
  if (server.exitCode !== null || server.signalCode !== null) return
  server.kill()
  await new Promise((done) => server.once('exit', done))
}

after(async () => {
  await stopServer()
  rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
})

beforeEach(() => set({}))

const sleep = (time: number) => new Promise((done) => setTimeout(done, time))
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const code = () => randomBytes(32).toString('base64url')
let networks = 0

/** What isn't named is as it is on the real server. */
const set = ({ limits: changed, ...rest }: { ahead?: number; failing?: string; blocked?: string; limits?: object }) =>
  fetch(`${HOST}/test/set`, { method: 'POST', body: JSON.stringify({ ...rest, limits: { ...limits, ...changed } }) }).then((answer) => answer.text())

class Link {
  endDay
  token = code()
  owner = code()
  network = `198.51.${Math.floor(++networks / 250)}.${networks % 250}`
  constructor(endDay = today + 30) {
    this.endDay = endDay
  }
  get address() {
    return sha256(`${this.endDay}.${this.token}`)
  }
  ask(method: string, path: string, { body, headers }: { body?: Uint8Array<ArrayBuffer>; headers?: Record<string, string> } = {}) {
    return fetch(`${HOST}/v1/${path}`, {
      method,
      body,
      headers: { Authorization: `Bearer ${this.endDay}.${this.token}`, Origin: ORIGIN, 'X-Test-Network': this.network, ...headers },
    })
  }
  make = (body: Uint8Array<ArrayBuffer>, owner = this.owner) => this.ask('POST', 'envelope', { body, headers: { 'X-Owner': sha256(owner) } })
  add = (part: number, body: Uint8Array<ArrayBuffer>) => this.ask('PUT', `parts/${part}`, { body })
  look = () => this.ask('GET', 'envelope')
  read = (part: number) => this.ask('GET', `parts/${part}`)
  stop = (owner = this.owner) => this.ask('DELETE', 'envelope', { headers: { 'X-Owner': owner } })
  inside = () => fetch(`${HOST}/test/inside?address=${this.address}`).then((answer) => answer.json() as Promise<{ size: number; alarm: number | null; keys: string[] }>)
  alarm = () => fetch(`${HOST}/test/alarm?address=${this.address}`).then(({ status }) => status)
}

const bytes = (size: number) => {
  const block = randomBytes(Math.min(size, MB))
  return Uint8Array.from({ length: size }, (_, at) => block[at % block.length])
}
const said = async (answer: Response) => [answer.status, ((await answer.json()) as { openink: string }).openink]
const gate = () => fetch(`${HOST}/test/gate`).then((answer) => answer.json() as Promise<{ sums: Record<string, number>; alarm: number; keys: string[] }>)
/** Whether it is set for a few minutes after the end of that day. */
const isAfter = (alarm: number | null, day: number) => assert.ok(alarm! >= (day + 1) * DAY + 5 * 60_000 && alarm! <= (day + 1) * DAY + 35 * 60_000, String(alarm))
const isGone = async (answer: Response) => assert.deepEqual(await said(answer), [404, 'gone'])

/** The files of every envelope there is. */
const stored = () => readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((name) => /-Envelope.[\da-f]+\.sqlite(-wal)?$/.test(name))

test('a file and its turns come back as they went up', async () => {
  const link = new Link()
  const parts = [bytes(2.5 * MB), bytes(MB), bytes(1)]
  assert.deepEqual(await said(await link.make(parts[0])), [201, 'added'])
  assert.deepEqual(await said(await link.add(1, parts[1])), [201, 'added'])
  assert.deepEqual(await said(await link.add(2, parts[2])), [201, 'added'])
  assert.deepEqual(await (await link.look()).json(), { openink: 'here', sizes: parts.map((part) => part.length), endDay: link.endDay })
  for (const [part, expected] of parts.entries()) {
    const answer = await link.read(part)
    assert.equal(answer.headers.get('Content-Type'), 'application/octet-stream')
    assert.deepEqual(new Uint8Array(await answer.arrayBuffer()), expected)
  }
})

test('unknown, ended, stopped, blocked and a wrong token are the same answer', async () => {
  const [stopped, ended, live, blocked] = [new Link(), new Link(today), new Link(), new Link()]
  for (const link of [stopped, ended, live, blocked]) assert.equal((await link.make(bytes(10))).status, 201)
  assert.deepEqual(await said(await stopped.stop()), [200, 'stopped'])
  await set({ ahead: DAY, blocked: `${'0'.repeat(64)} ${blocked.address}` })
  const wrong = Object.assign(new Link(), { endDay: live.endDay })
  const answers = await Promise.all([
    new Link().look(),
    ended.look(),
    stopped.look(),
    wrong.look(),
    blocked.look(),
    blocked.add(1, bytes(5)),
    live.read(1),
    live.read(99),
    new Link().add(1, bytes(5)),
    ended.add(1, bytes(5)),
    stopped.add(1, bytes(5)),
    live.ask('GET', 'envelope', { headers: { Authorization: '' } }),
    live.stop(code()),
  ])
  const seen = await Promise.all(answers.map(async (answer) => JSON.stringify([answer.status, [...answer.headers].filter(([name]) => name !== 'date'), await answer.text()])))
  assert.equal(new Set(seen).size, 1, [...new Set(seen)].join('\n'))
  assert.match(seen[0], /"openink\\":\\"gone/)
  assert.equal((await live.look()).status, 200)
})

test('making it again changes nothing, and nobody else can', async () => {
  const link = new Link()
  const file = bytes(100)
  await link.make(file)
  assert.deepEqual(await said(await link.make(bytes(50))), [200, 'same'])
  assert.deepEqual(await said(await link.make(bytes(50), code())), [409, 'conflict'])
  assert.deepEqual(new Uint8Array(await (await link.read(0)).arrayBuffer()), file)
})

test('two at once: one gets in, the other hears so', async () => {
  const link = new Link()
  await link.make(bytes(10))
  const answers = await Promise.all([link.add(1, bytes(4 * MB)), link.add(1, bytes(4 * MB))])
  assert.deepEqual(answers.map(({ status }) => status).sort(), [201, 503])
  assert.deepEqual(await said(await link.add(1, bytes(10))), [409, 'conflict'])
  assert.deepEqual(await said(await link.add(3, bytes(10))), [409, 'conflict'])
  assert.deepEqual(((await (await link.look()).json()) as { sizes: number[] }).sizes, [10, 4 * MB])
})

test('uploads share a budget of memory, and what is refused gets in later', async () => {
  const [first, second] = [slowly(new Link(), 25 * MB), slowly(new Link(), 25 * MB)]
  await Promise.all([first.started, second.started])
  const third = new Link()
  assert.deepEqual(await said(await third.make(bytes(25 * MB))), [503, 'busy'])
  assert.equal((await new Link().make(bytes(10 * MB))).status, 201)
  first.rest()
  assert.match(await first.answer, /^HTTP\/1\.1 201/)
  assert.equal((await third.make(bytes(25 * MB))).status, 201)
  second.rest()
  assert.match(await second.answer, /^HTTP\/1\.1 201/)
})

test('one block of networks never holds more than half of that memory', async () => {
  const from = (network: string) => Object.assign(new Link(), { network })
  const held = slowly(from('2001:db8:5:1::1'), 20 * MB)
  await held.started
  const other = from('2001:db8:5:2::1')
  assert.deepEqual(await said(await other.make(bytes(11 * MB))), [503, 'busy'])
  assert.equal((await from('2001:db8:6:1::1').make(bytes(11 * MB))).status, 201)
  held.rest()
  assert.match(await held.answer, /^HTTP\/1\.1 201/)
  assert.equal((await other.make(bytes(11 * MB))).status, 201)
})

test('stopping before, during and after making leaves nothing', async () => {
  const before = new Link()
  assert.deepEqual(await said(await before.stop()), [200, 'stopped'])
  assert.deepEqual(await said(await before.make(bytes(10))), [409, 'conflict'])

  const during = new Link()
  const upload = slowly(during, MB)
  await upload.started
  assert.deepEqual(await said(await during.stop()), [200, 'stopped'])
  upload.rest()
  assert.match(await upload.answer, /^HTTP\/1\.1 409/)

  const later = new Link()
  await later.make(bytes(10))
  await isGone(await later.stop(code()))
  assert.equal((await later.look()).status, 200)
  assert.deepEqual(await said(await later.stop()), [200, 'stopped'])
  assert.deepEqual(await said(await later.stop()), [200, 'stopped'])
  assert.deepEqual(await said(await later.make(bytes(10))), [409, 'conflict'])
  for (const link of [before, during, later]) {
    await isGone(await link.look())
    await isGone(await link.read(0))
  }
})

test('an ended link is deleted, and can never be made again', async () => {
  const link = new Link(today + 2)
  await link.make(bytes(3 * MB))
  const first = (await link.inside()).alarm
  isAfter(first, link.endDay)
  await set({ ahead: 2 * DAY })
  await link.alarm() // too early
  assert.equal((await link.look()).status, 200)
  const next = (await link.inside()).alarm
  isAfter(next, link.endDay)
  assert.notEqual(next, first) // set again, at a minute of its own
  await set({ ahead: 3 * DAY, failing: 'delete' })
  await isGone(await link.look())
  assert.equal(await link.alarm(), 200)
  const kept = await link.inside()
  assert.equal(kept.keys.length, 4)
  assert.ok(Math.abs(kept.alarm! - (Date.now() + 3 * DAY + DAY / 24)) < 60_000)
  await isGone(await link.make(bytes(10)))
  await set({ ahead: 3 * DAY, failing: 'delete alarm' })
  assert.equal(await link.alarm(), 500) // so that Cloudflare tries again
  await set({ ahead: 3 * DAY, failing: 'alarm' })
  assert.equal(await link.alarm(), 200) // a full server can still delete
  const { keys, alarm } = await link.inside()
  assert.deepEqual({ keys, alarm }, { keys: [], alarm: null })
  await isGone(await link.look())
  await isGone(await link.make(bytes(10)))
  await isGone(await link.add(1, bytes(10)))
  await set({}) // even with the clock put back, there is nothing left
  await isGone(await link.look())
})

test('Cloudflare itself wakes an ended link, and it goes', async () => {
  await set({ ahead: -2 * DAY })
  const [link, stopped] = [new Link(today - 2), new Link(today - 2)]
  await link.make(bytes(10))
  await stopped.stop()
  await set({})
  for (const { inside } of [link, stopped]) {
    for (let tries = 0; (await inside()).keys.length; tries++) {
      assert.ok(tries < 50)
      await sleep(100)
    }
    assert.equal((await inside()).alarm, null)
  }
})

test('a stopped link has its alarm too, and a file being read ends with its link', async () => {
  const stopped = new Link()
  await stopped.stop()
  isAfter((await stopped.inside()).alarm, stopped.endDay)

  const link = new Link(today)
  await link.make(bytes(3 * MB))
  assert.equal(await (await fetch(`${HOST}/test/past?address=${link.address}`)).text(), 'cut')
})

test('the limits are the ones of the design', () => {
  const { file, turn, envelope, parts, days, uploads, start, pace, perNetwork, perBlock, networks: most, total, grace } = limits
  assert.deepEqual([file, turn, envelope, uploads, perNetwork.bytes, perBlock.bytes].map((size) => size / MB), [25, 16, 40, 60, 100, 500])
  assert.deepEqual([total.link, total.turn].map((size) => size / MB / 1024), [4, 4.5])
  assert.deepEqual({ parts, days, links: perNetwork.links, inBlock: perBlock.links, most, grace }, { parts: 11, days: 30, links: 20, inBlock: 100, most: 20_000, grace: 3 })
  assert.ok(start + (file / pace) * 1000 < 10 * 60_000) // OpenInk waits that long for an answer
})

test('a link can last 30 days, and one more for a clock that is ahead', async () => {
  assert.equal((await new Link(today + 31).make(bytes(1))).status, 201)
  await isGone(await new Link(today + 32).make(bytes(1)))
  await isGone(await new Link(today - 1).make(bytes(1)))
})

test('each limit, just under and just over', async () => {
  await set({ limits: { file: 1000, turn: 500, envelope: 1600, parts: 4 } })
  const link = new Link()
  assert.deepEqual(await said(await link.make(bytes(1001))), [413, 'large'])
  assert.equal((await link.make(bytes(1000))).status, 201)
  assert.deepEqual(await said(await link.add(1, bytes(501))), [413, 'large'])
  assert.equal((await link.add(1, bytes(500))).status, 201)
  assert.deepEqual(await said(await link.add(2, bytes(101))), [413, 'large'])
  assert.equal((await link.add(2, bytes(99))).status, 201)
  assert.equal((await link.add(3, bytes(1))).status, 201)
  await set({ limits: { envelope: 9999, parts: 4 } })
  assert.deepEqual(await said(await link.add(4, bytes(1))), [413, 'large'])
})

test('the largest file and turn there can be', async () => {
  const link = new Link()
  assert.equal((await link.make(bytes(25 * MB))).status, 201)
  assert.equal((await link.add(1, bytes(15 * MB))).status, 201)
  assert.deepEqual(await said(await link.add(2, bytes(1))), [413, 'large'])
  assert.equal((await (await link.read(0)).arrayBuffer()).byteLength, 25 * MB)
})

test('each network has a share for a day', async () => {
  await set({ limits: { overhead: 0, perNetwork: { links: 2, bytes: 1000 } } })
  const from = (network: string) => Object.assign(new Link(), { network })
  const first = from('2001:db8:1:2::1')
  assert.equal((await first.make(bytes(500))).status, 201)
  assert.equal((await first.add(1, bytes(500))).status, 201)
  assert.deepEqual(await said(await first.add(2, bytes(1))), [429, 'limit'])
  assert.deepEqual(await said(await from('2001:0db8:0001:0002:ffff::9').make(bytes(1))), [429, 'limit'])
  assert.equal((await from('2001:db8:1:3::1').make(bytes(1))).status, 201)
  assert.equal((await from('203.0.113.7').make(bytes(1))).status, 201)
  assert.equal((await from('203.0.113.7').stop()).status, 200) // a mark counts as a link
  assert.deepEqual(await said(await from('203.0.113.7').make(bytes(1))), [429, 'limit'])
  await set({ ahead: DAY, limits: { overhead: 0, perNetwork: { links: 2, bytes: 1000 } } })
  assert.equal((await from('203.0.113.7').make(bytes(1))).status, 201)
})

test('the networks of one block have a share together, and nothing small is free', async () => {
  const from = (at: number) => Object.assign(new Link(), { network: `2001:db8:7:${at}::1` })
  await set({ limits: { perBlock: { links: 2, bytes: 1e9 } } })
  assert.equal((await from(1).make(bytes(1))).status, 201)
  assert.equal((await from(2).stop()).status, 200)
  assert.deepEqual(await said(await from(3).make(bytes(1))), [429, 'limit'])
  assert.deepEqual(await said(await from(3).stop()), [429, 'limit'])
  await set({ limits: { overhead: 1000, perBlock: { links: 100, bytes: 5000 } } })
  const link = Object.assign(new Link(), { network: '2001:db8:8:1::1' })
  assert.equal((await link.make(bytes(1))).status, 201)
  for (const part of [1, 2, 3]) assert.equal((await Object.assign(link, { network: `2001:db8:8:${part}::1` }).add(part, bytes(1))).status, 201)
  assert.deepEqual(await said(await link.add(4, bytes(1000))), [429, 'limit'])
})

test('networks are counted up to a number, and forgotten at midnight', async () => {
  const start = 10 * DAY // a day of its own
  await set({ ahead: start, limits: { networks: 1 } })
  const link = new Link()
  assert.equal((await link.make(bytes(1))).status, 201)
  assert.deepEqual(await said(await new Link().make(bytes(1))), [507, 'full'])
  assert.equal((await link.add(1, bytes(1))).status, 201)
  const counted = await gate()
  assert.equal(counted.keys.filter((key) => key.startsWith('network/')).length, 1)
  assert.equal(counted.alarm, (Math.floor((Date.now() + start) / DAY) + 1) * DAY)
  const ring = () => fetch(`${HOST}/test/gate/alarm`)
  await ring() // too early
  assert.deepEqual((await gate()).keys, counted.keys)
  await set({ ahead: start + DAY })
  await ring()
  assert.deepEqual((await gate()).keys, ['sums'])
})

test('midnight while it counts gives a network no second share', async () => {
  const start = 12 * DAY
  await set({ ahead: start, limits: { overhead: 0, perNetwork: { links: 2, bytes: 1000 } } })
  const link = new Link()
  const both = await fetch(`${HOST}/test/gate/midnight?day=${link.endDay}&network=${link.network}`)
  assert.deepEqual(await both.json(), ['ok', 'ok'])
  assert.deepEqual(await said(await link.make(bytes(1))), [429, 'limit'])
})

test('a full server takes turns for longer than links, and frees a day when it is well over', async () => {
  const start = 20 * DAY
  const link = new Link(today + 21)
  const with_ = (link: number, turn: number, ahead = start) => set({ ahead, limits: { overhead: 1000, total: { link, turn } } })
  await set({ ahead: start })
  assert.equal((await link.make(bytes(1000))).status, 201)
  await with_(1, 1)
  assert.deepEqual(await said(await new Link(today + 21).make(bytes(1))), [507, 'full'])
  assert.deepEqual(await said(await link.add(1, bytes(1))), [507, 'full'])
  await with_(1, 1e12)
  assert.deepEqual(await said(await new Link(today + 21).make(bytes(1))), [507, 'full'])
  assert.equal((await link.add(1, bytes(1))).status, 201)
  // Every link here ends within 31 days of today, and counts for three more.
  await with_(1001, 1e12, 34 * DAY)
  assert.deepEqual(await said(await new Link(today + 34).make(bytes(1))), [507, 'full'])
  await with_(1001, 1e12, 35 * DAY)
  assert.equal((await new Link(today + 35).make(bytes(1))).status, 201)
  assert.deepEqual(await said(await new Link(today + 35).make(bytes(1))), [507, 'full'])
})

test('a write that fails leaves nothing, and still counts', async () => {
  const link = new Link()
  await set({ failing: 'write', limits: { perNetwork: { links: 1, bytes: 1e9 } } })
  const answer = await link.make(bytes(2 * MB))
  assert.equal(answer.status, 500)
  assert.equal(await answer.text(), '')
  await set({ limits: { perNetwork: { links: 1, bytes: 1e9 } } })
  await isGone(await link.look())
  assert.deepEqual(await said(await link.make(bytes(10))), [429, 'limit'])
  await set({})
  assert.equal((await link.make(bytes(10))).status, 201)
})

test('whatever fails between counting and writing, the count is never below what is stored', async () => {
  const counted = async () => (await gate()).sums[today + 30] ?? 0
  for (const [failing, isCounted] of [['count', false], ['reply', true], ['write', true]] as const) {
    const link = new Link()
    const before = await counted()
    await set({ failing })
    assert.equal((await link.make(bytes(MB))).status, 500, failing)
    assert.equal((await counted()) - before, isCounted ? MB + limits.overhead : 0, failing)
    assert.deepEqual((await link.inside()).keys, [], failing)
    await set({})
    assert.equal((await link.make(bytes(MB))).status, 201)
    await set({ failing })
    assert.equal((await link.add(1, bytes(MB))).status, 500, failing)
    await set({})
    assert.equal((await counted()) - before, (isCounted ? 3 : 1) * (MB + limits.overhead), failing)
    assert.deepEqual(((await (await link.look()).json()) as { sizes: number[] }).sizes, [MB], failing)
  }
})

test('a database with no room left is told as full', async () => {
  const link = new Link()
  await link.make(bytes(10))
  await set({ failing: 'full' })
  assert.deepEqual(await said(await link.add(1, bytes(10))), [507, 'full'])
  assert.deepEqual(await said(await new Link().make(bytes(10))), [507, 'full'])
  await set({})
  assert.equal((await link.add(1, bytes(10))).status, 201)
})

test('a body that is short, long, stalled or of no known length leaves nothing', async () => {
  await set({ limits: { idle: 400 } })
  const link = new Link()
  const cut = slowly(link, 1000)
  await cut.started
  cut.socket.destroy()
  await sleep(200)
  await isGone(await link.look())

  const stalled = slowly(link, 1000)
  await stalled.started
  assert.deepEqual(await said(await link.make(bytes(10))), [503, 'busy'])
  await sleep(400)
  assert.deepEqual(await said(await link.make(bytes(10))), [201, 'added'])
  stalled.socket.destroy()
  await link.stop()
  link.token = code()

  // One that keeps sending, but too slowly, is ended too.
  await set({ limits: { start: 400 } })
  const slow = slowly(link, MB, 10) // announcing a lot buys no time
  const drip = setInterval(() => slow.socket.write('x'), 100)
  await sleep(700)
  assert.deepEqual(await said(await link.make(bytes(10))), [201, 'added'])
  clearInterval(drip)
  slow.socket.destroy()
  await link.stop()
  link.token = code()

  const open = await fetch(`${HOST}/v1/envelope`, {
    method: 'POST',
    body: new Blob([bytes(10)]).stream(),
    duplex: 'half',
    headers: { Authorization: `Bearer ${link.endDay}.${link.token}`, 'X-Owner': sha256(link.owner) },
  } as RequestInit)
  assert.deepEqual(await said(open), [411, 'broken'])
  assert.deepEqual(await said(await link.make(bytes(0))), [411, 'broken'])
  assert.equal((await link.make(bytes(10))).status, 201)
})

test('other sites are refused, and every answer has its headers', async () => {
  const link = new Link()
  await link.make(bytes(10))
  for (const origin of ['https://evil.example', 'null', 'https://openinkapp.com.evil.example', 'http://openinkapp.com', 'https://openinkapp.com https://yuv1s.github.io']) {
    const answer = await link.ask('GET', 'envelope', { headers: { Origin: origin } })
    assert.equal(answer.status, 403)
    assert.equal(answer.headers.get('Access-Control-Allow-Origin'), null)
    assert.equal(await answer.text(), '')
  }
  const answers = [await link.look(), await link.read(0), await new Link().look(), await link.ask('GET', '../'), await link.ask('PUT', 'parts/0', { body: bytes(1) }), await link.ask('OPTIONS', 'envelope')]
  assert.deepEqual(answers.map(({ status }) => status), [200, 200, 404, 404, 404, 204])
  for (const { headers } of answers) {
    assert.equal(headers.get('Access-Control-Allow-Origin'), ORIGIN)
    assert.equal(headers.get('Cache-Control'), 'no-store')
    assert.equal(headers.get('X-Content-Type-Options'), 'nosniff')
    assert.match(headers.get('Content-Security-Policy')!, /^default-src 'none'.*sandbox$/)
  }
  const old = 'https://yuv1s.github.io' // where OpenInk was before (D104)
  assert.equal((await link.ask('GET', 'envelope', { headers: { Origin: old } })).headers.get('Access-Control-Allow-Origin'), old)
  assert.equal(await answers[3].text(), '') // an address that isn't ours says nothing about a link
})

test('an envelope takes no more room than it is counted for', async () => {
  const [small, large, mark] = [new Link(), new Link(), new Link()]
  await small.make(bytes(1))
  await mark.stop()
  await large.make(bytes(25 * MB - 1))
  for (let part = 1; part <= 10; part++) assert.equal((await large.add(part, bytes(1.5 * MB - 1))).status, 201)
  const size = async (link: Link) => (await link.inside()).size
  const over = [await size(small), await size(mark), ((await size(large)) - 40 * MB) / 11]
  for (const room of over) assert.ok(room <= limits.overhead, String(over))
})

test('nothing stored shows a token, an owner or a network, and asking stores nothing', async () => {
  const link = Object.assign(new Link(), { network: '203.0.113.99' })
  await link.make(bytes(100))
  await link.stop(code())
  const before = new Set(stored())
  for (let i = 0; i < 20; i++) await isGone(await new Link().look())
  await stopServer() // or files change while they are read
  // Files appear here for objects that were only asked, but nothing is ever put in one.
  const made = stored().filter((name) => !before.has(name)).map((name) => statSync(join(folder, name)).size)
  assert.ok(made.every((size) => size <= 32 * 1024), String(made))
  const all = Buffer.concat(readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((name) => /\.sqlite(-wal)?$/.test(name)).map((name) => readFileSync(join(folder, name))))
  assert.ok(all.includes(sha256(link.owner))) // so the search below finds what is there
  for (const secret of [link.token, link.owner, link.network]) assert.ok(!all.includes(secret))
})

/** An upload that stops half way, until it is told to go on. */
function slowly(link: Link, size: number, first = size / 2) {
  const body = bytes(size)
  const socket = connect(PORT, '127.0.0.1')
  let text = ''
  const answer = new Promise<string>((done) => {
    socket.on('data', (data) => {
      text += data
      done(text)
    })
    socket.on('error', () => done(text))
    socket.on('close', () => done(text))
  })
  const head = ['POST /v1/envelope HTTP/1.1', `Host: 127.0.0.1:${PORT}`, `Authorization: Bearer ${link.endDay}.${link.token}`, `X-Owner: ${sha256(link.owner)}`, `X-Test-Network: ${link.network}`, `Content-Length: ${size}`, '', '']
  socket.write(head.join('\r\n'))
  socket.write(body.subarray(0, first))
  return { socket, answer, started: sleep(300), rest: () => void socket.end(body.subarray(first)) }
}
