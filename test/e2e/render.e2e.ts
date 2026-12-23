import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { PDFDocument, PDFName } from '@cantoo/pdf-lib'
import { outDir } from '../helpers/pdftools'

// Spike 2: a 300-page PDF on a mid-range phone, played as a Pixel 7 with its CPU slowed fourfold.
const PAGES = 300
const CPU_SLOWDOWN = 4
const SCROLL = { pixels: 30_000, pixelsPerSecond: 2_500 } // about 58 pages, three screens a second

const percentile = (sorted: number[], share: number) => sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)]

async function openHarness(page: Page) {
  await page.goto('/render.html')
  await page.waitForFunction(() => 'harness' in window)
}

test('scrolls a 300-page PDF smoothly', async ({ page }) => {
  const requests: string[] = []
  page.on('request', (request) => requests.push(request.url()))
  const problems: string[] = []
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning') problems.push(message.text())
  })
  page.on('pageerror', (error) => problems.push(error.message))

  await openHarness(page)
  // The production build put the app's policy in, and it is in force (no violation is reported below).
  const policy = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content')
  expect(policy).toContain("script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src 'self'")

  const pdfBytes = await page.evaluate((pages) => window.harness.generate(pages), PAGES)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_SLOWDOWN })

  const firstPaintMs = await page.evaluate(() => window.harness.show())
  await page.evaluate(() => window.harness.settle())
  // The parser, the renderer and the presenter all run under the page's CSP: each started from a blob: URL (D30).
  const workerUrls = page.workers().map((worker) => worker.url())
  expect(workerUrls.length).toBeGreaterThanOrEqual(3)
  expect(workerUrls.filter((url) => !url.startsWith('blob:'))).toEqual([])

  const scrollTop = () => page.evaluate(() => document.getElementById('viewer')!.scrollTop)
  const startTop = await scrollTop()
  await page.evaluate(() => window.harness.record())
  const viewport = page.viewportSize()!
  const scrollStarted = Date.now()
  // A touch gesture doesn't scroll in headless Chromium on a desktop; a wheel gesture scrolls the same way, steadily
  // and off the main thread.
  await cdp.send('Input.synthesizeScrollGesture', {
    x: viewport.width / 2,
    y: viewport.height / 2,
    yDistance: -SCROLL.pixels,
    speed: SCROLL.pixelsPerSecond,
    gestureSourceType: 'mouse',
  })
  const scrollSeconds = (Date.now() - scrollStarted) / 1000
  const recording = await page.evaluate(() => window.harness.stop())
  const settleMs = await page.evaluate(() => window.harness.settle())
  const scrolledPixels = (await scrollTop()) - startTop

  await page.evaluate((last) => window.harness.jump(last), PAGES)
  const jumpMs = await page.evaluate(() => window.harness.settle())
  const lastPageDrawnBy = await page.locator(`canvas[data-page="${PAGES}"]`).getAttribute('data-drawn')
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })

  const frames = recording.frames.toSorted((a, b) => a - b)
  const metrics = {
    platform: `${process.platform} ${process.arch}`,
    device: 'Pixel 7',
    cpuSlowdown: CPU_SLOWDOWN,
    pages: PAGES,
    pdfBytes,
    firstPaintMs: Math.round(firstPaintMs),
    scroll: { pixels: scrolledPixels, seconds: scrollSeconds },
    frameIntervalMs: {
      frames: frames.length,
      median: percentile(frames, 0.5),
      p95: percentile(frames, 0.95),
      max: frames.at(-1),
    },
    longTasksMs: { count: recording.longTasks.length, max: Math.max(0, ...recording.longTasks) },
    mostCanvases: recording.mostCanvases,
    settleAfterScrollMs: Math.round(settleMs),
    jumpToLastPageMs: Math.round(jumpMs),
    drawnBy: recording.drawnBy,
  }
  mkdirSync(outDir, { recursive: true })
  writeFileSync(path.join(outDir, 'render-metrics.json'), `${JSON.stringify(metrics, null, 2)}\n`)
  console.log(JSON.stringify(metrics, null, 2))

  expect(scrolledPixels).toBeGreaterThan(SCROLL.pixels * 0.9)
  expect(metrics.frameIntervalMs.median).toBeLessThanOrEqual(20)
  expect(metrics.frameIntervalMs.p95).toBeLessThanOrEqual(50)
  expect(metrics.longTasksMs.max).toBeLessThanOrEqual(200)
  expect(settleMs).toBeLessThanOrEqual(1500)
  expect(jumpMs).toBeLessThanOrEqual(1500)
  expect(lastPageDrawnBy).toBe('worker')
  // The bitmap the worker drew is what the page shows, once the presenter has put it on screen.
  await expect.poll(() => page.evaluate((last) => window.harness.inked(last), PAGES)).toBeGreaterThan(0.01)
  expect(recording.breaches).toEqual([])
  expect(recording.drawnBy).toEqual(['worker'])
  expect(problems).toEqual([])

  // Nothing left the origin, and everything fetched is in the service worker's precache, so it works offline.
  const origin = new URL(page.url()).origin
  expect(requests.filter((url) => new URL(url).origin !== origin)).toEqual([])
  const precache = await (await page.request.get('/sw.js')).text()
  const fetched = requests.filter((url) => url.startsWith(`${origin}/`)).map((url) => new URL(url).pathname.slice(1))
  expect(fetched.filter((file) => !precache.includes(`"url":"${file}"`))).toEqual([])
  expect(fetched.some((file) => file.startsWith('pdfjs/standard_fonts/'))).toBe(true)
})

test('pages scrolled away give their pixels back', async ({ browser, page }) => {
  test.skip(process.platform !== 'linux', 'reads the GPU process memory from /proc')
  await openHarness(page)
  await page.evaluate((pages) => window.harness.generate(pages), PAGES)
  await page.evaluate(() => window.harness.show())
  await page.evaluate(() => window.harness.settle())
  const { processInfo } = await (await browser.newBrowserCDPSession()).send('SystemInfo.getProcessInfo')
  const gpu = processInfo.find(({ type }) => type === 'GPU')!
  const megabytes = () => Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${gpu.id}/status`, 'utf8'))![1]) / 1024
  const before = megabytes()
  let most = before

  // About 100 pages, each drawn as it goes by (the CPU isn't slowed here). Their frames, kept until the next garbage
  // collection, which a long scroll puts off, would take over 500 MB at the peak.
  const viewport = page.viewportSize()!
  const sampler = setInterval(() => (most = Math.max(most, megabytes())), 100)
  try {
    await (await page.context().newCDPSession(page)).send('Input.synthesizeScrollGesture', {
      x: viewport.width / 2,
      y: viewport.height / 2,
      yDistance: -52_000,
      speed: 5_000,
      gestureSourceType: 'mouse',
    })
    await page.evaluate(() => window.harness.settle())
  } finally {
    clearInterval(sampler)
  }
  expect(Math.max(most, megabytes()) - before).toBeLessThan(150)
  await page.evaluate(() => window.harness.close())
})

test('the open watchdog ends stuck workers, and the next PDF opens on fresh ones', async ({ page }) => {
  await openHarness(page)
  await page.evaluate(() => window.harness.generate(3))
  const workersBefore = page.workers().length

  for (const [how, ended] of [['stall', 1], ['stall-parser', 3]] as const) { // the writer alone, then all three
    await page.evaluate((how) => window.harness.breakWorkers(how), how)
    const started = Date.now()
    expect(await page.evaluate(() => window.harness.open(1000))).toBe('PdfError: timeout')
    expect(Date.now() - started).toBeLessThan(5000)
    expect(await page.evaluate(() => window.harness.restoreWorkers())).toBe(ended)
    await expect.poll(() => page.workers().length).toBe(workersBefore)
  }

  await page.evaluate(() => window.harness.show())
  expect(await page.locator('canvas[data-page="1"]').getAttribute('data-drawn')).toBe('worker')
  await page.evaluate(() => window.harness.close())
  await expect.poll(() => page.workers().length).toBe(workersBefore)
})

test('a worker that fails to start leaves no other worker running', async ({ page }) => {
  await openHarness(page)
  await page.evaluate(() => window.harness.generate(3))
  const workersBefore = page.workers().length
  await page.evaluate(() => window.harness.breakWorkers('refuse-renderer'))
  expect(await page.evaluate(() => window.harness.open(20_000))).toBe('SecurityError: Refused')
  expect(await page.evaluate(() => window.harness.restoreWorkers())).toBe(2) // the writer and the parser, started first
  await expect.poll(() => page.workers().length).toBe(workersBefore)
})

test('a renderer worker that fails ends the document: no page is drawn on the main thread', async ({ page }) => {
  await openHarness(page)
  await page.evaluate(() => window.harness.generate(3))
  const workersBefore = page.workers().length
  await page.evaluate(() => window.harness.breakWorkers('stall-renderer'))
  // pdf.js gives up on a renderer that hasn't answered in 5 s, and would then draw the pages on the main thread.
  await page.evaluate(() => window.harness.show())
  expect(await page.evaluate(() => window.harness.failure())).toBe('renderer-failed')
  await expect(page.locator('canvas')).toHaveCount(0)
  await expect.poll(() => page.workers().length).toBe(workersBefore)
  await page.evaluate(() => window.harness.restoreWorkers())
})

test('workers that stop answering after the PDF opened end the document', async ({ page }) => {
  await openHarness(page)
  await page.evaluate(() => window.harness.generate(20))
  const workersBefore = page.workers().length
  await page.evaluate(() => window.harness.show(1000))
  await page.evaluate(() => window.harness.settle())
  expect(await page.evaluate(() => window.harness.failure())).toBeUndefined()
  await page.evaluate(() => window.harness.muteWorkers())
  await page.evaluate(() => window.harness.jump(20)) // pages not drawn yet, so the view asks the workers for them
  await expect.poll(() => page.evaluate(() => window.harness.failure())).toBe('timeout')
  await expect(page.locator('canvas')).toHaveCount(0)
  await expect.poll(() => page.workers().length).toBe(workersBefore)
  await page.evaluate(() => window.harness.restoreWorkers())
})

test('a narrower window keeps the reader on the last page', async ({ page }) => {
  await openHarness(page)
  await page.evaluate(() => window.harness.generate(30))
  await page.evaluate(() => window.harness.show())
  await page.evaluate(() => window.harness.jump(30))
  await page.evaluate(() => window.harness.settle())
  await expect(page.locator('canvas[data-page="30"]')).toBeInViewport()
  // Narrower pages make a column half as tall; the view must carry the reader's place across.
  const viewer = page.locator('#viewer')
  const height = await viewer.evaluate((element) => element.scrollHeight)
  await viewer.evaluate((element) => (element.style.width = '50%'))
  await expect.poll(() => viewer.evaluate((element) => element.scrollHeight)).toBeLessThan(height * 0.75) // laid out again
  await page.evaluate(() => window.harness.settle())
  await expect(page.locator('canvas[data-page="30"]')).toBeInViewport()
  await page.evaluate(() => window.harness.close())
})

test('zooms at the middle of the view, the old pictures standing in until the pages are drawn again', async ({ page }) => {
  await openHarness(page)
  await page.evaluate(() => window.harness.generate(10))
  await page.evaluate(() => window.harness.show())
  await page.evaluate(() => window.harness.settle())
  const before = await page.evaluate(() => window.harness.scale())
  const width = () => page.locator('canvas[data-page="1"]').evaluate((canvas) => canvas.getBoundingClientRect().width)
  const widthBefore = await width()

  expect(await page.evaluate(() => window.harness.zoom(2))).toBeGreaterThan(0)
  expect(await page.evaluate(() => window.harness.scale())).toBeCloseTo(before * 2)
  expect(await width()).toBeCloseTo(widthBefore * 2)
  await page.evaluate(() => window.harness.settle())
  await expect.poll(() => page.evaluate(() => window.harness.stale())).toBe(0)
  expect(await page.locator('canvas[data-page="1"]').getAttribute('data-drawn')).toBe('worker')
  expect(await page.evaluate(() => window.harness.inked(1))).toBeGreaterThan(0.01)
  // Wider than the view now, so it scrolls sideways too.
  expect(await page.locator('#viewer').evaluate((viewer) => viewer.scrollWidth > viewer.clientWidth)).toBe(true)

  await page.evaluate(() => window.harness.jump(7))
  expect(await page.evaluate(() => window.harness.page())).toBe(7)
  await page.evaluate(() => window.harness.close())
})

test('a thumbnail is drawn in the renderer worker and stays readable', async ({ page }) => {
  await openHarness(page)
  await page.evaluate(() => window.harness.generate(3))
  await page.evaluate(() => window.harness.show())
  expect(await page.evaluate(() => window.harness.thumbnail(2))).toBeGreaterThan(0.01)
  await page.evaluate(() => window.harness.close())
})

test("a page that can't be drawn is told of once", async ({ page }) => {
  await openHarness(page)
  await page.evaluate(() => window.harness.generate(12))
  expect(await page.evaluate(() => window.harness.incomplete(10))).toEqual([10, 10])
  await page.evaluate(() => window.harness.close())
})

test("a picture on every page that can't be drawn is told of however late", async ({ page }) => {
  const doc = await PDFDocument.create()
  const dict = { Type: 'XObject', Subtype: 'Image', Width: 300, Height: 200, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Filter: 'DCTDecode' }
  const image = doc.context.register(doc.context.stream(new Uint8Array(500).fill(7), dict))
  for (let number = 0; number < 4; number++) {
    const added = doc.addPage([300, 400])
    added.node.setXObject(PDFName.of('Logo'), image)
    added.node.addContentStream(doc.context.register(doc.context.stream('q 100 0 0 50 20 300 cm /Logo Do Q')))
  }
  await openHarness(page)
  expect(await page.evaluate((data) => window.harness.incompleteAgain(data), [...(await doc.save())])).toBe('page unknown')
  await page.evaluate(() => window.harness.close())
})

test('a thumbnail stays small whatever the shape of its page', async ({ page }) => {
  await openHarness(page)
  const { width, height } = await page.evaluate(() => window.harness.tallThumbnail())
  // 64 by 88 CSS pixels, at 2x at most: 1,000 of them are about 90 MB.
  expect(width).toBeGreaterThan(0)
  expect(width).toBeLessThanOrEqual(128)
  expect(height).toBeGreaterThan(0)
  expect(height).toBeLessThanOrEqual(176)
  await page.evaluate(() => window.harness.close())
})

test('pages and thumbnails together are drawn two at a time', async ({ page }) => {
  await openHarness(page)
  await page.evaluate(() => window.harness.generate(8))
  expect(await page.evaluate(() => window.harness.mostDrawnAtOnce())).toBe(2) // D41
  await page.evaluate(() => window.harness.close())
})

test('a thumbnail is never drawn on the main thread: a renderer that fails ends the document', async ({ page }) => {
  await openHarness(page)
  await page.evaluate(() => window.harness.generate(1)) // the view's own pages never end, and must leave a place free
  const workersBefore = page.workers().length
  await page.evaluate(() => window.harness.breakWorkers('stall-renderer'))
  const ended = await page.evaluate(() => window.harness.thumbnailFirst())
  expect(ended).toMatch(/^\w+: .*, renderer-failed, ink 0$/) // the thumbnail was cancelled as the view ended
  await expect.poll(() => page.workers().length).toBe(workersBefore)
  await page.evaluate(() => window.harness.restoreWorkers())
})

test('a password-protected PDF asks for its password, and a broken one says so', async ({ page }) => {
  await openHarness(page)
  const file = [...readFileSync(path.join(import.meta.dirname, '../fixtures/encrypted/aes-128.pdf'))]
  const open = (data: number[], password?: string) =>
    page.evaluate(([data, password]) => window.harness.openFile(data, password), [data, password] as const)
  expect(await open(file)).toBe('PdfError: needs-password')
  expect(await open(file, 'not the password')).toBe('PdfError: wrong-password')
  expect(await open(file, 'openink-user')).toBe('opened')
  expect(await open([...Buffer.from('%PDF-1.7\nnot really a PDF')])).toBe('PdfError: broken')
})

test('a PDF that can be read two ways is shown the way it is signed', async ({ page }) => {
  const doc = await PDFDocument.create()
  const { node, ref } = doc.addPage([300, 400])
  const clean = await doc.save({ useObjectStreams: false })
  // A second copy of the page at the end: by itself pdf.js follows the xref to the first, and what signs reads the last.
  const copy = `\n${ref.objectNumber} 0 obj\n<< /Type /Page /Parent ${node.get(PDFName.of('Parent'))} /MediaBox [0 0 900 900] >>\nendobj\n`
  await openHarness(page)
  const box = (data: Buffer) => page.evaluate((data) => window.harness.firstBox(data), [...data])
  expect(await box(Buffer.from(clean))).toEqual([0, 0, 300, 400])
  expect(await box(Buffer.concat([clean, Buffer.from(copy)]))).toEqual([0, 0, 900, 900])
})

test("a browser that can't give a canvas to a worker still shows the pages: pdf.js copies them in", async ({ page }) => {
  await openHarness(page)
  await page.evaluate(() => window.harness.generate(3))
  await page.evaluate(() => Reflect.deleteProperty(HTMLCanvasElement.prototype, 'transferControlToOffscreen'))
  await page.evaluate(() => window.harness.show())
  expect(await page.locator('canvas[data-page="1"]').getAttribute('data-drawn')).toBe('worker')
  expect(await page.evaluate(() => window.harness.inked(1))).toBeGreaterThan(0.01)
  await page.evaluate(() => window.harness.close())
})
