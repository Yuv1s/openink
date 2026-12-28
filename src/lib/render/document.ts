import {
  getDocument,
  GlobalWorkerOptions,
  PDFWorker,
  VerbosityLevel,
  type PDFDocumentProxy,
  type PDFPageProxy,
} from 'pdfjs-dist'
// Bundled (not copied) so the build minifies them like the app and strips their console calls (D43).
import parserUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?worker&url'
import rendererUrl from 'pdfjs-dist/build/pdf.renderer.min.mjs?worker&url'
import { readForm, type Form } from '../edit/form'
import { MOST_PAGES } from '../edit/pages'
import type { Part } from '../export/assemble'
import type { Removed, Source } from '../export/write'
import { askWriter, until, workerScript, WriterError, writerScript } from '../writer'

// Limits on untrusted input (§9, D25).
const MAX_BYTES = 100 * 1024 * 1024
const OPEN_TIMEOUT_MS = 20_000

/** Why a PDF can't be opened or shown. The UI chooses the words. */
export class PdfError extends Error {
  readonly reason:
    | 'timeout'
    | 'too-large'
    | 'too-many-pages'
    | 'picture-too-large'
    | 'renderer-failed'
    | 'needs-password'
    | 'wrong-password'
    | 'broken'
  /** Which file (0-based) needs a password. */
  readonly source: number

  constructor(reason: PdfError['reason'], source = 0) {
    super(`The PDF can't be shown: ${reason}`)
    this.name = 'PdfError'
    this.reason = reason
    this.source = source
  }
}

export interface OpenPdf {
  readonly doc: PDFDocumentProxy
  /** Page 1, already read, so the first paint waits for no other page. */
  readonly first: PDFPageProxy
  /** What any finished copy leaves out, such as scripts and the digital signatures it already carries. */
  readonly removes: readonly Removed[]
  /** What the files attached to it are called. */
  readonly files: readonly string[]
  /** Whether its form has each reader draw the fields itself. */
  readonly redraws: boolean
  /** What can be filled in on it. */
  readonly form: Form
  /** Ends the workers and frees what the document held. */
  close(): Promise<void>
}

// pdf.js fetches its CMaps, standard fonts and image decoders from our own origin, on the main thread (D30).
const dataUrl = (dir: string) => new URL(`${import.meta.env.BASE_URL}pdfjs/${dir}/`, document.baseURI).href

/**
 * Opens a document in fresh workers: one reads its files into the form that is signed later, so that what is shown is what is signed
 * (D58), one parses that and one draws its pages. So a hostile file can't hold up the page. Rejects with a PdfError when
 * the files are too big, have too many pages, are broken or need a password they weren't given, or when opening them takes
 * longer than `timeoutMs`; the workers are then stopped (D25). `parts` says what the pages are, unless they are the first
 * file's as they came (D68).
 */
export async function openPdf(
  sources: readonly Source[],
  { timeoutMs = OPEN_TIMEOUT_MS, parts }: { timeoutMs?: number; parts?: readonly Part[] } = {},
): Promise<OpenPdf> {
  if (sources.reduce((size, { pdf }) => size + pdf.length, 0) > MAX_BYTES) throw new PdfError('too-large')
  const [parserScript, rendererScript] = await Promise.all([workerScript(parserUrl), workerScript(rendererUrl), writerScript()])
  const control = new AbortController()
  const timer = setTimeout(() => control.abort(new PdfError('timeout')), timeoutMs)
  try {
    const { pdf, removes, files, redraws, form } = await askWriter({ read: sources, parts }, control.signal)
    const shown = await show(pdf, [parserScript, rendererScript], control.signal)
    return { ...shown, removes, files, redraws, form: await readForm(shown.doc, form) }
  } catch (error) {
    if (!(error instanceof WriterError)) throw error
    if (error.reason === 'password') throw new PdfError(sources[error.source].password === undefined ? 'needs-password' : 'wrong-password', error.source)
    throw new PdfError(error.reason === 'picture-too-large' ? error.reason : 'broken')
  } finally {
    clearTimeout(timer)
  }
}

/** Opens what the writer read, which has no password. */
async function show(pdf: Uint8Array, blobs: Blob[], signal: AbortSignal): Promise<Pick<OpenPdf, 'doc' | 'first' | 'close'>> {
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
      data: pdf, // pdf.js takes ownership of it
      worker,
      // Warnings can quote the file, and outside text stays out of logs.
      verbosity: VerbosityLevel.ERRORS,
      // No maxImageSize: pdf.js would leave a larger picture out without a word, so the writer refuses the file (D58).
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

  try {
    const doc = await until(signal, task.promise)
    if (doc.numPages > MOST_PAGES) throw new PdfError('too-many-pages')
    const first = await until(signal, doc.getPage(1))
    let closing: Promise<void> | undefined
    return {
      doc,
      first,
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
    // pdf.js's errors can quote the file, so none leaves as it is.
    throw error instanceof PdfError ? error : new PdfError('broken')
  }
}
