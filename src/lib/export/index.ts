import type { PDFDocumentProxy } from 'pdfjs-dist'
import { toShown, turn, upright, type Rect, type Rotation } from '../edit/geometry'
import type { Item } from '../edit/items'
import { lineOf } from '../edit/parts'
import { idLineText, loadTextFont, roomBelow, textOf, today } from '../edit/text'
import { workerScript } from '../render/document'
import type { PageRecord, PictureRecord } from '../store'
import { paintItem, paintLine } from './paint'
import { until } from './until'
import type { Job, Stamp, Written } from './write'
import workerUrl from './worker?worker&url'

export type { Removed, Written } from './write'

const TIME_LIMIT_MS = 120_000 // a 100 MB file is written several times over (normalizePdf)

export interface Finishing {
  /** As it is open, for where its pages are. */
  doc: PDFDocumentProxy
  source: Uint8Array
  password?: string
  pages: readonly PageRecord[]
  items: readonly Item[]
  pictures: readonly PictureRecord[]
  /** The name the line under a signature gives. */
  signer: string
  signal: AbortSignal
}

/** Makes the finished copy of a document. Rejects when it can't, when it takes too long and when it is called off. */
export function finish({ signal, ...rest }: Finishing): Promise<Written> {
  const over = AbortSignal.any([signal, AbortSignal.timeout(TIME_LIMIT_MS)])
  return until(
    over,
    prepare(rest, over).then((job) => run(job, over)),
  )
}

/** Paints everything placed. */
async function prepare({ doc, source, password, pages, items, pictures, signer }: Omit<Finishing, 'signal'>, signal: AbortSignal): Promise<Job> {
  await loadTextFont()
  const shown = await Promise.all(pages.map(({ sourceIndex }) => doc.getPage(sourceIndex + 1)))
  const pngs: Uint8Array[] = []
  const stamps: Stamp[] = []
  const painted = new Map<string, number>() // the same initials on every page go into the file once
  const stamp = async (page: number, place: Rect & { rotation: Rotation }, says: string, key: string, paint: () => Promise<Blob>) => {
    signal.throwIfAborted()
    let picture = painted.get(key)
    if (picture === undefined) {
      picture = pngs.push(new Uint8Array(await (await paint()).arrayBuffer())) - 1
      painted.set(key, picture)
    }
    const { x, y, w, h, rotation } = place
    stamps.push({ page, x, y, w, h, rotation, picture, says })
  }

  for (const item of items) {
    const at = pages.findIndex(({ pageId }) => pageId === item.pageId)
    if (at < 0) throw new Error('Something is on a page the document has not got')
    const { w, h, props } = item
    const page = pages[at].sourceIndex
    const picture = 'pictureId' in props ? pictures.find(({ id }) => id === props.pictureId)?.png : undefined
    // It is painted upright, so on a turned page its sides change places.
    const [across, down] = item.rotation % 180 ? [h, w] : [w, h]
    const says = textOf(item) ?? (item.type === 'initials' ? 'Initials' : 'Signature')
    await stamp(page, item, says, JSON.stringify([props, across, down]), () => paintItem(item, across, down, picture))
    if (!roomBelow(item)) continue
    const { width, height, rotation } = shown[at].getViewport({ scale: 1 })
    const paper = { width, height, rotation: turn(rotation) }
    const text = idLineText(signer, today())
    const line = lineOf(toShown(item, paper), text, paper)
    await stamp(page, upright(line, paper), text, JSON.stringify([text, line.w]), () => paintLine(text, line.w))
  }

  const boxes = shown.map(({ view, userUnit }) => ({ view, userUnit }))
  return { source, password, pages: boxes, pictures: pngs, stamps }
}

/** Runs the job in a worker of its own, ended whatever happens (D25). */
async function run(job: Job, signal: AbortSignal): Promise<Written> {
  // From a blob: URL, so it has the page's policy and can reach nothing else (D30).
  const url = URL.createObjectURL(await workerScript(workerUrl))
  let worker: Worker | undefined
  try {
    signal.throwIfAborted()
    const writer = (worker = new Worker(url, { type: 'module' }))
    const written = new Promise<Written>((resolve, reject) => {
      writer.addEventListener('error', () => reject(new Error('The writer stopped')))
      writer.addEventListener('message', ({ data }: MessageEvent<Written | undefined>) =>
        data ? resolve(data) : reject(new Error('The PDF could not be written')),
      )
      writer.postMessage(job)
    })
    return await until(signal, written)
  } finally {
    worker?.terminate()
    URL.revokeObjectURL(url)
  }
}
