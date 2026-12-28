import type { PDFDocumentProxy } from 'pdfjs-dist'
import { filledIn, isMark, layField, saysOf, type Field } from '../edit/form'
import { toShown, turn, upright, type Rect, type Rotation } from '../edit/geometry'
import { inkOf, NAMES, type Item, type ItemType } from '../edit/items'
import { lineOf } from '../edit/parts'
import { partsOf } from '../edit/pages'
import { idLineText, loadTextFont, printedId, roomBelow, sizeIn, textOf, today } from '../edit/text'
import type { Manifest } from '../request/layer'
import type { PageRecord, PictureRecord } from '../store'
import { askWriter, until } from '../writer'
import { paintItem, paintLine, paintLook } from './paint'
import type { Filled, Job, Source, Stamp, Written } from './write'

export type { Removed, Written } from './write'

// What it is when the page is copied or read aloud, if not its name.
const SAYS: Partial<Record<ItemType, string>> = { check: '✓', cross: '✗', whiteout: '', highlight: '' }

const TIME_LIMIT_MS = 120_000 // a 100 MB file is written several times over (normalizePdf)

export interface Finishing {
  /** As it is open, for where its pages are. */
  doc: PDFDocumentProxy
  /** What its pages come from, as sourcesOf gives them. */
  sources: readonly (Source & { id: string; pageCount: number })[]
  pages: readonly PageRecord[]
  items: readonly Item[]
  pictures: readonly PictureRecord[]
  /** Of the PDF's own form, and what was filled in on it, by their names. */
  fields: readonly Field[]
  values: ReadonlyMap<string, string>
  /** The name the line under a signature gives. */
  signer: string
  /** 16 random bytes, new for every finished copy (D22). */
  sessionId: Uint8Array
  /** Makes text and what was filled in part of the page. Without it, they are form fields that other apps can change (D15, D70). */
  flatten: boolean
  /** Leaves in the files attached to the first source (D34). */
  keepFiles: boolean
  /** Seals it with a digital signature. */
  seal?: { privateKey: CryptoKey; /** DER, the signer's first. */ certificateChain: readonly Uint8Array[]; location: string }
  /** Makes it a request for others to sign. It isn't sealed then. */
  request?: Manifest
  signal: AbortSignal
}

/** Makes the finished copy of a document. Rejects when it can't, when it takes too long and when it is called off. */
export function finish({ signal, seal, ...rest }: Finishing): Promise<Written> {
  const over = AbortSignal.any([signal, AbortSignal.timeout(TIME_LIMIT_MS)])
  return until(
    over,
    prepare(rest, over).then((write) => {
      if (!seal) return askWriter({ write }, over)
      const { sessionId } = rest
      return askWriter({ write, seal: { ...seal, sessionId, signingTime: new Date(), location: seal.location || undefined } }, over)
    }),
  )
}

/** Paints everything placed and filled in. */
async function prepare({ doc, sources, pages, items, pictures, fields, values, signer, sessionId, flatten, keepFiles, request }: Omit<Finishing, 'signal' | 'seal'>, signal: AbortSignal): Promise<Job> {
  await loadTextFont()
  const shown = await Promise.all(pages.map((_, index) => doc.getPage(index + 1)))
  const pngs: Uint8Array[] = []
  const stamps: Stamp[] = []
  const painted = new Map<string, number>() // the same initials on every page go into the file once
  const picturing = async (key: string, paint: () => Promise<Blob>) => {
    signal.throwIfAborted()
    let picture = painted.get(key)
    if (picture === undefined) {
      picture = pngs.push(new Uint8Array(await (await paint()).arrayBuffer())) - 1
      painted.set(key, picture)
    }
    return picture
  }
  const stamp = async (page: number, place: Rect & { rotation: Rotation }, says: string, key: string, paint: () => Promise<Blob>, more?: Pick<Stamp, 'field' | 'through'>) => {
    const { x, y, w, h, rotation } = place
    stamps.push({ page, x, y, w, h, rotation, picture: await picturing(key, paint), says, ...more })
  }

  for (const item of items) {
    if (item.type === 'ask') continue // what others fill in is no part of this
    const page = pages.findIndex(({ pageId }) => pageId === item.pageId)
    if (page < 0) throw new Error('Something is on a page the document has not got')
    const { w, h, props } = item
    const picture = 'pictureId' in props ? pictures.find(({ id }) => id === props.pictureId)?.png : undefined
    // It is painted upright, so on a turned page its sides change places.
    const [across, down] = item.rotation % 180 ? [h, w] : [w, h]
    const text = textOf(item)
    const says = text ?? SAYS[item.type] ?? NAMES[item.type]
    const field = flatten || text === undefined ? undefined : { called: NAMES[item.type], size: sizeIn(down, text), ink: inkOf(item)! }
    await stamp(page, item, says, JSON.stringify([item.type, props, across, down]), () => paintItem(item, across, down, picture), { field, through: item.type === 'highlight' })
    if (!roomBelow(item)) continue
    const { width, height, rotation } = shown[page].getViewport({ scale: 1 })
    const paper = { width, height, rotation: turn(rotation) }
    const under = idLineText(signer, today(), printedId(sessionId))
    const line = lineOf(toShown(item, paper), under, paper)
    await stamp(page, upright(line, paper), under, JSON.stringify([under, line.w]), () => paintLine(under, line.w))
  }

  const filled: Filled[] = []
  // Nothing of the form itself is left in a request, so all that it shows becomes part of the pages.
  const says = request ? new Map([...fields.flatMap(({ name, value }) => (value ? [[name, value] as const] : [])), ...values]) : values
  for (const { field, value } of filledIn(fields, says)) {
    const look = layField(field, value)
    const { id, on, rotation } = field
    const picture = isMark(field) && !field.drawn ? undefined : await picturing(JSON.stringify(look), () => paintLook(look))
    filled.push({ id, value: isMark(field) ? value === on : value, says: saysOf(field, value), picture, rotation, untouched: !values.has(field.name) })
  }

  const boxes = shown.map(({ view, userUnit }) => ({ view, userUnit }))
  const files = sources.map(({ pdf, password }) => ({ pdf, password }))
  return { sources: files, parts: partsOf(pages, sources), pages: boxes, pictures: pngs, stamps, filled, flatten, keepFiles, request }
}

