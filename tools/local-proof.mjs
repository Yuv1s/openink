// Watches a built OpenInk while a document is opened, signed and finished, and reports everything it asks the network for (docs/local-proof.md).
//   pnpm build && node tools/local-proof.mjs <folder where rea-agents 7.2.0 is installed> <folder for the evidence>
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { extname, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { chromium } from '@playwright/test'

const [rea, out] = process.argv.slice(2).map((path) => resolve(path))
const BUILD = resolve('dist') + sep
const PORT = 5297
const DEBUG = 9337
const HOME = `http://localhost:${PORT}/`
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.webmanifest': 'application/manifest+json', '.wasm': 'application/wasm' }
const NAME = 'Zoe Localproof' // nothing that is typed may turn up in a request
const EMAIL = 'zoe.localproof@example.com'
mkdirSync(out, { recursive: true })

// The first witness: the server, which sees whatever reaches it, from the page, its workers and its service worker.
const asked = []
const server = createServer((request, response) => {
  let bytes = 0
  request.on('data', (part) => (bytes += part.length))
  request.on('end', () => asked.push({ method: request.method, url: request.url, bytes }))
  const path = join(BUILD, request.url === '/' ? 'index.html' : decodeURIComponent(request.url))
  const found = path.startsWith(BUILD) && existsSync(path)
  response.writeHead(found ? 200 : 404, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream' })
  response.end(found ? readFileSync(path) : undefined)
}).listen(PORT, 'localhost')

// The second: Chromium's own log of its network stack, which has every request, socket and name lookup, to anywhere.
const netLog = join(out, 'net-log.json')
const browser = await chromium.launch({ args: [`--remote-debugging-port=${DEBUG}`, `--log-net-log=${netLog}`, '--net-log-capture-mode=Everything'] })
const browserVersion = browser.version()
const page = await (await browser.newContext({ acceptDownloads: true })).newPage()
page.setDefaultTimeout(20_000)
await page.goto(HOME)
await page.getByRole('button', { name: 'Get started' }).click()
await page.getByRole('dialog').waitFor({ state: 'hidden' })

// The third: rea, attached to the page from outside, passively.
const run = async (...args) => {
  const { stdout } = await promisify(execFile)(process.execPath, [join(rea, 'node_modules/rea-agents/scripts/rea.mjs'), ...args, '--json', '--no-retain'], { cwd: rea, maxBuffer: 1 << 28 })
  return stdout
}
const endpoint = `http://127.0.0.1:${DEBUG}`
const session = await page.context().newCDPSession(page)
const { targetInfo } = await session.send('Target.getTargetInfo')
await session.detach()
// It leaves out what goes to another origin, and says how much: any reason to leave a request out but an address that isn't a web one fails below.
const observing = run('inspect-web-page', endpoint, targetInfo.targetId, '--observation-ms', '45000', '--include-storage-keys', '--include-websocket-shapes', '--detail', 'complete')
observing.catch(() => {}) // it is waited for below
await page.waitForTimeout(8_000) // until it is attached

const began = new Date().toISOString()
const contract = readFileSync('test/fixtures/contracts/04-offer-letter.pdf')
await page.locator('input[type=file]').setInputFiles({ name: 'Localproof contract.pdf', mimeType: 'application/pdf', buffer: contract })
await page.locator('canvas[data-page="1"][data-drawn="worker"]').waitFor()
await page.getByRole('button', { name: 'Signature', exact: true }).click()
await page.getByLabel('Full name').fill(NAME)
await page.getByRole('button', { name: 'Continue' }).click()
await page.getByRole('tab', { name: 'Type' }).click()
await page.getByRole('button', { name: 'Use signature' }).click()
await page.getByRole('dialog').waitFor({ state: 'hidden' })
const { x, y, width } = await page.locator('canvas[data-page="1"]').boundingBox()
await page.mouse.click(x + width / 2, y + 300)
await page.getByRole('button', { name: /^Signature, page 1/ }).waitFor()
await page.getByRole('button', { name: 'Finish', exact: true }).click()
await page.getByLabel('Email').fill(EMAIL)
const downloading = page.waitForEvent('download')
await page.locator('button[type=submit][aria-disabled=false]').click()
await (await downloading).saveAs(join(out, 'signed.pdf'))
await page.getByRole('button', { name: 'Done', exact: true }).click()

const ended = new Date().toISOString()

writeFileSync(join(out, 'rea.json'), await observing)
await browser.close()
server.close()
writeFileSync(join(out, 'server.json'), JSON.stringify(asked, null, 1))

// Every line below that finds something is a failure, and so is a witness that saw too little to say.
const wrong = []
const must = (is, what) => is || wrong.push(what)
const none = (found, what) => must(!found.length, `${what}: ${[...new Set(found)].join(', ')}`)

const text = readFileSync(netLog, 'utf8')
const { constants, events } = JSON.parse(text)
const of = (name) => {
  const type = constants.logEventTypes[name]
  must(type !== undefined, `this Chromium's log has no ${name}`)
  return events.filter((event) => event.type === type && event.params).map(({ params }) => params)
}
const requests = of('URL_REQUEST_START_JOB').filter(({ url }) => url)
const lookups = of('HOST_RESOLVER_MANAGER_REQUEST').flatMap(({ host }) => host ?? [])
const headers = of('HTTP_TRANSACTION_SEND_REQUEST_HEADERS').flatMap(({ headers }) => headers)
const sent = of('SOCKET_BYTES_SENT')
const connected = events.flatMap(({ type, params }) => [params?.address, ...(params?.address_list ?? [])].flatMap((address) => (address ? { address, type } : [])))
const datagrams = of('UDP_BYTES_SENT')
// Chromium points a UDP socket at this one to find out if there is IPv6. It would show below if anything was sent through it.
const PROBE = [constants.logEventTypes.UDP_CONNECT, constants.logEventTypes.SOCKET_CONNECT]
const isProbe = ({ address, type }) => address === '[2001:4860:4860::8888]:443' && PROBE.includes(type)
const isHere = ({ address }) => /^(\[::1\]|127\.0\.0\.1):/.test(address)
const isOurs = (url) => existsSync(join(BUILD, decodeURIComponent(url)))

must(asked.length && requests.length && sent.length && headers.length && lookups.length && connected.length, 'a record is empty')
none(asked.filter(({ url }) => !requests.some((one) => one.url === new URL(url, HOME).href)).map(({ url }) => url), 'served, but not in the log')
none(asked.filter(({ method, url, bytes }) => method !== 'GET' || bytes || url.includes('?') || !isOurs(url)).map(({ method, url, bytes }) => `${method} ${url} (${bytes})`), 'not a plain read of a file of the app')
none(requests.filter(({ url }) => !url.startsWith(HOME)).map(({ url }) => url), 'asked of another address')
none(lookups.filter((host) => new URL(host.includes('://') ? host : `http://${host}`).hostname !== 'localhost'), 'looked up')
none(connected.filter((one) => !isHere(one) && !isProbe(one)).map(({ address }) => address), 'connected to')
none(datagrams.map(({ address, byte_count: bytes }) => `${bytes} bytes to ${address}`), 'datagrams sent')
// What a browser says with every request. Anything else could be a way to carry something out.
const USUAL = /^(host|connection|user-agent|accept|accept-encoding|referer|origin|cache-control|upgrade-insecure-requests|service-worker|sec-[a-z-]+)$/i
none(headers.map((header) => header.split(':')[0]).filter((header) => !USUAL.test(header)), 'unusual headers')
// Of these a page can choose what they say, so only what a browser says by itself will do.
const PLAIN = {
  accept: (value) => ['*/*', 'text/css,*/*;q=0.1'].includes(value) || value === requestOf('accept'),
  'user-agent': (value) => value === requestOf('user-agent'),
  'cache-control': (value) => value === 'max-age=0',
  'upgrade-insecure-requests': (value) => value === '1',
  'service-worker': (value) => value === 'script',
  referer: (value) => value === HOME || (value.startsWith(HOME) && isOurs(value.slice(HOME.length))),
}
const parted = (header) => [header.slice(0, header.indexOf(':')).toLowerCase(), header.slice(header.indexOf(':') + 1).trim()]
/** What the browser said when it was sent to the page, before anything of the page ran. */
const requestOf = (name) => of('HTTP_TRANSACTION_SEND_REQUEST_HEADERS')[0].headers.map(parted).find(([one]) => one === name)?.[1]
none(headers.filter((header) => (([name, value]) => PLAIN[name] && !PLAIN[name](value))(parted(header))), 'a header that says something else')
const said = [text, JSON.stringify(asked), ...sent.map(({ bytes }) => Buffer.from(bytes ?? '', 'base64').toString('latin1'))]
must(sent.every(({ bytes }) => bytes), 'the log left out what was sent')
none(said.filter((one) => /localproof/i.test(one)).map((one) => one.slice(0, 80)), 'what was typed is in a request')

const { normalized_result: seen } = JSON.parse(readFileSync(join(out, 'rea.json'), 'utf8'))
const { capture_window: window, network, completeness } = seen
must(network.coverage_started_at < began && window.ended_at > ended, `rea watched from ${network.coverage_started_at} to ${window.ended_at}, and the signing took from ${began} to ${ended}`)
must(network.requests.length, 'rea saw nothing')
none(network.requests.filter(({ origin }) => origin !== new URL(HOME).origin).map(({ url }) => url), 'rea saw a request to')
none(network.websocket_connections.map(({ url }) => url), 'rea saw a WebSocket to')
const leftOut = completeness.excluded.filter(({ section }) => section === 'network_requests')
none(leftOut.filter(({ reason }) => reason !== 'unsupported_url').map(({ reason, count }) => `${count} (${reason})`), 'rea left out requests')
must(!completeness.dropped_events.total && !completeness.truncated_sections.length, 'rea left something out')

const summary = {
  browser: browserVersion,
  served: asked.length,
  logged: requests.length,
  lookups: [...new Set(lookups)],
  connected: [...new Set(connected.map(({ address }) => address))],
  headers: [...new Set(headers.map((header) => header.split(':')[0]))],
  rea: { requests: network.requests.length, leftOut, kept: seen.storage },
  wrong,
}
console.log(JSON.stringify(summary, null, 1))
process.exitCode = wrong.length ? 1 : 0
