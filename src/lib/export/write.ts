import {
  PDFArray,
  PDFBool,
  PDFDict,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
  decodePDFRawStream,
  type PDFDocument,
  type PDFImage,
  type PDFObject,
  type PDFPage,
} from '@cantoo/pdf-lib'
import type { Rect, Rotation } from '../edit/geometry'
import { formOf, loadPdf, normalizePdf, SAVE, sweep } from '../sign/pdf'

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
  /** Makes it a form field, which other apps can change, instead of part of the page (D15). */
  field?: { called: string; /** In points. */ size: number; /** #rrggbb */ ink: string }
}

export interface Job {
  source: Uint8Array
  password?: string
  pages: readonly PageBox[]
  /** PNG files. */
  pictures: readonly Uint8Array[]
  /** In painting order. */
  stamps: readonly Stamp[]
  /** Leaves in the files attached to the source (D34). */
  keepFiles?: boolean
}

export interface Read {
  /** The one form that is shown and signed (D58), with no password. */
  pdf: Uint8Array
  /** Whether it carries a digital signature. */
  signed: boolean
  /** What the files attached to it are called, as text from outside: one for each that `keepFiles` would leave in. */
  files: string[]
  /** Whether its form has each reader draw the fields itself, from their text and not from the picture they have. */
  redraws: boolean
}

const MOST_PIXELS = 2 ** 26 // 67 megapixels: an A4 or US Legal page scanned at 600 dpi is under it

/** A picture in the PDF is too large to show (D41). */
export class PictureTooLarge extends Error {}

/** Reads a PDF as it will be shown. */
export async function readPdf(source: Uint8Array, password?: string): Promise<Read> {
  const pdf = await normalizePdf(source, password)
  const doc = await loadPdf(pdf)
  // Refused here, as pdf.js would leave it out without a word, and it would still be in the finished copy.
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFStream) || doc.context.lookup(object.dict.get(name('Subtype'))) !== name('Image')) continue
    const side = (...keys: string[]) =>
      Math.max(...keys.map((key) => {
        const value = doc.context.lookup(object.dict.get(name(key)))
        return value instanceof PDFNumber ? value.asNumber() : 0
      }))
    if (side('Width', 'W') * side('Height', 'H') > MOST_PIXELS) throw new PictureTooLarge()
  }
  const signed = clean(doc, true).has('signatures')
  return { pdf, signed, files: attachedTo(doc), redraws: redraws(doc) }
}

/** What the finished copy leaves out (D16, D21, D34, D58). `covered-files` are kept ones whose pin was where something was placed. */
export type Removed = 'scripts' | 'actions' | 'xfa' | 'media' | 'files' | 'signatures' | 'notes' | 'covered-files'

export interface Written {
  pdf: Uint8Array
  removed: Removed[]
}

type Covers = (what: Removed) => void

const name = PDFName.of

/** Builds the finished PDF from the source, which stays as it is: what was placed becomes part of the pages, or of its form. */
export async function writePdf({ source, password, pages, pictures, stamps, keepFiles }: Job): Promise<Written> {
  const doc = await loadPdf(await normalizePdf(source, password)) // as it was shown
  if (doc.getPageCount() !== pages.length) throw new Error('pdf-lib and pdf.js count different pages')
  const removed = clean(doc, keepFiles)
  const attached = keepFiles ? attachedTo(doc).length : 0
  const images = await Promise.all(pictures.map((png) => doc.embedPng(png)))
  let tags: Tagged | undefined
  const covers = (what: Removed) => void removed.add(what)
  let addField: ReturnType<typeof fieldsOf> | undefined
  doc.getPages().forEach((page, index) => {
    const own = inOrder(stamps.filter((stamp) => stamp.page === index))
    if (!own.length) return
    stampPage(page, pages[index], own, images, () => (tags ??= readTags(doc)), covers)
    for (const stamp of own) if (stamp.field) (addField ??= fieldsOf(doc))(page, stamp, stamp.field, pages[index], images[stamp.picture])
  })
  const pdf = await normalizePdf(await doc.save(SAVE))
  // A file whose pin went can still be in the list of the whole document.
  if (removed.has('covered-files') && attachedTo(await loadPdf(pdf)).length === attached) removed.delete('covered-files')
  return { pdf, removed: [...removed] }
}

/** Readers draw every field over the page, so one that something on the page covers has to be part of the page too. */
function inOrder(stamps: Stamp[]) {
  const onPage: Stamp[] = []
  return stamps.toReversed().map((stamp) => {
    const covered = onPage.some(({ x, y, w, h }) => x < stamp.x + stamp.w && stamp.x < x + w && y < stamp.y + stamp.h && stamp.y < y + h)
    const placed = covered ? { ...stamp, field: undefined } : stamp
    if (!placed.field) onPage.push(placed)
    return placed
  }).reverse()
}

/**
 * Puts the stamps on top of a page, apart from the form fields, whose places are only cleared. Its own content moves into
 * a form drawn first, with the resources it had: a form ends where its stream does and gives back the state it was given,
 * so nothing in it can move, swallow or change a stamp.
 * Annotations, which are drawn after the page, go under the stamps they would cover; `covers` is told of one that can't.
 */
function stampPage(page: PDFPage, box: PageBox, stamps: Stamp[], images: PDFImage[], tagged: () => Tagged, covers: Covers) {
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
  const under = takeUnder(page, stamps.map((stamp) => placeOf(stamp, box)), covers).map(({ ref, cm }, index) => {
    xObjects.set(name(`${id}u${index}`), ref)
    return `q ${cm} cm /${id}u${index} Do Q`
  })
  const drawn = stamps.filter(({ field }) => !field).map((stamp) => {
    xObjects.set(name(id + stamp.picture), images[stamp.picture].ref)
    return `/Span <</ActualText ${PDFHexString.fromText(stamp.says)}>> BDC q ${matrix(stamp.rotation, placeOf(stamp, box))} cm /${id}${stamp.picture} Do Q EMC`
  })
  node.set(name('Resources'), context.obj({ XObject: xObjects }))
  node.set(name('Contents'), context.register(context.stream([`/${id} Do`, ...under, ...drawn].join('\n'))))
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

type Corners = [x0: number, y0: number, x1: number, y1: number]

const cornersOf = ([a, b, c, d]: number[]): Corners => [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)]

const NOT_SHOWN = 1 | 2 | 32 // Invisible, Hidden, NoView
const IDENTITY = [1, 0, 0, 1, 0, 0]
const SHAPES = ['QuadPoints', 'InkList', 'Vertices', 'L', 'CL'] // what a reader draws without a picture, which can leave the Rect
const LEADERS = ['LL', 'LLE', 'LLO', 'CO'] // how far the parts of a measured line stand off it

function redraws({ context, catalog }: PDFDocument) {
  const form = context.lookup(catalog.get(name('AcroForm')))
  return form instanceof PDFDict && context.lookup(form.get(name('NeedAppearances'))) === PDFBool.True
}

/**
 * Takes off a page the annotations that would be drawn over what is placed, and says how to draw what they show as part
 * of the page instead. One without a picture of itself is drawn by each reader in its own way, so it is left out.
 */
function takeUnder({ node, doc }: PDFPage, places: Corners[], covers: Covers) {
  const { context, catalog } = doc
  const under: { ref: PDFRef; cm: string }[] = []
  const numbers = (dict: PDFDict, key: string, length: number) => {
    const array = context.lookup(dict.get(name(key)))
    const values = array instanceof PDFArray ? array.asArray().map((entry) => context.lookup(entry)) : []
    return values.length === length && values.every((value) => value instanceof PDFNumber) ? values.map((value) => value.asNumber()) : undefined
  }
  const form = context.lookup(catalog.get(name('AcroForm')))
  const redrawn = redraws(doc)
  /** Whether a form field without a picture of its own has something to show: a value, maybe from a field above it, or a box. */
  const isFilled = (field: PDFDict) => {
    const look = context.lookup(field.get(name('MK')))
    if (look instanceof PDFDict && ['BG', 'BC', 'CA'].some((key) => look.has(name(key)))) return true
    let from: PDFObject | undefined = field
    for (let depth = 0; from instanceof PDFDict && depth < 100; depth++) {
      const value = context.lookup(from.get(name('V')))
      if (value) return !['()', '<>', '/Off'].includes(String(value))
      from = context.lookup(from.get(name('Parent')))
    }
    return false
  }
  /** What pdf.js shows of it. */
  const shownOf = (annotation: PDFDict) => {
    const flags = context.lookup(annotation.get(name('F')))
    if (annotation.has(name('OC')) || (flags instanceof PDFNumber && flags.asNumber() & NOT_SHOWN)) return undefined
    const pictures = context.lookup(annotation.get(name('AP')))
    let normal = pictures instanceof PDFDict ? context.lookup(pictures.get(name('N'))) : undefined
    const state = context.lookup(annotation.get(name('AS')))
    if (normal instanceof PDFDict && state instanceof PDFName) normal = context.lookup(normal.get(state))
    return normal instanceof PDFStream ? normal : undefined
  }

  /** The whole of what it may draw on. Without a place it could be anywhere. */
  const extentOf = (annotation: PDFDict, rect: number[] | undefined): Corners => {
    if (!rect) return [-Infinity, -Infinity, Infinity, Infinity]
    let [x0, y0, x1, y1] = cornersOf(rect)
    if (String(annotation.get(name('Subtype'))) === '/Widget') return [x0, y0, x1, y1] // a field stays inside its own
    const seen = new Set<PDFObject>() // a list can hold itself
    const reach = (value: PDFObject | undefined) => {
      if (!(value instanceof PDFArray) || seen.has(value)) return
      seen.add(value)
      value.asArray().forEach((held, index) => {
        const entry = context.lookup(held)
        if (!(entry instanceof PDFNumber)) return reach(entry)
        const at = entry.asNumber()
        if (index % 2) [y0, y1] = [Math.min(y0, at), Math.max(y1, at)]
        else [x0, x1] = [Math.min(x0, at), Math.max(x1, at)]
      })
    }
    for (const key of SHAPES) reach(context.lookup(annotation.get(name(key))))
    if (shownOf(annotation)) return [x0, y0, x1, y1]
    // Without a picture it is an icon, or strokes whose corners, arrows and clouds reach many times their width.
    const sizes = (dict: PDFObject | undefined, key: string) => {
      const value = dict instanceof PDFDict ? context.lookup(dict.get(name(key))) : undefined
      const held = value instanceof PDFArray ? value.asArray().map((entry) => context.lookup(entry)) : [value]
      return held.flatMap((size) => (size instanceof PDFNumber ? [Math.abs(size.asNumber())] : []))
    }
    const width = Math.max(1, ...sizes(context.lookup(annotation.get(name('BS'))), 'W'), ...sizes(annotation, 'Border'))
    const spare = 24 + 12 * width + LEADERS.flatMap((key) => sizes(annotation, key)).reduce((sum, size) => sum + size, 0)
    return [x0 - spare, y0 - spare, x1 + spare, y1 + spare]
  }

  const taken = new Set<PDFObject>()
  const annotations = node.Annots()?.asArray() ?? []
  const left = annotations.flatMap((entry) => {
    const annotation = context.lookup(entry)
    if (!(annotation instanceof PDFDict)) return []
    const kind = String(annotation.get(name('Subtype')))
    const rect = numbers(annotation, 'Rect', 4)
    const [x0, y0, x1, y1] = extentOf(annotation, rect)
    if (!places.some((place) => x0 <= place[2] && x1 >= place[0] && y0 <= place[3] && y1 >= place[1])) return [entry]

    taken.add(annotation)
    // A reader draws the fields itself when the form asks for it, and their pictures may say something else.
    const shown = rect && !(redrawn && kind === '/Widget') ? shownOf(annotation) : undefined
    const ref = shown && context.getObjectRef(shown)
    const bbox = shown && numbers(shown.dict, 'BBox', 4)
    const cm = bbox && fit(cornersOf(bbox), numbers(shown.dict, 'Matrix', 6) ?? IDENTITY, cornersOf(rect!))
    if (kind === '/FileAttachment') covers('covered-files')
    if (ref && cm) {
      shown.dict.set(name('Type'), name('XObject'))
      shown.dict.set(name('Subtype'), name('Form'))
      const shared = kind === '/Widget' && form instanceof PDFDict && form.get(name('DR'))
      if (shared && !shown.dict.has(name('Resources'))) shown.dict.set(name('Resources'), shared)
      under.push({ ref, cm })
    } else if (kind === '/Widget' ? isFilled(annotation) : !['/Link', '/Popup', '/FileAttachment'].includes(kind)) covers('notes')
    if (kind !== '/Link') return []
    // Still a link, that shows nothing itself.
    const link = annotation.clone(context)
    for (const key of ['AP', 'BS']) link.delete(name(key))
    link.set(name('Border'), context.obj([0, 0, 0]))
    return [context.register(link)]
  })
  // The window of a note goes with it.
  const isLeft = (entry: PDFObject) => {
    const annotation = context.lookup(entry)
    const parent = annotation instanceof PDFDict && String(annotation.get(name('Subtype'))) === '/Popup' && context.lookup(annotation.get(name('Parent')))
    return !(parent && taken.has(parent))
  }
  if (annotations.length) node.set(name('Annots'), context.obj(left.filter(isLeft)))
  return under
}

/** The matrix that puts an annotation's picture in its rectangle (ISO 32000-1, 12.5.5), unless no number can say it. */
function fit([left, bottom, right, top]: Corners, [a, b, c, d, e, f]: number[], [x0, y0, x1, y1]: Corners) {
  const corners = [[left, bottom], [left, top], [right, bottom], [right, top]]
  const xs = corners.map(([x, y]) => a * x + c * y + e)
  const ys = corners.map(([x, y]) => b * x + d * y + f)
  const [minX, minY] = [Math.min(...xs), Math.min(...ys)]
  const [width, height] = [Math.max(...xs) - minX, Math.max(...ys) - minY]
  if (!width || !height) return `1 0 0 1 ${written([x0, y0])}`
  const [across, up] = [(x1 - x0) / width, (y1 - y0) / height]
  const values = [across, 0, 0, up, x0 - minX * across, y0 - minY * up]
  return values.every((value) => Math.abs(value) < 1e15) ? written(values) : undefined
}

// Never as 1e-7, which a PDF can't say.
const written = (values: number[]) => values.map((value) => value.toFixed(10).replace(/\.?0+$/, '')).join(' ')

/** Where a stamp goes: from points down from the top left to the page's own units. */
function placeOf({ x, y, w, h }: Stamp, { view: [left, , , top], userUnit }: PageBox): Corners {
  const [x0, y1] = [left + x / userUnit, top - y / userUnit]
  return [x0, y1 - h / userUnit, x0 + w / userUnit, y1]
}

/** Puts a picture, which is one unit wide and high, in its place. */
function matrix(rotation: Rotation, [x0, y0, x1, y1]: Corners) {
  const [width, height] = [x1 - x0, y1 - y0]
  const turned = {
    0: [width, 0, 0, height, x0, y0],
    90: [0, -height, width, 0, x0, y1],
    180: [-width, 0, 0, -height, x1, y1],
    270: [0, height, -width, 0, x1, y0],
  }[rotation]
  return written(turned)
}

/**
 * Gets the document's form ready for text fields, and gives what adds one (D15). It shows its picture, so it looks as
 * placed until another app changes the text, which that app then draws in Helvetica.
 */
function fieldsOf(doc: PDFDocument) {
  const { context } = doc
  const { dict, fields, newName } = formOf(doc)
  const dictIn = (from: PDFDict, key: string) => {
    const held = context.lookup(from.get(name(key)))
    if (held instanceof PDFDict) return held
    const made = context.obj({})
    from.set(name(key), made)
    return made
  }
  const font = `OpenInk${crypto.randomUUID()}` // not one the source has
  dictIn(dictIn(dict, 'DR'), 'Font').set(
    name(font),
    context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' }),
  )

  return ({ node, ref }: PDFPage, stamp: Stamp, { called, size, ink }: NonNullable<Stamp['field']>, box: PageBox, image: PDFImage) => {
    const place = placeOf(stamp, box)
    const [w, h] = [place[2] - place[0], place[3] - place[1]]
    const colour = [1, 3, 5].map((at) => parseInt(ink.slice(at, at + 2), 16) / 255)
    const picture = context.stream(`q ${matrix(stamp.rotation, [0, 0, w, h])} cm /Picture Do Q`, {
      Type: 'XObject',
      Subtype: 'Form',
      BBox: [0, 0, w, h],
      Resources: { XObject: { Picture: image.ref } },
    })
    const field = context.register(
      context.obj({
        Type: 'Annot',
        Subtype: 'Widget',
        FT: 'Tx',
        Ff: 0,
        T: PDFString.of(newName(`${called} `)),
        V: PDFHexString.fromText(stamp.says),
        DA: PDFString.of(`/${font} ${written([size / box.userUnit])} Tf ${written(colour)} rg`),
        Q: 0,
        Rect: [...place],
        F: 4, // printed
        P: ref,
        MK: { R: (360 - stamp.rotation) % 360 }, // counted the other way
        BS: { W: 0 },
        AP: { N: context.register(picture) },
      }),
    )
    fields.push(field)
    node.set(name('Annots'), context.obj([...(node.Annots()?.asArray() ?? []), field])) // a list of its own, as pages can share one
  }
}

// D16's, and Rendition, which plays media and can hold a script.
// Maps, as the file chooses the names that are looked up.
const ACTIONS = new Map<string, Removed>([
  ['JavaScript', 'scripts'],
  ['Launch', 'actions'],
  ['SubmitForm', 'actions'],
  ['ImportData', 'actions'],
  ['Rendition', 'media'],
])
const ANNOTATIONS = new Map<string, Removed>([
  ['RichMedia', 'media'],
  ['3D', 'media'],
  ['Screen', 'media'],
  ['Movie', 'media'],
  ['Sound', 'media'],
  ['FileAttachment', 'files'],
])

const TRIGGERED = new Set(
  'GoTo GoToR GoToE GoToDp Launch Thread URI Sound Movie Hide Named SubmitForm ResetForm ImportData JavaScript SetOCGState Rendition Trans GoTo3DView RichMediaExecute'.split(' '),
)
const FILE_KEYS = ['F', 'UF', 'DOS', 'Mac', 'Unix']

/** What the attached files that are left after `clean` are called: once for each file that something names. */
function attachedTo({ context }: PDFDocument) {
  const files: string[] = []
  const read = new Map<PDFObject, string>() // a million files can share one long name
  const nameOf = (text: PDFObject | undefined) => {
    if (!(text instanceof PDFString || text instanceof PDFHexString)) return ''
    let shown = read.get(text)
    if (shown === undefined) {
      const said = text.decodeText()
      // What doesn't show can make a name read as another. Two joiners are left, as Hindi and emoji need them.
      const letters = said.trim() ? [...said.replace(/(?![\u200c\u200d])\p{C}/gu, '\ufffd')] : []
      // No device takes a name longer than this.
      shown = letters.length > 255 ? `${letters.slice(0, 200).join('')}… (${letters.length} characters)` : letters.join('')
      read.set(text, shown)
    }
    return shown
  }
  const visit = (object: PDFObject | undefined) => {
    if (object instanceof PDFStream) return visit(object.dict)
    if (object instanceof PDFArray) return object.asArray().forEach(visit)
    if (!(object instanceof PDFDict)) return
    const held = new Set<PDFObject>()
    for (const key of ['EF', 'RF']) {
      const value = context.lookup(object.get(name(key)))
      if (!(value instanceof PDFDict)) continue
      for (const platform of FILE_KEYS) {
        const file = context.lookup(value.get(name(platform)))
        for (const one of file instanceof PDFArray ? file.asArray().map((entry) => context.lookup(entry)) : [file]) {
          if (one instanceof PDFStream) held.add(one)
        }
      }
    }
    if (held.size) {
      // It can have a name for each platform, and which one a reader saves it under is up to that reader.
      const names = new Set(['UF', ...FILE_KEYS].map((key) => nameOf(context.lookup(object.get(name(key))))).filter(Boolean))
      const [called = 'a file without a name', ...others] = names
      const shown = others.length ? `${called} (also named ${others.join(', ')})` : called
      held.forEach(() => files.push(shown))
    }
    object.values().forEach(visit)
  }
  for (const [, object] of context.enumerateIndirectObjects()) visit(object)
  return files
}

/**
 * Takes out everything that runs, plays or is attached, wherever it is in the file, and signatures a new copy breaks.
 * With `keepFiles` what is attached stays, but nothing that opens one in place of the pages.
 * Entries are told by what they hold, not by their key alone, as a font may be called AA.
 */
function clean(doc: PDFDocument, keepFiles = false): Set<Removed> {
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
        const what = entry instanceof PDFDict && ANNOTATIONS.get(nameIn(entry, 'Subtype'))
        if (what && !(keepFiles && what === 'files')) {
          object.remove(at)
          removed.add(what)
        } else if (object.get(at) === entry) visit(entry)
      }
      return
    }
    if (!(object instanceof PDFDict)) return
    drop(object, 'AA', 'actions', holdsActions)
    if (!keepFiles) {
      drop(object, 'EF', 'files', holdsFiles)
      drop(object, 'RF', 'files', holdsFiles)
    }
    drop(object, 'V', 'signatures', isSignature) // whichever field above it says it is one
    const does = nameIn(object, 'S')
    const action = keepFiles && does === 'GoToE' ? 'actions' : ACTIONS.get(does)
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
  if (!keepFiles) drop(names, 'EmbeddedFiles', 'files')
  drop(context.lookup(catalog.get(name('AcroForm'))), 'XFA', 'xfa')
  if (keepFiles) catalog.delete(name('Collection')) // it opens the files in place of the pages that were signed
  else drop(catalog, 'Collection', 'files')
  drop(catalog, 'Perms', 'signatures')
  catalog.delete(name('NeedsRendering')) // only XFA's
  sweep(doc)
  return removed
}

