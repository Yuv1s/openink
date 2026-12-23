import { RenderingCancelledException, type PDFPageProxy, type RenderTask } from 'pdfjs-dist'
import { turn, type Paper, type ShownPage } from '../edit/geometry'
import { baselinesOf, type Baseline, type TextRun } from '../edit/guides'
import { PdfError, type OpenPdf } from './document'
import {
  anchoredScroll,
  canvasScale,
  layoutPages,
  visiblePages,
  windowAround,
  type Layout,
  type Point,
  type Size,
} from './layout'
import type { PresentMessage } from './present'
// Built into the bundle and started from a blob: URL, so it runs under the page's CSP like the pdf.js workers (D30).
import Presenter from './present.ts?worker&inline'

const GAP = 8 // CSS pixels between pages
const DRAWING_AT_ONCE = 2 // the workers do one page at a time, so more would only delay the visible one
const REQUEST_TIMEOUT_MS = 20_000 // D25
const MOST_RUNS = 10_000 // of a page's text; more than a real page has
const TEXT_TIMEOUT_MS = 5_000 // a page's text is only a hint for snapping, so it is given up on, not waited for

export interface PdfViewOptions {
  /** Called once when the document can't be shown any more. The view has then ended itself and closed the document. */
  onError?: (error: PdfError) => void
  /** Called once, when something couldn't be drawn, with the page (1-based) if it is known. */
  onIncomplete?: (pageNumber?: number) => void
  /** How long the workers may take over any one page request before the document is ended (D25). */
  timeoutMs?: number
  /** The most CSS pixels per PDF point that fitting the width gives at zoom 1: 96/72 stops at a page's real size. */
  maxFit?: number
  /** Called with the page (1-based) in the middle of the view, whenever that changes. */
  onPageChange?: (pageNumber: number) => void
  /** Called with the pages in the window, for what is laid over them in `overlay`, whenever one comes, goes or moves. */
  onPagesShown?: (pages: ShownPage[]) => void
}

interface KnownPage extends Paper {
  read: boolean // or only taken to be like page 1
}

interface Picture {
  canvas: HTMLCanvasElement
  presented?: number // the id the presenter knows the canvas by, once the canvas is there
}

interface Slot extends Picture {
  state: 'waiting' | 'drawing' | 'done'
  page?: PDFPageProxy
  task?: RenderTask
  stale?: Picture // the page's last picture, stretched to its new size until this one is drawn
}

// What #show relies on: pdf.js 6.5 shows a page its renderer worker drew with
// canvasFactory.getNoAlphaContext(canvas).drawImage(bitmap, 0, 0) (WorkerRenderTask.drawFrame).
interface CanvasFactory {
  getNoAlphaContext(canvas: HTMLCanvasElement): unknown
}

const pageSize = (page: PDFPageProxy): KnownPage => {
  const { width, height } = page.getViewport({ scale: 1 })
  return { width, height, rotation: turn(page.rotate), read: true }
}

/**
 * Whether a picture is missing. pdf.js leaves out one it can't decode, and only its object says so. A page has its own
 * objects, and shares the ones that several pages use.
 * shortcut: a stencil, one without a size, and a small one written into the page's own content leave no object, so they
 * aren't noticed. That needs pdf.js to report them.
 */
const leftOut = (objects: PDFPageProxy['objs']) => [...objects].some(([, data]) => data === null)

const sameSize = (a: Size, b: Size) => a.width === b.width && a.height === b.height

/**
 * Shows a PDF as one scrolling column in `container`, which must scroll (overflow: auto). Only the visible
 * pages and two either side have a canvas (D25); a page leaving that window has its drawing cancelled and its
 * canvas freed. Each finished canvas says how it was drawn in data-drawn: worker or error. Pages are only ever drawn in
 * pdf.js's renderer worker; where the browser can, the view's own worker (present.ts) shows them, off the main thread.
 * A request the workers don't answer in time, or a renderer worker that fails, ends the view and the document, and
 * `onError` says why. A document has one view at a time.
 */
export class PdfView {
  layout: Layout
  /** Over the pages, as big as the column, and lets the pointer through. Whoever made the view fills it. */
  readonly overlay = document.createElement('div')
  readonly #pdf: OpenPdf
  readonly #container: HTMLElement
  readonly #column = document.createElement('div')
  readonly #slots = new Map<number, Slot>() // by 0-based page index
  readonly #resize = new ResizeObserver(() => this.#relayout())
  // Page sizes in points. Until a page is read it is taken to be the size of page 1, so the first paint waits for no other.
  readonly #sizes: KnownPage[]
  readonly #presenter?: Worker
  readonly #onError?: (error: PdfError) => void
  #onIncomplete?: (pageNumber?: number) => void
  readonly #onPageChange?: (pageNumber: number) => void
  readonly #onPagesShown?: (pages: ShownPage[]) => void
  readonly #timeoutMs: number
  readonly #maxFit: number
  readonly #thumbs = new Map<HTMLCanvasElement, RenderTask | undefined>()
  readonly #text = new Map<number, Baseline[]>() // by 0-based page index
  #readingText = false
  readonly #queue: (() => void)[] = [] // thumbnails waiting for their turn to be drawn
  #zoom = 1
  #page = 0
  #presented = 0
  #visible: [number, number] = [0, 0]
  #drawing = 0
  #closed = false

  constructor(container: HTMLElement, pdf: OpenPdf, options: PdfViewOptions = {}) {
    // A view changes how the document's pages reach their canvases (below), and destroy() changes it back.
    if (Object.hasOwn(pdf.doc.canvasFactory, 'getNoAlphaContext')) throw new Error('This document already has a view')
    this.#onError = options.onError
    this.#onIncomplete = options.onIncomplete
    this.#onPageChange = options.onPageChange
    this.#onPagesShown = options.onPagesShown
    this.#timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS
    this.#maxFit = options.maxFit ?? Infinity
    // pdf.js would copy each page the worker drew into its canvas on the main thread, most of what a page costs that
    // thread; #show hands the worker's bitmap to the presenter instead. A browser that can't give a canvas to a worker
    // or show a bitmap there gets pdf.js's copy (D24).
    if (
      'transferControlToOffscreen' in HTMLCanvasElement.prototype &&
      new OffscreenCanvas(1, 1).getContext('bitmaprenderer')
    ) {
      this.#presenter = new Presenter()
    }
    // pdf.js asks for a canvas's context to show a page its renderer worker drew, and also to draw the page itself on
    // the main thread when that worker fails. A hostile page could then freeze the UI, so that ends the document.
    const factory = pdf.doc.canvasFactory as CanvasFactory
    const getNoAlphaContext = factory.getNoAlphaContext.bind(factory)
    factory.getNoAlphaContext = (canvas) => {
      const thumbnail = this.#thumbs.has(canvas)
      const slot = thumbnail ? undefined : [...this.#slots.values()].find((slot) => slot.canvas === canvas)
      const task = thumbnail ? this.#thumbs.get(canvas) : slot?.task
      if (!task?.isWorkerRendering) {
        if (thumbnail || slot) this.#fail('renderer-failed') // otherwise a page already scrolled away
        throw new Error('Pages are drawn only in the renderer worker')
      }
      // A thumbnail takes pdf.js's copy, so its pixels stay readable.
      return this.#presenter && slot
        ? { drawImage: (bitmap: ImageBitmap, x: number, y: number) => this.#show(slot, bitmap, x, y) }
        : getNoAlphaContext(canvas)
    }
    this.#container = container
    this.#pdf = pdf
    const first = pageSize(pdf.first)
    this.#sizes = Array.from({ length: pdf.doc.numPages }, (_, index) => (index ? { ...first, read: false } : first))
    this.layout = this.#layoutNow()
    this.#column.style.position = 'relative'
    this.#sizeColumn()
    Object.assign(this.overlay.style, { position: 'absolute', inset: '0', zIndex: '1', pointerEvents: 'none' })
    this.#column.append(this.overlay)
    container.append(this.#column)
    container.addEventListener('scroll', this.#update, { passive: true })
    this.#resize.observe(container)
    this.#update()
    void this.#readSizes()
  }

  scrollToPage(pageNumber: number) {
    const index = Math.min(Math.max(Math.trunc(pageNumber), 1), this.#sizes.length) - 1
    this.#container.scrollTop = this.layout.boxes[index].top - GAP
    this.#update()
  }

  /** The size and turn of a page (0-based), drawn or not. Undefined until it is read. */
  paperOf(index: number): Paper | undefined {
    const page = this.#sizes[index]
    return page?.read ? page : undefined
  }

  /**
   * The pages from `first` to `last` (0-based), drawn or not, and where each is in the column. One that isn't read yet,
   * or not laid out at its own shape yet, is left out until it is.
   */
  laidOut(first = 0, last = this.#sizes.length - 1): ShownPage[] {
    const pages: ShownPage[] = []
    for (let index = first; index <= last; index++) {
      const { read, ...paper } = this.#sizes[index]
      const box = this.layout.boxes[index]
      if (read && Math.abs(box.height / box.width - paper.height / paper.width) < 1e-6) pages.push({ ...paper, index, box })
    }
    return pages
  }

  /**
   * Where the text of a page (0-based) stands, on the page as shown. It is read the first time it is asked for, so
   * that once is empty, as is a page whose text can't be read in time: there is nothing to snap to there (D55). One page
   * is read at a time, the one asked for when the last is done, so a drag across a long document doesn't queue them all.
   */
  textLines(index: number): readonly Baseline[] {
    let lines = this.#text.get(index)
    if (!lines && !this.#readingText && !this.#closed) {
      this.#text.set(index, (lines = []))
      this.#readingText = true
      this.#readText(index, lines)
        .catch(() => {})
        .finally(() => (this.#readingText = false))
    }
    return lines ?? []
  }

  async #readText(index: number, lines: Baseline[]) {
    let timer = 0
    const late = new Promise<never>((_, reject) => (timer = window.setTimeout(() => reject(new Error('slow')), TEXT_TIMEOUT_MS)))
    let reader: ReadableStreamDefaultReader | undefined
    const runs: TextRun[] = []
    try {
      const page = await Promise.race([this.#pdf.doc.getPage(index + 1), late])
      const viewport = page.getViewport({ scale: 1 })
      // In chunks, so a page with no end of text is left off: counted by what is read, not by what is kept.
      reader = page.streamTextContent().getReader()
      for (let seen = 0; seen < MOST_RUNS && !this.#closed; ) {
        const { value, done } = await Promise.race([reader.read(), late])
        if (done) break
        for (const item of value.items.slice(0, MOST_RUNS - seen)) if ('str' in item) runs.push({ ...item, str: item.str.slice(0, 1000) })
        seen += value.items.length
      }
      if (this.#closed) return
      this.#measure(viewport, runs, lines)
    } finally {
      clearTimeout(timer)
      void reader?.cancel().catch(() => {})
    }
  }

  #measure(viewport: ReturnType<PDFPageProxy['getViewport']>, runs: TextRun[], lines: Baseline[]) {
    const ruler = document.createElement('canvas').getContext('2d')!
    ruler.font = '100px serif' // near enough to share a run's width out among its letters
    const toShown = (x: number, y: number) => viewport.convertToViewportPoint(x, y)
    for (const line of baselinesOf(runs, toShown, (text) => ruler.measureText(text).width)) lines.push(line)
  }

  /** How far the pages are zoomed from fitting the width, which is 1. */
  get zoom() {
    return this.#zoom
  }

  /** The CSS pixels per PDF point page 1 is shown at. */
  get scale() {
    return this.layout.boxes[0].width / this.#sizes[0].width
  }

  /** Zooms to `zoom`, keeping the point of the document at `at` in the view (its middle by default) where it is. */
  setZoom(zoom: number, at?: Point) {
    if (this.#closed || zoom === this.#zoom) return
    this.#zoom = zoom
    this.#relayout(at ?? { top: this.#container.clientHeight / 2, left: this.#container.clientWidth / 2 })
  }

  /**
   * Draws page `pageNumber` (1-based) into `canvas`, as big as fits in `box` CSS pixels, once no page in the window
   * is waiting. The canvas stays readable: pdf.js copies in what the renderer worker drew, as for the pages, and a
   * renderer that fails ends the view. Rejects with a PdfError when the page can't be drawn or the view closes first.
   */
  async thumbnail(pageNumber: number, canvas: HTMLCanvasElement, box: Size): Promise<void> {
    // One drawing per canvas, so each stays known to the guard and to destroy() until it ends.
    if (this.#thumbs.has(canvas)) throw new Error('This canvas is already being drawn')
    this.#thumbs.set(canvas, undefined) // known before render(), which may ask for the context at once
    await this.#turn()
    let page: PDFPageProxy | undefined
    try {
      page = await this.#watched(this.#pdf.doc.getPage(pageNumber))
      if (this.#closed) throw new Error('The view is closed') // and with it the guard on how pages are drawn
      const { width, height } = pageSize(page)
      const fit = Math.min(box.width / width, box.height / height)
      const viewport = page.getViewport({ scale: fit * Math.min(window.devicePixelRatio, 2) })
      canvas.width = Math.max(Math.floor(viewport.width), 1) // a page far longer than wide is thinner than a pixel
      canvas.height = Math.max(Math.floor(viewport.height), 1)
      const task = page.render({ canvas, viewport })
      this.#thumbs.set(canvas, task)
      await this.#watched(task.promise)
      this.#checkDrawn(page)
    } catch (error) {
      this.#tellIncomplete(pageNumber)
      throw error instanceof PdfError ? error : new PdfError('broken') // pdf.js's errors can quote the file
    } finally {
      this.#thumbs.delete(canvas)
      page?.cleanup()
      this.#drawing--
      this.#pump()
    }
  }

  // A thumbnail's place among the pages being drawn (D41). #pump counts it as it starts.
  #turn() {
    return new Promise<void>((start) => {
      if (this.#closed) return start()
      this.#queue.push(start)
      this.#pump()
    })
  }

  destroy() {
    this.#closed = true
    this.#resize.disconnect()
    this.#container.removeEventListener('scroll', this.#update)
    for (const task of this.#thumbs.values()) task?.cancel()
    for (const start of this.#queue.splice(0)) start() // each finds the view closed
    for (const [index, slot] of this.#slots) this.#release(index, slot)
    this.#presenter?.terminate()
    this.#column.remove()
    Reflect.deleteProperty(this.#pdf.doc.canvasFactory, 'getNoAlphaContext') // pdf.js's own again
  }

  // Ends the view and the document's workers, once, and says why.
  #fail(reason: PdfError['reason']) {
    if (this.#closed) return
    this.destroy()
    void this.#pdf.close()
    this.#onError?.(new PdfError(reason))
  }

  #checkDrawn(page: PDFPageProxy) {
    if (leftOut(page.objs)) this.#tellIncomplete(page.pageNumber)
    else if (leftOut(page.commonObjs)) this.#tellIncomplete() // on some page, and maybe not on this one
  }

  #tellIncomplete(pageNumber?: number) {
    if (this.#closed) return // which is why it wasn't drawn
    this.#onIncomplete?.(pageNumber)
    this.#onIncomplete = undefined
  }

  // A request the workers don't answer in time means a hostile or broken file, and ends the document (D25). It
  // rejects then too, as ending the workers needn't settle a request pdf.js still holds.
  #watched<T>(request: Promise<T>): Promise<T> {
    let timer = 0
    const timeout = new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => {
        this.#fail('timeout')
        reject(new PdfError('timeout'))
      }, this.#timeoutMs)
    })
    return Promise.race([request, timeout]).finally(() => clearTimeout(timer))
  }

  #layoutNow = () => layoutPages(this.#sizes, this.#container.clientWidth, GAP, this.#zoom, this.#maxFit)

  #sizeColumn() {
    Object.assign(this.#column.style, { width: `${this.layout.width}px`, height: `${this.layout.height}px` })
  }

  // Runs on every scroll event, before the frame's animation callbacks, so canvases never lag the scroll.
  #update = () => {
    if (this.#closed) return
    const { scrollTop, clientHeight } = this.#container
    this.#visible = visiblePages(this.layout, scrollTop, scrollTop + clientHeight)
    const [first, last] = windowAround(this.#visible, this.#sizes.length)
    let moved = false
    for (const [index, slot] of this.#slots) {
      if (index >= first && index <= last) continue
      this.#release(index, slot)
      moved = true
    }
    for (let index = first; index <= last; index++) {
      if (this.#slots.has(index)) continue
      this.#slots.set(index, this.#place(index))
      moved = true
    }
    if (moved) this.#tellShown()
    // The last page counts as reached at the end of the column, which its middle may never reach.
    const middle = scrollTop + clientHeight / 2
    const atEnd = scrollTop > 0 && scrollTop + clientHeight >= this.layout.height - 1
    const page = atEnd ? this.#sizes.length : visiblePages(this.layout, middle, middle)[0] + 1
    if (page !== this.#page) this.#onPageChange?.((this.#page = page))
    this.#pump()
  }

  #tellShown() {
    this.#onPagesShown?.(this.laidOut(...windowAround(this.#visible, this.#sizes.length)))
  }

  #place(index: number, stale?: Picture): Slot {
    const canvas = document.createElement('canvas')
    canvas.dataset.page = String(index + 1)
    canvas.style.position = 'absolute'
    // Clear until drawn, so the stale picture shows through a page background the stylesheet may give.
    if (stale) canvas.style.background = 'none'
    const slot: Slot = { canvas, state: 'waiting', stale }
    this.#position(slot, index)
    this.#column.append(canvas)
    return slot
  }

  #position({ canvas, stale }: Slot, index: number) {
    const { top, left, width, height } = this.layout.boxes[index]
    const style = { top: `${top}px`, left: `${left}px`, width: `${width}px`, height: `${height}px` }
    Object.assign(canvas.style, style)
    if (stale) Object.assign(stale.canvas.style, style)
  }

  // Frees a canvas's pixels now rather than at garbage collection.
  #free({ canvas, presented }: Picture) {
    if (presented === undefined) canvas.width = canvas.height = 0
    else this.#post({ id: presented })
    canvas.remove()
  }

  #release(index: number, slot: Slot) {
    slot.task?.cancel()
    this.#free(slot)
    if (slot.stale) this.#free(slot.stale)
    slot.stale = undefined
    slot.page?.cleanup() // and what the workers hold for the page
    this.#slots.delete(index)
  }

  // A page whose box changed size is drawn again, and its last picture, stretched, stands in until then.
  #redraw(index: number, slot: Slot) {
    slot.task?.cancel()
    const keep = slot.state === 'done' ? slot : slot.stale
    for (const picture of [slot, slot.stale]) if (picture && picture !== keep) this.#free(picture)
    slot.stale = undefined
    if (keep) delete keep.canvas.dataset.page // the page is the new canvas now
    this.#slots.set(index, this.#place(index, keep && { canvas: keep.canvas, presented: keep.presented }))
  }

  // The presenter puts the new picture on screen a frame or so after it is drawn, so the stale one goes after that.
  #dropStale(slot: Slot) {
    const { stale } = slot
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (!stale || slot.stale !== stale) return // released or drawn again meanwhile, which dealt with it
        slot.stale = undefined
        this.#free(stale)
        slot.canvas.style.background = ''
      }),
    )
  }

  // Starts drawing the waiting pages nearest the visible ones, the visible ones first, and then the thumbnails.
  #pump() {
    while (this.#drawing < DRAWING_AT_ONCE && !this.#closed) {
      const [first, last] = this.#visible
      let next: number | undefined
      let nearest = Infinity
      for (const [index, slot] of this.#slots) {
        const distance = index < first ? first - index : index > last ? index - last : 0
        if (slot.state === 'waiting' && distance < nearest) [next, nearest] = [index, distance]
      }
      if (next !== undefined) {
        void this.#draw(next, this.#slots.get(next)!)
        continue
      }
      const start = this.#queue.shift()
      if (!start) return
      this.#drawing++
      start()
    }
  }

  async #draw(index: number, slot: Slot) {
    slot.state = 'drawing'
    this.#drawing++
    try {
      const page = await this.#watched(this.#pdf.doc.getPage(index + 1))
      this.#learnSize(index, page)
      if (this.#slots.get(index) !== slot) return // scrolled away, or resized when its size was learnt
      slot.page = page
      const box = this.layout.boxes[index]
      const scale = (box.width / this.#sizes[index].width) * canvasScale(box, window.devicePixelRatio)
      const viewport = page.getViewport({ scale })
      slot.canvas.width = Math.floor(viewport.width)
      slot.canvas.height = Math.floor(viewport.height)
      slot.task = page.render({ canvas: slot.canvas, viewport })
      await this.#watched(slot.task.promise)
      slot.state = 'done'
      this.#checkDrawn(page)
      // #show marks what it hands over. A page drawn on the main thread despite the guard, or a worker drawing that got
      // past #show with a presenter there, means pdf.js changed: 'main' and 'error' make the e2e test fail.
      slot.canvas.dataset.drawn ??= !slot.task.isWorkerRendering ? 'main' : this.#presenter ? 'error' : 'worker'
    } catch (error) {
      if (error instanceof RenderingCancelledException) return
      // A page pdf.js can't draw stays blank rather than being tried again on every scroll.
      slot.state = 'done'
      slot.canvas.dataset.drawn = 'error'
      this.#tellIncomplete(index + 1)
    } finally {
      if (slot.stale && slot.state === 'done') this.#dropStale(slot)
      this.#drawing--
      this.#pump()
    }
  }

  // Shows a page the renderer worker drew: the bitmap, and the canvas with the first one, move to the presenter.
  #show(slot: Slot, bitmap: ImageBitmap, x: number, y: number) {
    const { canvas } = slot
    // Anything but the whole page at once means pdf.js changed how it hands pages over: no page beats a wrong one.
    if (x !== 0 || y !== 0 || bitmap.width !== canvas.width || bitmap.height !== canvas.height) {
      throw new Error('pdf.js handed over part of a page')
    }
    if (slot.presented !== undefined) this.#post({ id: slot.presented, bitmap })
    else this.#post({ id: (slot.presented = ++this.#presented), canvas: canvas.transferControlToOffscreen(), bitmap })
    canvas.dataset.drawn = 'worker'
  }

  #post(message: PresentMessage) {
    this.#presenter!.postMessage(message, [message.canvas, message.bitmap].filter((item) => item !== undefined))
  }

  #learnSize(index: number, page: PDFPageProxy) {
    if (this.#learn(index, page)) this.#relayout()
  }

  // True when the page isn't the size it was taken to be, so the pages must be laid out again.
  #learn(index: number, page: PDFPageProxy) {
    const size = pageSize(page)
    const was = this.#sizes[index]
    this.#sizes[index] = size
    if (!sameSize(size, was)) return true
    if (!was.read && this.#slots.has(index)) this.#tellShown()
    return false
  }

  // Reads every page's size alongside the drawing, a page at a time so drawing is never queued behind it.
  async #readSizes() {
    let moved = false
    for (let index = 1; index < this.#sizes.length && !this.#closed; index++) {
      const page = await this.#watched(this.#pdf.doc.getPage(index + 1)).catch(() => undefined)
      if (page && !this.#closed && this.#learn(index, page)) moved = true
      if (moved && (index % 50 === 0 || index === this.#sizes.length - 1)) {
        moved = false
        this.#relayout()
      }
    }
  }

  // Lays the pages out again when a page's size is learnt, the container is resized or the zoom changes, keeping
  // the point of the document at `at` in the view (its top left by default) where it is.
  #relayout(at?: Point) {
    if (this.#closed) return
    const before = this.layout
    // Read first: a smaller column makes the browser clamp them.
    const scroll = { top: this.#container.scrollTop, left: this.#container.scrollLeft }
    this.layout = this.#layoutNow()
    this.#sizeColumn()
    const { top, left } = anchoredScroll(before, this.layout, scroll, at)
    this.#container.scrollTop = top
    this.#container.scrollLeft = left
    for (const [index, slot] of this.#slots) {
      if (sameSize(before.boxes[index], this.layout.boxes[index])) this.#position(slot, index)
      else this.#redraw(index, slot)
    }
    this.#update()
    this.#tellShown()
  }
}
