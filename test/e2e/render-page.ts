import { PDFDocument, rgb, StandardFonts } from '@cantoo/pdf-lib'
import { openPdf, PdfError, PdfView, type OpenPdf } from '../../src/lib/render'
import { normalizePdf } from '../../src/lib/sign'

export interface Recording {
  /** Milliseconds between animation frames. */
  frames: number[]
  /** Durations of main-thread tasks over 50 ms. */
  longTasks: number[]
  /** Any moment a canvas was live outside the pages in view ±2. */
  breaches: string[]
  mostCanvases: number
  /** How the canvases were drawn: worker, main or error. */
  drawnBy: string[]
}

declare global {
  interface Window {
    harness: {
      generate(pageCount: number): Promise<number>
      show(timeoutMs?: number): Promise<number>
      failure(): string | undefined
      settle(): Promise<number>
      jump(pageNumber: number): void
      page(): number
      zoom(zoom: number): number
      scale(): number
      stale(): number
      inked(pageNumber: number): number
      thumbnail(pageNumber: number): Promise<number>
      thumbnailFirst(): Promise<string>
      incomplete(brokenPage: number): Promise<(number | undefined)[]>
      incompleteAgain(data: number[]): Promise<string>
      tallThumbnail(): Promise<{ width: number; height: number }>
      mostDrawnAtOnce(): Promise<number>
      firstBox(data: number[]): Promise<number[]>
      openFile(data: number[], password?: string): Promise<string>
      record(): void
      stop(): Recording
      open(timeoutMs: number): Promise<string>
      breakWorkers(how: 'stall' | 'stall-parser' | 'stall-renderer' | 'refuse-renderer'): void
      muteWorkers(): void
      restoreWorkers(): number
      close(): Promise<void>
    }
  }
}

const STRIP = { width: 64, height: 88 } // as Thumbnails.tsx asks for them
const container = document.getElementById('viewer')!
let bytes: Uint8Array = new Uint8Array()
let pdf: OpenPdf | undefined
let view: PdfView | undefined
let failure: string | undefined

const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve))
const canvases = () => [...container.querySelectorAll('canvas')]

// The pages in view, 1-based, found by walking the layout rather than through the view's own search.
function inView(): [number, number] {
  const { scrollTop, clientHeight } = container
  const shown = view!.layout.boxes.flatMap(({ top, height }, index) =>
    top < scrollTop + clientHeight && top + height > scrollTop ? [index + 1] : [],
  )
  return [shown[0], shown.at(-1)!]
}

// A contract-like page: dense small print, rules, a stamp, a signature stroke, a tick, and a photo on every fifth
// page.
async function makePdf(pageCount: number): Promise<Uint8Array> {
  let seed = 7
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
  const words = 'the party shall agree terms notice payment period clause schedule herein whereas liability'.split(' ')
  const line = () => Array.from({ length: 17 }, () => words[Math.floor(random() * words.length)]).join(' ')

  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  const bold = await doc.embedFont(StandardFonts.HelveticaBold)
  const dingbats = await doc.embedFont(StandardFonts.ZapfDingbats)
  for (let number = 1; number <= pageCount; number++) {
    const page = doc.addPage([612, 792])
    const photo = number % 5 === 0 ? await doc.embedJpg(await makePhoto(random)) : undefined
    page.drawRectangle({ x: 40, y: 742, width: 532, height: 22, color: rgb(0.16, 0.24, 0.4) })
    page.drawText(`Section ${number}`, { x: 48, y: 749, size: 11, font: bold, color: rgb(1, 1, 1) })
    page.drawText('\u2714', { x: 552, y: 748, size: 12, font: dingbats, color: rgb(1, 1, 1) })
    for (let y = 720; y > 60; y -= 10) {
      if (!photo || y > 520 || y < 300) page.drawText(line(), { x: 48, y, size: 7.5, font })
    }
    if (photo) page.drawImage(photo, { x: 106, y: 310, width: 400, height: 200 })
    for (let row = 0; row < 6; row++) {
      const y = 90 + row * 8
      page.drawLine({ start: { x: 48, y }, end: { x: 564, y }, thickness: 0.4, color: rgb(0.6, 0.6, 0.6) })
    }
    page.drawCircle({ x: 520, y: 120, size: 28, color: rgb(0.9, 0.3, 0.3), opacity: 0.25, borderColor: rgb(0.7, 0.1, 0.1), borderWidth: 2 })
    page.drawSvgPath('M 0 0 C 20 -30 40 30 60 0 S 100 -30 120 0 S 160 30 180 0', {
      x: 60,
      y: 140,
      borderColor: rgb(0.1, 0.1, 0.5),
      borderWidth: 1.2,
    })
  }
  return doc.save()
}

async function makePhoto(random: () => number): Promise<Uint8Array> {
  const canvas = new OffscreenCanvas(800, 400)
  const context = canvas.getContext('2d')!
  const gradient = context.createLinearGradient(0, 0, 800, 400)
  gradient.addColorStop(0, `hsl(${random() * 360} 60% 45%)`)
  gradient.addColorStop(1, `hsl(${random() * 360} 70% 70%)`)
  context.fillStyle = gradient
  context.fillRect(0, 0, 800, 400)
  for (let spot = 0; spot < 40; spot++) {
    context.fillStyle = `hsl(${random() * 360} 50% 50% / 0.5)`
    context.beginPath()
    context.arc(random() * 800, random() * 400, 10 + random() * 60, 0, 2 * Math.PI)
    context.fill()
  }
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 })
  return new Uint8Array(await blob.arrayBuffer())
}

let recording: Recording | undefined
let observer: PerformanceObserver | undefined
const RealWorker = window.Worker
const realPostMessage = RealWorker.prototype.postMessage
let endedWorkers = 0
let currentPage = 0

window.harness = {
  async generate(pageCount) {
    bytes = await normalizePdf(await makePdf(pageCount)) // every opened PDF goes through it
    return bytes.length
  },

  // Opens the PDF and shows it; resolves with the milliseconds until page 1 is drawn, or the view fails.
  async show(timeoutMs) {
    const started = performance.now()
    failure = undefined
    pdf = await openPdf([{ pdf: bytes }])
    view = new PdfView(container, pdf, {
      timeoutMs,
      onError: (error) => (failure = error.reason),
      onPageChange: (pageNumber) => (currentPage = pageNumber),
    })
    while (!failure && !container.querySelector('canvas[data-page="1"][data-drawn]')) await frame()
    return performance.now() - started
  },

  failure: () => failure,

  // Resolves with the milliseconds until every page in view is drawn.
  async settle() {
    const started = performance.now()
    for (;;) {
      const [first, last] = inView()
      const drawn = canvases().filter((canvas) => canvas.dataset.drawn).map((canvas) => Number(canvas.dataset.page))
      let missing = false
      for (let page = first; page <= last; page++) missing ||= !drawn.includes(page)
      if (!missing) return performance.now() - started
      await frame()
    }
  },

  jump: (pageNumber) => view!.scrollToPage(pageNumber),

  page: () => currentPage,

  // Zooms at the middle of the view and says how many old pictures stand in for pages being drawn again.
  zoom(zoom) {
    view!.setZoom(zoom)
    return container.querySelectorAll('canvas:not([data-page])').length
  },

  scale: () => view!.scale,

  stale: () => container.querySelectorAll('canvas:not([data-page])').length,

  inked: (pageNumber) => ink(container.querySelector<HTMLCanvasElement>(`canvas[data-page="${pageNumber}"]`)!),

  async thumbnail(pageNumber) {
    const canvas = document.createElement('canvas')
    const drawing = view!.thumbnail(pageNumber, canvas, STRIP)
    // A second drawing into the same canvas is refused, so the first stays tracked.
    const second = await view!.thumbnail(pageNumber, canvas, STRIP).then(() => 'drawn', String)
    if (!second.includes('already being drawn')) throw new Error(`A second drawing into one canvas: ${second}`)
    await drawing
    return ink(canvas)
  },

  // With the renderer stalled, draws a thumbnail while the view's own pages wait: pdf.js gives up on the renderer
  // after 5 s and would draw the thumbnail on the main thread. Says how that ended and how much ink it left.
  async thumbnailFirst() {
    failure = undefined
    pdf = await openPdf([{ pdf: bytes }])
    const getPage = pdf.doc.getPage.bind(pdf.doc)
    pdf.doc.getPage = () => new Promise(() => {}) // the view's pages never come
    view = new PdfView(container, pdf, { onError: (error) => (failure = error.reason) })
    pdf.doc.getPage = getPage
    const canvas = document.createElement('canvas')
    const drawn = await view.thumbnail(1, canvas, STRIP).then(
      () => 'drawn',
      (error: unknown) => String(error),
    )
    return `${drawn}, ${failure}, ink ${ink(canvas)}`
  },

  // The pages the view says aren't all shown, when one far below the window can't be drawn and the strip asks for it.
  async incomplete(brokenPage) {
    pdf = await openPdf([{ pdf: bytes }])
    const getPage = pdf.doc.getPage.bind(pdf.doc)
    pdf.doc.getPage = (number) => (number === brokenPage ? Promise.reject(new Error('broken')) : getPage(number))
    const told: (number | undefined)[] = []
    view = new PdfView(container, pdf, { onIncomplete: (pageNumber) => told.push(pageNumber) })
    for (let i = 0; i < 2; i++) await view.thumbnail(brokenPage, document.createElement('canvas'), STRIP).catch(() => {})
    if (told.length !== 1) throw new Error(`Told ${told.length} times`)
    view.destroy()
    // And in the column, by a view of its own.
    view = new PdfView(container, pdf, { onIncomplete: (pageNumber) => told.push(pageNumber) })
    view.scrollToPage(brokenPage)
    while (!container.querySelector(`canvas[data-page="${brokenPage}"][data-drawn]`)) await frame()
    return told
  },

  // Which page a view says isn't all shown, when pdf.js already drew every page once for something else.
  async incompleteAgain(data) {
    pdf = await openPdf([{ pdf: new Uint8Array(data) }])
    for (let number = 1; number <= pdf.doc.numPages; number++) {
      const page = await pdf.doc.getPage(number)
      await page.render({ canvas: document.createElement('canvas'), viewport: page.getViewport({ scale: 0.1 }) }).promise
      page.cleanup()
    }
    const drawn = pdf
    return new Promise((resolve) => {
      view = new PdfView(container, drawn, { onIncomplete: (pageNumber) => resolve(`page ${pageNumber ?? 'unknown'}`) })
    })
  },

  // The canvas a page 700 times as tall as it is wide gets in the strip.
  async tallThumbnail() {
    const doc = await PDFDocument.create()
    doc.addPage([20, 14_000]).drawRectangle({ x: 0, y: 0, width: 20, height: 14_000, color: rgb(0, 0, 0) })
    pdf = await openPdf([{ pdf: await doc.save() }])
    view = new PdfView(container, pdf)
    const canvas = document.createElement('canvas')
    await view.thumbnail(1, canvas, STRIP)
    return { width: canvas.width, height: canvas.height }
  },

  // Asks for a thumbnail of every page as the view starts on its own, and says how many pages were being drawn at
  // the busiest moment. Counts from asking for a page, as the view does, to the end of its drawing.
  async mostDrawnAtOnce() {
    pdf = await openPdf([{ pdf: bytes }])
    const { doc } = pdf
    let now = 0
    let most = 0
    const seen = new WeakSet<object>()
    const getPage = doc.getPage.bind(doc)
    doc.getPage = async (pageNumber) => {
      const page = await getPage(pageNumber)
      if (seen.has(page)) return page
      seen.add(page)
      const render = page.render.bind(page)
      page.render = (parameters) => {
        most = Math.max(most, ++now)
        const task = render(parameters)
        const done = () => void now--
        task.promise.then(done, done)
        return task
      }
      return page
    }
    view = new PdfView(container, pdf)
    const { thumbnail } = view
    await Promise.all(
      Array.from({ length: doc.numPages }, (_, index) =>
        thumbnail.call(view, index + 1, document.createElement('canvas'), STRIP),
      ),
    )
    await window.harness.settle()
    return most
  },

  async firstBox(data) {
    const opened = await openPdf([{ pdf: new Uint8Array(data) }])
    await opened.close()
    return opened.first.view
  },

  async openFile(data, password) {
    try {
      await (await openPdf([{ pdf: new Uint8Array(data), password }])).close()
      return 'opened'
    } catch (error) {
      return error instanceof PdfError ? `PdfError: ${error.reason}` : String(error)
    }
  },

  record() {
    const current: Recording = { frames: [], longTasks: [], breaches: [], mostCanvases: 0, drawnBy: [] }
    recording = current
    observer = new PerformanceObserver((list) => {
      for (const task of list.getEntries()) current.longTasks.push(task.duration)
    })
    observer.observe({ type: 'longtask' })
    let previous: number | undefined
    const tick = (now: number) => {
      if (recording !== current) return
      if (previous !== undefined) current.frames.push(now - previous)
      previous = now
      const [first, last] = inView()
      const live = canvases()
      current.mostCanvases = Math.max(current.mostCanvases, live.length)
      for (const canvas of live) {
        const page = Number(canvas.dataset.page)
        if (page < first - 2 || page > last + 2) current.breaches.push(`page ${page} live with ${first}-${last} in view`)
        if (canvas.dataset.drawn && !current.drawnBy.includes(canvas.dataset.drawn)) current.drawnBy.push(canvas.dataset.drawn)
      }
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  },

  stop() {
    observer?.disconnect()
    const done = recording!
    recording = undefined
    for (const canvas of canvases()) {
      if (canvas.dataset.drawn && !done.drawnBy.includes(canvas.dataset.drawn)) done.drawnBy.push(canvas.dataset.drawn)
    }
    return done
  },

  // Opens and closes the PDF, or says why it could not.
  async open(timeoutMs) {
    try {
      await (await openPdf([{ pdf: bytes }], { timeoutMs })).close()
      return 'opened'
    } catch (error) {
      return error instanceof PdfError ? `PdfError: ${error.reason}` : String(error)
    }
  },

  // Breaks the workers started from now on, and counts those ended. 'stall' runs each on an empty script, so it never
  // answers: to the page, exactly a worker stuck on a hostile file. The other ways break only the one they name, as
  // openPdf starts the writer, the parser and the renderer in that order: 'refuse-renderer' makes starting it throw, as a
  // browser that refuses it would.
  breakWorkers(how) {
    endedWorkers = 0
    let started = 0
    const silent = URL.createObjectURL(new Blob([''], { type: 'text/javascript' }))
    window.Worker = class extends RealWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        const which = ['writer', 'parser', 'renderer'][started++]
        if (how === `refuse-${which}`) throw new DOMException('Refused', 'SecurityError')
        super(how === 'stall' || how === `stall-${which}` ? silent : url, options)
      }
      override terminate() {
        endedWorkers++
        super.terminate()
      }
    }
  },

  // Every message to a worker is dropped from now on, so the workers already started stop answering: to the page,
  // a parser or renderer stuck on a hostile page after the document opened.
  muteWorkers() {
    RealWorker.prototype.postMessage = () => {}
  },

  // Puts the real workers back and says how many broken ones were ended.
  restoreWorkers() {
    window.Worker = RealWorker
    RealWorker.prototype.postMessage = realPostMessage
    return endedWorkers
  },

  async close() {
    view?.destroy()
    await pdf?.close()
    view = pdf = undefined
  },
}

// The share of a canvas that is ink, rather than paper or nothing: a blank page has none.
function ink(canvas: HTMLCanvasElement) {
  if (!canvas.width || !canvas.height) return 0
  const probe = new OffscreenCanvas(canvas.width, canvas.height).getContext('2d')!
  probe.drawImage(canvas, 0, 0)
  const { data } = probe.getImageData(0, 0, canvas.width, canvas.height)
  let inked = 0
  for (let i = 0; i < data.length; i += 4) if (data[i + 3] > 0 && data[i] < 128) inked++
  return inked / (data.length / 4)
}
