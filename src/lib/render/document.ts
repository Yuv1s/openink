import {
  getDocument,
  GlobalWorkerOptions,
  PasswordException,
  PasswordResponses,
  PDFWorker,
  VerbosityLevel,
  type PDFDocumentProxy,
  type PDFPageProxy,
} from 'pdfjs-dist'
// Bundled (not copied) so the build minifies them like the app and strips their console calls (D43).
import parserUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?worker&url'
import rendererUrl from 'pdfjs-dist/build/pdf.renderer.min.mjs?worker&url'

// Limits on untrusted input (§9, D25).
const MAX_BYTES = 100 * 1024 * 1024
const MAX_PAGES = 1000
const OPEN_TIMEOUT_MS = 20_000

/** Why a PDF can't be opened or shown. The UI chooses the words. */
export class PdfError extends Error {
  readonly reason:
    | 'timeout'
    | 'too-large'
    | 'too-many-pages'
    | 'renderer-failed'
    | 'needs-password'
    | 'wrong-password'
    | 'broken'

  constructor(reason: PdfError['reason']) {
    super(`The PDF can't be shown: ${reason}`)
    this.name = 'PdfError'
    this.reason = reason
  }
}

export interface OpenPdf {
  readonly doc: PDFDocumentProxy
  /** Page 1, already read, so the first paint waits for no other page. */
  readonly first: PDFPageProxy
  /**
   * Whether it already carries a digital signature. Undefined when one couldn't be read, which isn't a no. A form
   * whose fields can't be read at all counts as having none: pdf.js doesn't tell the two apart.
   */
  readonly signed: boolean | undefined
  /** Ends both workers and frees what the document held. */
  close(): Promise<void>
}

// pdf.js fetches its CMaps, standard fonts and image decoders from our own origin, on the main thread (D30).
const dataUrl = (dir: string) => new URL(`${import.meta.env.BASE_URL}pdfjs/${dir}/`, document.baseURI).href

const scripts = new Map<string, Promise<Blob>>()

// D30: a worker started from a blob: URL inherits the page's CSP, which a worker started from its own URL would not.
export function workerScript(url: string): Promise<Blob> {
  let script = scripts.get(url)
  if (!script) {
    script = fetch(url).then(async (response) => {
      if (!response.ok) throw new Error(`The PDF worker could not be loaded (HTTP ${response.status})`)
      return new Blob([await response.arrayBuffer()], { type: 'text/javascript' })
    })
    script.catch(() => scripts.delete(url)) // so the next open tries again
    scripts.set(url, script)
  }
  return script
}

// pdf.js's errors can quote the file, so none leaves as it is: a password it needs is said so, and anything else it
// fails on is a broken file. A worker that won't start fails before pdf.js reads anything, and keeps its error.
function fileError(error: unknown) {
  if (error instanceof PdfError) return error
  if (error instanceof PasswordException) {
    return new PdfError(error.code === PasswordResponses.INCORRECT_PASSWORD ? 'wrong-password' : 'needs-password')
  }
  return new PdfError('broken')
}

/**
 * Opens a PDF in two fresh workers: one parses it and one draws its pages, so a hostile file can't hold up
 * the page. Rejects with a PdfError when the file is too big, has too many pages, is broken or needs a password
 * it wasn't given, or when opening it takes longer than `timeoutMs`; both workers are then stopped (D25).
 */
export async function openPdf(
  bytes: Uint8Array,
  { timeoutMs = OPEN_TIMEOUT_MS, password }: { timeoutMs?: number; password?: string } = {},
): Promise<OpenPdf> {
  if (bytes.length > MAX_BYTES) throw new PdfError('too-large')
  const blobs = await Promise.all([workerScript(parserUrl), workerScript(rendererUrl)])
  // Whatever was started is ended on every way out, including a worker that fails to start.
  const urls: string[] = []
  const workers: Worker[] = []
  let worker: PDFWorker | undefined
  const release = () => {
    worker?.destroy()
    for (const started of workers) started.terminate()
    for (const url of urls) URL.revokeObjectURL(url)
  }

  let task: ReturnType<typeof getDocument>
  try {
    for (const blob of blobs) {
      urls.push(URL.createObjectURL(blob))
      workers.push(new Worker(urls.at(-1)!, { type: 'module' }))
    }
    const [parser, renderer] = workers
    worker = PDFWorker.create({ port: parser, verbosity: VerbosityLevel.ERRORS })
    // getDocument takes its renderer from this list as it is called; a worker draws for one document only.
    GlobalWorkerOptions.rendererPorts = [renderer]
    task = getDocument({
      data: bytes.slice(), // pdf.js takes ownership of what it is given
      password, // held in memory only, by pdf.js and whoever asked (D32)
      worker,
      // Warnings can quote the file, and outside text stays out of logs.
      verbosity: VerbosityLevel.ERRORS,
      maxImageSize: 2 ** 26, // 67 megapixels: an A4 or US Legal page scanned at 600 dpi still shows
      canvasMaxAreaInBytes: 2 ** 26, // an image over 64 MB of pixels is scaled down in the worker before it travels
      useWorkerFetch: false,
      useSystemFonts: false, // the shipped standard fonts, so a page looks the same on every device
      cMapUrl: dataUrl('cmaps'),
      standardFontDataUrl: dataUrl('standard_fonts'),
      wasmUrl: dataUrl('wasm'),
      // No eval or scripting options: pdf.js 6 has no eval path, and PDF JavaScript only runs in its
      // scripting sandbox, which this app never loads.
    })
  } catch (error) {
    release()
    throw error
  } finally {
    GlobalWorkerOptions.rendererPorts = []
  }

  let timer = 0
  const watchdog = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => reject(new PdfError('timeout')), timeoutMs)
  })
  try {
    const doc = await Promise.race([task.promise, watchdog])
    if (doc.numPages > MAX_PAGES) throw new PdfError('too-many-pages')
    const signatures = doc.getSignatures().then((found) => found !== null, () => undefined)
    const [first, signed] = await Promise.race([Promise.all([doc.getPage(1), signatures]), watchdog])
    let closing: Promise<void> | undefined
    return {
      doc,
      first,
      signed,
      // Once only: a view that fails closes the document, and its owner may close it again.
      close: () =>
        (closing ??= (async () => {
          // pdf.js unloads the document's fonts once the parser confirms; a stuck parser must not hold this up.
          await Promise.race([task.destroy().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 1000))])
          release()
        })()),
    }
  } catch (error) {
    // A stuck parser never confirms, so pdf.js is told to stop and the workers are ended without waiting.
    task.destroy().catch(() => {})
    release()
    throw fileError(error)
  } finally {
    clearTimeout(timer)
  }
}
