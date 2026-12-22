import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFStream,
  decodePDFRawStream,
  type PDFImage,
  type PDFObject,
  type PDFPage,
} from '@cantoo/pdf-lib'
import type { Rect, Rotation } from '../edit/geometry'
import { normalizePdf } from '../sign/pdf'

/** A page as pdf.js reads it, so that what is written lands where it was shown. */
export interface PageBox {
  /** Its visible box in its own units: left, bottom, right, top. */
  view: readonly number[]
  userUnit: number
}

/** A picture put on a page. */
export interface Stamp extends Rect {
  /** 0-based. */
  page: number
  rotation: Rotation
  /** Which of the job's pictures. */
  picture: number
  /** What it says, for copying and for reading aloud. */
  says: string
}

export interface Job {
  source: Uint8Array
  password?: string
  pages: readonly PageBox[]
  /** PNG files. */
  pictures: readonly Uint8Array[]
  /** In painting order. */
  stamps: readonly Stamp[]
}

/** What the finished copy leaves out (D16, D21, D34). */
export type Removed = 'scripts' | 'actions' | 'xfa' | 'media' | 'files' | 'signatures'

export interface Written {
  pdf: Uint8Array
  removed: Removed[]
}

const name = PDFName.of

/** Builds the finished PDF from the source, which stays as it is: what was placed becomes part of the pages. */
export async function writePdf({ source, password, pages, pictures, stamps }: Job): Promise<Written> {
  const doc = await PDFDocument.load(source, { password, updateMetadata: false })
  if (doc.getPageCount() !== pages.length) throw new Error('pdf-lib and pdf.js count different pages')
  const removed = clean(doc)
  const images = await Promise.all(pictures.map((png) => doc.embedPng(png)))
  let tags: Tagged | undefined
  doc.getPages().forEach((page, index) => {
    const own = stamps.filter((stamp) => stamp.page === index)
    if (own.length) stampPage(page, pages[index], own, images, () => (tags ??= readTags(doc)))
  })
  const pdf = await doc.save({ useObjectStreams: false, addDefaultPage: false, updateFieldAppearances: false })
  return { pdf: await normalizePdf(pdf), removed }
}

/**
 * Puts the stamps on top of a page. Its own content moves into a form drawn first, with the resources it had: a form ends
 * where its stream does and gives back the state it was given, so nothing in it can move, swallow or change a stamp.
 */
function stampPage(page: PDFPage, box: PageBox, stamps: Stamp[], images: PDFImage[], tagged: () => Tagged) {
  const { node, doc } = page
  const { context } = doc
  // Not a name the source could have used: a viewer that finds none in the form's resources may look in the page's.
  const id = `OpenInk${crypto.randomUUID()}`
  const parents = context.lookup(node.get(name('StructParents')))
  const form = context.register(
    context.flateStream(contentOf(page), {
      Type: 'XObject',
      Subtype: 'Form',
      BBox: [...box.view],
      Resources: node.Resources() ?? {},
      ...(parents instanceof PDFNumber && { StructParents: parents }),
    }),
  )
  if (parents instanceof PDFNumber) {
    retag(tagged().get(parents.asNumber()), page, form)
    node.delete(name('StructParents'))
  }

  const xObjects = context.obj({ [id]: form })
  const drawn = stamps.map((stamp) => {
    xObjects.set(name(id + stamp.picture), images[stamp.picture].ref)
    return `/Span <</ActualText ${PDFHexString.fromText(stamp.says)}>> BDC q ${matrix(stamp, box)} cm /${id}${stamp.picture} Do Q EMC`
  })
  node.set(name('Resources'), context.obj({ XObject: xObjects }))
  node.set(name('Contents'), context.register(context.stream([`/${id} Do`, ...drawn].join('\n'))))
}

/** A page's own content as one stream. */
function contentOf({ node, doc: { context } }: PDFPage) {
  const contents = node.Contents()
  const streams = contents instanceof PDFArray ? contents.asArray().map((ref) => context.lookup(ref)) : [contents]
  const parts = streams.flatMap((stream) =>
    stream instanceof PDFRawStream ? [decodePDFRawStream(stream).decode(), new Uint8Array([10])] : [],
  )
  const whole = new Uint8Array(parts.reduce((size, part) => size + part.length, 0))
  let at = 0
  for (const part of parts) {
    whole.set(part, at)
    at += part.length
  }
  return whole
}

/** For each page of a tagged PDF, by its StructParents: the structure elements its content belongs to. */
type Tagged = Map<number, PDFArray>

function readTags({ context, catalog }: PDFDocument): Tagged {
  const tagged: Tagged = new Map()
  const root = context.lookup(catalog.get(name('StructTreeRoot')))
  const seen = new Set<PDFObject>()
  const toVisit = root instanceof PDFDict ? [context.lookup(root.get(name('ParentTree')))] : []
  while (toVisit.length) {
    const node = toVisit.pop()
    if (!(node instanceof PDFDict) || seen.has(node)) continue
    seen.add(node)
    const kids = context.lookup(node.get(name('Kids')))
    if (kids instanceof PDFArray) for (const kid of kids.asArray()) toVisit.push(context.lookup(kid))
    const numbers = context.lookup(node.get(name('Nums')))
    if (!(numbers instanceof PDFArray)) continue
    for (let at = 0; at + 1 < numbers.size(); at += 2) {
      const [key, elements] = [context.lookup(numbers.get(at)), context.lookup(numbers.get(at + 1))]
      if (key instanceof PDFNumber && elements instanceof PDFArray) tagged.set(key.asNumber(), elements)
    }
  }
  return tagged
}

/** Points a page's structure, which screen readers follow, at the form its content moved to. */
function retag(elements: PDFArray | undefined, { ref: page, doc: { context } }: PDFPage, form: PDFRef) {
  for (const element of new Set(elements?.asArray().map((ref) => context.lookup(ref)))) {
    if (!(element instanceof PDFDict)) continue
    const its = element.get(name('Pg')) ?? page
    const moved = (kid: PDFObject): PDFObject => {
      const content = context.lookup(kid)
      if (content instanceof PDFNumber && its === page) return context.obj({ Type: 'MCR', Pg: page, Stm: form, MCID: content })
      if (content instanceof PDFDict && content.has(name('MCID')) && !content.has(name('Stm')) && (content.get(name('Pg')) ?? its) === page) {
        content.set(name('Stm'), form)
      }
      return kid
    }
    const kids = context.lookup(element.get(name('K')))
    if (kids instanceof PDFArray) kids.asArray().forEach((kid, at) => kids.set(at, moved(kid)))
    else if (kids) element.set(name('K'), moved(element.get(name('K'))!))
  }
}

/** Where a picture, which is one unit wide and high, goes: from points down from the top left to the page's own units. */
function matrix({ x, y, w, h, rotation }: Stamp, { view: [left, , , top], userUnit }: PageBox) {
  const [width, height] = [w / userUnit, h / userUnit]
  const [x0, y0] = [left + x / userUnit, top - (y + h) / userUnit]
  const [x1, y1] = [x0 + width, y0 + height]
  const turned = {
    0: [width, 0, 0, height, x0, y0],
    90: [0, -height, width, 0, x0, y1],
    180: [-width, 0, 0, -height, x1, y1],
    270: [0, height, -width, 0, x1, y0],
  }[rotation]
  return turned.map((value) => Number(value.toFixed(4))).join(' ')
}

// D16's, and Rendition, which plays media and can hold a script.
const ACTIONS: Record<string, Removed> = {
  JavaScript: 'scripts',
  Launch: 'actions',
  SubmitForm: 'actions',
  ImportData: 'actions',
  Rendition: 'media',
}
const ANNOTATIONS: Record<string, Removed> = {
  RichMedia: 'media',
  '3D': 'media',
  Screen: 'media',
  Movie: 'media',
  Sound: 'media',
  FileAttachment: 'files',
}

const TRIGGERED = new Set(
  'GoTo GoToR GoToE GoToDp Launch Thread URI Sound Movie Hide Named SubmitForm ResetForm ImportData JavaScript SetOCGState Rendition Trans GoTo3DView RichMediaExecute'.split(' '),
)
const FILE_KEYS = ['F', 'UF', 'DOS', 'Mac', 'Unix']

/**
 * Takes out everything that runs, plays or is attached, wherever it is in the file, and signatures a new copy breaks.
 * Entries are told by what they hold, not by their key alone, as a font may be called AA.
 */
function clean(doc: PDFDocument): Removed[] {
  const removed = new Set<Removed>()
  const { context, catalog } = doc
  const drop = (dict: PDFObject | undefined, key: string, what: Removed, holds: (value: PDFObject | undefined) => boolean = () => true) => {
    if (!(dict instanceof PDFDict) || !dict.has(name(key)) || !holds(context.lookup(dict.get(name(key))))) return
    dict.delete(name(key))
    removed.add(what)
  }
  const nameIn = (dict: PDFDict, key: string) => {
    const value = context.lookup(dict.get(name(key)))
    return value instanceof PDFName ? value.decodeText() : ''
  }
  const emptied = new Set<PDFObject>()
  const holdsActions = (value: PDFObject | undefined) =>
    value instanceof PDFDict &&
    value.values().some((entry) => {
      const action = context.lookup(entry)
      return action instanceof PDFDict && (emptied.has(action) || TRIGGERED.has(nameIn(action, 'S')))
    })
  // A stream for each platform, or a list of related ones.
  const holdsFiles = (value: PDFObject | undefined) =>
    value instanceof PDFDict &&
    FILE_KEYS.some((key) => {
      const file = context.lookup(value.get(name(key)))
      return file instanceof PDFStream || file instanceof PDFArray
    })
  const isSignature = (value: PDFObject | undefined) =>
    value instanceof PDFDict && (value.has(name('Contents')) || value.has(name('ByteRange')))

  const visit = (object: PDFObject | undefined) => {
    if (object instanceof PDFStream) return visit(object.dict)
    if (object instanceof PDFArray) {
      for (let at = object.size() - 1; at >= 0; at--) {
        const entry = context.lookup(object.get(at))
        const what = entry instanceof PDFDict && ANNOTATIONS[nameIn(entry, 'Subtype')]
        if (what) {
          object.remove(at)
          removed.add(what)
        } else if (object.get(at) === entry) visit(entry)
      }
      return
    }
    if (!(object instanceof PDFDict)) return
    drop(object, 'AA', 'actions', holdsActions)
    drop(object, 'EF', 'files', holdsFiles)
    drop(object, 'RF', 'files', holdsFiles)
    drop(object, 'V', 'signatures', isSignature) // whichever field above it says it is one
    const action = ACTIONS[nameIn(object, 'S')]
    if (action) {
      // Emptied where it is, as anything can point at it.
      for (const key of object.keys()) object.delete(key)
      emptied.add(object)
      removed.add(action)
    }
    for (const value of object.values()) visit(value) // what is in it directly; the rest is visited on its own
  }
  for (const [, object] of context.enumerateIndirectObjects()) visit(object)

  const names = context.lookup(catalog.get(name('Names')))
  drop(names, 'JavaScript', 'scripts')
  drop(names, 'EmbeddedFiles', 'files')
  drop(context.lookup(catalog.get(name('AcroForm'))), 'XFA', 'xfa')
  drop(catalog, 'Collection', 'files')
  drop(catalog, 'Perms', 'signatures')
  catalog.delete(name('NeedsRendering')) // only XFA's
  sweep(doc)
  return [...removed]
}

/** Deletes what nothing leads to any more, so what was taken out isn't still in the file. */
function sweep({ context }: PDFDocument) {
  const { Root, Info } = context.trailerInfo
  const kept = new Set<PDFObject>()
  const toVisit: (PDFObject | undefined)[] = [Root, Info]
  while (toVisit.length) {
    const object = toVisit.pop()
    if (!object || kept.has(object)) continue
    kept.add(object)
    if (object instanceof PDFRef) toVisit.push(context.lookup(object))
    else if (object instanceof PDFStream) toVisit.push(object.dict)
    else if (object instanceof PDFDict) toVisit.push(...object.values())
    else if (object instanceof PDFArray) for (const entry of object.asArray()) toVisit.push(entry)
  }
  for (const [ref] of context.enumerateIndirectObjects()) if (!kept.has(ref)) context.delete(ref)
}
