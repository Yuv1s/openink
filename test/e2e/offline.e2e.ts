import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { extname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib'
import { expect, test, type BrowserContext, type Page } from '@playwright/test'

// The app with no network at all, and moving to a new version (D12, D30, D31, D48). These serve the build themselves:
// stopping the server is being offline, a second version can be put in its place, and it sees every request there is.

const BUILD = fileURLToPath(new URL('../out/app/', import.meta.url))
const HOME = 'http://localhost:5197/'
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
}
const built = readdirSync(BUILD, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => relative(BUILD, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
  .filter((path) => path !== '_headers' && path !== '_redirects') // Cloudflare reads them and serves neither
const kept = built.filter((path) => path !== 'sw.js')
const sha256 = (bytes: Buffer, as: 'base64' | 'hex') => createHash('sha256').update(bytes).digest(as)

let server: Server | undefined
let asked: string[]
let changed: Map<string, Buffer>
let caching: string
let onWorker: () => void // as the browser asks for sw.js
let headers: Record<string, string> // beyond the usual ones

const read = (path: string) => changed.get(path) ?? (built.includes(path) ? readFileSync(BUILD + path) : undefined)

const online = () =>
  new Promise<void>((resolve) => {
    server = createServer((request, response) => {
      asked.push(`${request.method} ${request.url}`)
      const path = request.url!.slice(1) || 'index.html'
      if (path === 'sw.js') onWorker()
      const body = read(path)
      response.writeHead(body ? 200 : 404, {
        'content-type': TYPES[extname(path)] ?? 'application/octet-stream',
        'cache-control': caching,
        ...headers,
      })
      response.end(body)
    }).listen(5197, resolve)
  })

const offline = () =>
  new Promise<void>((resolve) => {
    if (!server) return resolve()
    server.close(() => resolve())
    server.closeAllConnections()
    server = undefined
  })

test.use({ storageState: { cookies: [], origins: [{ origin: new URL(HOME).origin, localStorage: [{ name: 'openink-welcomed', value: 'yes' }] }] } })

test.beforeEach(async () => {
  asked = []
  changed = new Map()
  onWorker = () => {}
  headers = {}
  caching = 'no-store' // so only the service worker can have kept anything
  await online()
})
test.afterEach(async () => {
  await offline()
  // Nothing but GETs for files of the build, with nothing attached (D13).
  expect(asked.filter((line) => !['', ...built, ...changed.keys()].some((path) => line === `GET /${path}`))).toEqual([])
})

async function pdf(text: string) {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica) // not in the file, so pdf.js fetches its own
  doc.addPage([612, 792]).drawText(text, { x: 72, y: 700, size: 24, font })
  return { name: `${text}.pdf`, mimeType: 'application/pdf', buffer: Buffer.from(await doc.save()) }
}

/** Opens OpenInk and waits until this version is kept on the device. */
async function visit(page: Page, path = '') {
  await page.goto(HOME + path)
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
}
const pageOne = (page: Page) => page.locator('canvas[data-page="1"][data-drawn="worker"]')
const notice = (page: Page) => page.getByText('A new version of OpenInk is ready.')
const version = (page: Page) => page.locator('html').getAttribute('data-version')
const keys = (page: Page) =>
  page.evaluate(async () => (await (await caches.open('openink')).keys()).map(({ url }) => decodeURIComponent(url)))

const html = readFileSync(`${BUILD}index.html`, 'utf8')
const script = /assets\/index-[\w-]+\.js/.exec(html)![0]

/** The page of another version, whose script has another name, as in any real deploy. */
function another(name: string) {
  const renamed = script.replace('.js', `-${name}.js`)
  return { renamed, page: Buffer.from(html.replace('<html', `<html data-version="${name}"`).replace(script, renamed)) }
}

/** Puts version 2 in place. `halfway`: its worker is out, but its page still comes back as the old one. */
function deploy(halfway = false) {
  const { renamed, page } = another('2')
  const worker = readFileSync(`${BUILD}sw.js`, 'utf8')
  const swaps = [[sha256(Buffer.from(html), 'base64'), sha256(page, 'base64')], [script, renamed]]
  for (const [from] of swaps) expect(worker.split(from)).toHaveLength(2)
  changed.set('sw.js', Buffer.from(swaps.reduce((text, [from, to]) => text.replace(from, to), worker)))
  changed.set(renamed, readFileSync(BUILD + script))
  if (!halfway) changed.set('index.html', page)
}

/** Holds the tabs' lock from this page, as a tab that is still writing does, until `finish`. */
const hold = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((held) => {
        void navigator.locks.request('openink-tabs', { mode: 'shared' }, () => {
          held()
          return new Promise<void>((resolve) => Object.assign(window, { finish: resolve }))
        })
      }),
  )
const finish = (page: Page) => page.evaluate(() => (window as unknown as { finish: () => void }).finish())

/** Has the browser look for a new version now, and waits until it has downloaded, or failed to. */
const check = (page: Page) =>
  page.evaluate(async () => {
    const registration = (await navigator.serviceWorker.getRegistration())!
    await registration.update()
    const worker = registration.installing
    if (worker) {
      await new Promise<void>((resolve) => {
        worker.addEventListener('statechange', () => resolve())
        if (worker.state !== 'installing') resolve()
      })
    }
    return worker?.state
  })

test('a PDF is still there after closing the browser and going offline', async ({ playwright }, testInfo) => {
  const profile = testInfo.outputPath('profile')
  const problems: string[] = []
  const launch = async (): Promise<[BrowserContext, Page]> => {
    const context = await playwright.chromium.launchPersistentContext(profile)
    const page = context.pages()[0]
    page.on('pageerror', (error) => problems.push(error.message))
    page.on('console', (message) => {
      if (message.type() === 'error' || message.type() === 'warning') problems.push(message.text())
    })
    return [context, page]
  }

  let [context, page] = await launch()
  await visit(page)
  await page.locator('input[type=file]').setInputFiles(await pdf('Lease agreement'))
  await expect(pageOne(page)).toBeVisible()
  await context.close()
  await offline()

  ;[context, page] = await launch()
  await page.goto(HOME)
  await page.getByRole('link', { name: 'Lease agreement' }).click()
  await expect(pageOne(page)).toBeVisible()
  await expect
    .poll(() => page.evaluate(() => [...document.fonts].some(({ family, status }) => /Geist/.test(family) && status === 'loaded')))
    .toBe(true)
  // A new one opens too, and a link to the app that carries a query still finds it.
  await page.goto(`${HOME}?utm_source=somewhere`)
  await page.locator('input[type=file]').setInputFiles(await pdf('Opened offline'))
  await expect(pageOne(page)).toBeVisible()
  await page.goto(`${HOME}#/settings`)
  await page.getByRole('button', { name: 'Import a certificate' }).click()
  await page.getByLabel('Certificate file').setInputFiles(fileURLToPath(new URL('../fixtures/certificates/p256.p12', import.meta.url)))
  await page.getByLabel('File password').fill('påss word 1')
  await page.getByLabel('New passphrase').fill('correct horse')
  await page.getByRole('button', { name: 'Import', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Make a new one' })).toBeVisible()

  // Every file of the build is there, byte for byte: pdf.js's fonts, character maps and decoders among them.
  const hashes = await page.evaluate(
    (paths) =>
      Promise.all(
        paths.map(async (path) => {
          const digest = await crypto.subtle.digest('SHA-256', await (await fetch(path)).arrayBuffer())
          return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
        }),
      ),
    kept,
  )
  expect(hashes).toEqual(kept.map((path) => sha256(readFileSync(BUILD + path), 'hex')))
  expect(problems).toEqual([])
  await context.close()
})

test('the first visit works offline without a reload', async ({ page }) => {
  await visit(page)
  await offline()
  await page.locator('input[type=file]').setInputFiles(await pdf('First visit'))
  await expect(pageOne(page)).toBeVisible()
})

test('the icons are kept for when there is no network', async ({ page }) => {
  await visit(page)
  await offline()
  const answers = await page.evaluate(async () => {
    const { icons } = await (await fetch('manifest.webmanifest')).json()
    return Promise.all(['/apple-touch-icon.png', ...icons.map(({ src }: { src: string }) => src)].map(async (src) => (await fetch(src)).status))
  })
  expect(answers).toEqual([200, 200, 200, 200, 200])
})

test('the worker answers for its own files and nothing else', async ({ page }) => {
  await visit(page)
  asked = []
  const outcomes = await page.evaluate(() => {
    const attempt = (path: string, init?: RequestInit) => fetch(path, init).then((response) => response.status, () => 'refused')
    return Promise.all([
      attempt('index.html'),
      attempt('index.html', { method: 'POST', body: 'a document' }),
      attempt('index.html', { method: 'HEAD' }),
      attempt('index.html?name=a+document'),
      attempt('collect/a-document'),
      attempt('sw.js'),
    ])
  })
  expect(outcomes).toEqual([200, 'refused', 'refused', 'refused', 'refused', 'refused'])
  expect(asked).toEqual([]) // none of it reached the network
})

test('every tab moves to a new version together, once each has finished, even offline', async ({ page, context }) => {
  caching = 'max-age=600' // as GitHub Pages sends
  await visit(page)
  await page.locator('input[type=file]').setInputFiles(await pdf('Kept open'))
  await expect(pageOne(page)).toBeVisible()
  const other = await context.newPage()
  await visit(other)

  deploy()
  expect(await check(page)).toBe('installed')
  await expect(notice(page)).toBeVisible()
  await expect(notice(other)).toBeVisible()
  const waiting = await keys(page)
  expect(waiting).toHaveLength(kept.length + 2) // only the page and its script changed, so only they were downloaded
  await offline()

  // A third tab that is still writing holds them all back.
  const busy = await context.newPage()
  await busy.goto(HOME)
  await hold(busy)
  await page.getByRole('button', { name: 'Reload' }).click()
  for (const tab of [page, other, busy]) await expect(tab.getByText('Updating…')).toBeVisible()
  await page.waitForTimeout(500) // long enough for it to have switched, if nothing held it
  expect(await version(page)).toBeNull()
  expect(await keys(page)).toEqual(waiting)

  await finish(busy)
  for (const tab of [page, other, busy]) await expect(tab.locator('html')).toHaveAttribute('data-version', '2')
  await expect(page.getByRole('heading', { name: 'Kept open' })).toBeVisible()
  await expect(pageOne(page)).toBeVisible()
  await expect(other.getByRole('link', { name: 'Kept open' })).toBeVisible()
  await expect(notice(page)).toBeHidden()
  await expect.poll(async () => (await keys(page)).length).toBe(kept.length) // the old page is gone
})

test('a tab that asked and then closed does not leave the others waiting', async ({ page, context }) => {
  await visit(page)
  const other = await context.newPage()
  await visit(other)
  deploy()
  await check(page)
  await hold(other)
  await page.getByRole('button', { name: 'Reload' }).click()
  await expect(other.getByText('Updating…')).toBeVisible()
  await page.close()
  await finish(other)
  await expect(other.locator('html')).toHaveAttribute('data-version', '2')
})

test('a tab opened while the others are waited for finishes its writes before it switches', async ({ page, context }) => {
  await visit(page)
  deploy()
  await check(page)
  await hold(page)
  await page.getByRole('button', { name: 'Reload' }).click()
  await expect(page.getByText('Updating…')).toBeVisible()

  const late = await context.newPage()
  await visit(late)
  await late.locator('input[type=file]').setInputFiles(await pdf('Opened late')) // it works as usual meanwhile
  await expect(pageOne(late)).toBeVisible()
  expect(await version(late)).toBeNull()
  // A write that is still going on as the new version takes over.
  await late.evaluate(() => {
    const opening = indexedDB.open('openink')
    return new Promise<void>((ready) => {
      opening.onsuccess = () => {
        const tx = opening.result.transaction(['documents', 'sources'], 'readwrite')
        const store = tx.objectStore('documents')
        const until = performance.now() + 1500
        const again = () => {
          const request = store.getAll()
          request.onsuccess = () => {
            if (performance.now() < until) return again()
            const [document] = request.result
            store.put({ ...document, title: 'Written late' })
          }
        }
        again()
        ready()
      }
    })
  })
  await finish(page)
  for (const tab of [page, late]) await expect(tab.locator('html')).toHaveAttribute('data-version', '2')
  await expect(late.getByRole('heading', { name: 'Written late' })).toBeVisible()
})

test('an update waits for a change that could not be saved', async ({ page, context }) => {
  await page.addInitScript(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...record) {
      if ('full' in window) throw new DOMException('No room', 'QuotaExceededError')
      return put.apply(this, record)
    }
  })
  await visit(page)
  await page.locator('input[type=file]').setInputFiles(await pdf('Full'))
  await expect(pageOne(page)).toBeVisible()
  const other = await context.newPage()
  await visit(other)
  deploy()
  await check(page)

  await page.getByRole('button', { name: 'Signature', exact: true }).click()
  await page.getByRole('button', { name: 'Skip' }).click() // the question before the first signature
  const pad = page.getByRole('img', { name: 'Signature pad' })
  await pad.hover() // waits until the dialog has stopped moving
  await page.mouse.down()
  const { x, y } = (await pad.boundingBox())!
  await page.mouse.move(x + 60, y + 60, { steps: 8 })
  await page.mouse.up()
  await page.getByRole('button', { name: 'Use signature' }).click()
  await expect(page.getByRole('region', { name: 'Document' })).toBeFocused() // or Enter comes too soon
  await page.evaluate(() => Object.assign(window, { full: true }))
  await page.keyboard.press('Enter')
  await expect(page.getByText('Not saved')).toBeVisible()

  // Asked for in another tab: this one can't follow yet, says why, and nothing is lost.
  await other.getByRole('button', { name: 'Reload' }).click()
  await expect(page.getByText("OpenInk can't update yet")).toBeVisible()
  await page.waitForTimeout(500) // long enough for it to have switched, if nothing held it
  for (const tab of [page, other]) expect(await version(tab)).toBeNull()
  const signature = page.getByRole('button', { name: 'Signature, page 1' })
  await expect(signature).toBeVisible()

  await page.evaluate(() => Reflect.deleteProperty(window, 'full'))
  await page.getByRole('button', { name: 'Reload' }).click()
  for (const tab of [page, other]) await expect(tab.locator('html')).toHaveAttribute('data-version', '2')
  await expect(signature).toBeVisible()
})

test('a first visit caught by a deploy ends up whole, on the new version', async ({ page }) => {
  // The page is an older version's, with a PDF worker the new one doesn't have; by the time its service worker is
  // asked for, the new version is out.
  const { renamed, page: older } = another('older')
  const code = readFileSync(BUILD + script, 'utf8')
  const changedCode = code.replace(/pdf\.worker\.min-[\w-]+\.js/g, 'pdf.worker.min-older.js')
  expect(changedCode).not.toBe(code)
  changed.set('index.html', older)
  changed.set(renamed, Buffer.from(changedCode))
  onWorker = () => changed.delete('index.html')

  await page.goto(HOME)
  await expect(page.locator(`script[src$="${script}"]`)).toBeAttached()
  expect(await version(page)).toBeNull()
  await page.locator('input[type=file]').setInputFiles(await pdf('After the deploy'))
  await expect(pageOne(page)).toBeVisible()
})

test('a file lost from the copy is downloaded again and kept', async ({ page }) => {
  await visit(page)
  const lost = kept.find((path) => path.endsWith('.bcmap'))!
  await page.evaluate(async (lost) => {
    const cache = await caches.open('openink')
    for (const request of await cache.keys()) if (request.url.includes(lost)) await cache.delete(request)
  }, lost)
  expect(await keys(page)).toHaveLength(kept.length - 1)
  const get = () => page.evaluate((lost) => fetch(lost).then((response) => response.status, () => 'refused'), lost)
  headers = { vary: '*' } // the browser refuses to keep a response like this, as it does with no room left
  expect(await get()).toBe(200)
  expect(await keys(page)).toHaveLength(kept.length - 1)
  headers = {}
  expect(await get()).toBe(200)
  expect(await keys(page)).toHaveLength(kept.length)
  await offline()
  expect(await get()).toBe(200)
})

test('a deploy caught halfway is not kept, and the next check gets it whole', async ({ page }) => {
  await visit(page)
  deploy(true)
  expect(await check(page)).toBe('redundant')
  await expect(notice(page)).toBeHidden()
  await offline()
  await page.reload() // the version it has still opens
  await expect(page.getByText('Drop a PDF here')).toBeVisible()

  await online()
  deploy()
  expect(await check(page)).toBe('installed')
  await expect(notice(page)).toBeVisible()

  // Later means later: nothing changes, and it asks again the next time the page loads.
  await page.getByRole('button', { name: 'Later' }).click()
  await expect(notice(page)).toBeHidden()
  await page.reload()
  await expect(notice(page)).toBeVisible()
  expect(await version(page)).toBeNull()
})
