import { RenderingCancelledException, type PDFPageProxy, type RenderTask } from 'pdfjs-dist'
import { PdfError, type OpenPdf } from './document'
import { anchoredScrollTop, canvasScale, layoutPages, visiblePages, windowAround, type Layout, type Size } from './layout'
import type { PresentMessage } from './present'
// Built into the bundle and started from a blob: URL, so it runs under the page's CSP like the pdf.js workers (D30).
import Presenter from './present.ts?worker&inline'

const GAP = 8 // CSS pixels between pages
const DRAWING_AT_ONCE = 2 // the workers do one page at a time, so more would only delay the visible one
const REQUEST_TIMEOUT_MS = 20_000 // D25

export interface PdfViewOptions {
  /** Called once when the document can't be shown any more. The view has then ended itself and closed the document. */
  onError?: (error: PdfError) => void
  /** How long the workers may take over any one page request before the document is ended (D25). */
  timeoutMs?: number
}

interface Slot {
  canvas: HTMLCanvasElement
  state: 'waiting' | 'drawing' | 'done'
  page?: PDFPageProxy
  task?: RenderTask
  presented?: number // the id the presenter knows the canvas by, once the canvas is there
}

// What #show relies on: pdf.js 6.5 shows a page its renderer worker drew with
// canvasFactory.getNoAlphaContext(canvas).drawImage(bitmap, 0, 0) (WorkerRenderTask.drawFrame).
interface CanvasFactory {
  getNoAlphaContext(canvas: HTMLCanvasElement): unknown
}

const pageSize = (page: PDFPageProxy): Size => {
  const { width, height } = page.getViewport({ scale: 1 })
  return { width, height }
}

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
  readonly #pdf: OpenPdf
  readonly #container: HTMLElement
  readonly #column = document.createElement('div')
  readonly #slots = new Map<number, Slot>() // by 0-based page index
  readonly #resize = new ResizeObserver(() => this.#relayout())
  // Page sizes in points. Until a page is read it is taken to be the size of page 1, so the first paint waits for no other.
  readonly #sizes: Size[]
  readonly #presenter?: Worker
  readonly #onError?: (error: PdfError) => void
  readonly #timeoutMs: number
  #presented = 0
  #visible: [number, number] = [0, 0]
  #drawing = 0
  #closed = false

  constructor(container: HTMLElement, pdf: OpenPdf, { onError, timeoutMs = REQUEST_TIMEOUT_MS }: PdfViewOptions = {}) {
    // A view changes how the document's pages reach their canvases (below), and destroy() changes it back.
    if (Object.hasOwn(pdf.doc.canvasFactory, 'getNoAlphaContext')) throw new Error('This document already has a view')
    this.#onError = onError
    this.#timeoutMs = timeoutMs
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
      const slot = [...this.#slots.values()].find((slot) => slot.canvas === canvas)
      if (!slot?.task?.isWorkerRendering) {
        if (slot) this.#fail('renderer-failed') // otherwise a page already scrolled away
        throw new Error('Pages are drawn only in the renderer worker')
      }
      return this.#presenter
        ? { drawImage: (bitmap: ImageBitmap, x: number, y: number) => this.#show(slot, bitmap, x, y) }
        : getNoAlphaContext(canvas)
    }
    this.#container = container
    this.#pdf = pdf
    const first = pageSize(pdf.first)
    this.#sizes = Array.from({ length: pdf.doc.numPages }, () => first)
    this.layout = this.#layoutNow()
    this.#column.style.position = 'relative'
    this.#column.style.height = `${this.layout.height}px`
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

  destroy() {
    this.#closed = true
    this.#resize.disconnect()
    this.#container.removeEventListener('scroll', this.#update)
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

  #layoutNow = () => layoutPages(this.#sizes, this.#container.clientWidth, GAP)

  // Runs on every scroll event, before the frame's animation callbacks, so canvases never lag the scroll.
  #update = () => {
    if (this.#closed) return
    const { scrollTop, clientHeight } = this.#container
    this.#visible = visiblePages(this.layout, scrollTop, scrollTop + clientHeight)
    const [first, last] = windowAround(this.#visible, this.#sizes.length)
    for (const [index, slot] of this.#slots) if (index < first || index > last) this.#release(index, slot)
    for (let index = first; index <= last; index++) if (!this.#slots.has(index)) this.#slots.set(index, this.#place(index))
    this.#pump()
  }

  #place(index: number): Slot {
    const canvas = document.createElement('canvas')
    canvas.dataset.page = String(index + 1)
    canvas.style.position = 'absolute'
    this.#position(canvas, index)
    this.#column.append(canvas)
    return { canvas, state: 'waiting' }
  }

  #position(canvas: HTMLCanvasElement, index: number) {
    const { top, left, width, height } = this.layout.boxes[index]
    Object.assign(canvas.style, { top: `${top}px`, left: `${left}px`, width: `${width}px`, height: `${height}px` })
  }

  #release(index: number, slot: Slot) {
    slot.task?.cancel()
    // Frees the pixels now rather than at garbage collection.
    if (slot.presented === undefined) slot.canvas.width = slot.canvas.height = 0
    else this.#post({ id: slot.presented })
    slot.canvas.remove()
    slot.page?.cleanup() // and what the workers hold for the page
    this.#slots.delete(index)
  }

  // Starts drawing the waiting pages nearest the visible ones, the visible ones first.
  #pump() {
    while (this.#drawing < DRAWING_AT_ONCE && !this.#closed) {
      const [first, last] = this.#visible
      let next: number | undefined
      let nearest = Infinity
      for (const [index, slot] of this.#slots) {
        const distance = index < first ? first - index : index > last ? index - last : 0
        if (slot.state === 'waiting' && distance < nearest) [next, nearest] = [index, distance]
      }
      if (next === undefined) return
      void this.#draw(next, this.#slots.get(next)!)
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
      // #show marks what it hands over. A page drawn on the main thread despite the guard, or a worker drawing that got
      // past #show with a presenter there, means pdf.js changed: 'main' and 'error' make the e2e test fail.
      slot.canvas.dataset.drawn ??= !slot.task.isWorkerRendering ? 'main' : this.#presenter ? 'error' : 'worker'
    } catch (error) {
      if (error instanceof RenderingCancelledException) return
      // A page pdf.js can't draw stays blank rather than being tried again on every scroll.
      slot.state = 'done'
      slot.canvas.dataset.drawn = 'error'
    } finally {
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
    const size = pageSize(page)
    if (sameSize(size, this.#sizes[index])) return
    this.#sizes[index] = size
    this.#relayout()
  }

  // Reads every page's size alongside the drawing, a page at a time so drawing is never queued behind it.
  async #readSizes() {
    let moved = false
    for (let index = 1; index < this.#sizes.length && !this.#closed; index++) {
      const page = await this.#watched(this.#pdf.doc.getPage(index + 1)).catch(() => undefined)
      const size = page && pageSize(page)
      if (size && !sameSize(size, this.#sizes[index])) {
        this.#sizes[index] = size
        moved = true
      }
      if (moved && (index % 50 === 0 || index === this.#sizes.length - 1)) {
        moved = false
        this.#relayout()
      }
    }
  }

  // Lays the pages out again when a page's size is learnt or the container is resized, keeping the reader's place.
  #relayout() {
    if (this.#closed) return
    const before = this.layout
    const scrollTop = this.#container.scrollTop // read first: a shorter column makes the browser clamp it
    this.layout = this.#layoutNow()
    this.#column.style.height = `${this.layout.height}px`
    this.#container.scrollTop = anchoredScrollTop(before, this.layout, scrollTop)
    for (const [index, slot] of this.#slots) {
      if (sameSize(before.boxes[index], this.layout.boxes[index])) this.#position(slot.canvas, index)
      else this.#release(index, slot)
    }
    this.#update()
  }
}
