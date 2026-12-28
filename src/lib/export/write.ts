import {
  PDFArray,
  PDFBool,
  PDFDict,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFStream,
  PDFString,
  type PDFDocument,
  type PDFImage,
  type PDFObject,
  type PDFPage,
} from '@cantoo/pdf-lib'
import { placeOf, type Rect, type Rotation } from '../edit/geometry'
import { readable } from '../outside'
import { makeRequest } from '../request/base'
import type { Manifest } from '../request/layer'
import { formOf, hex, loadPdf, normalizePdf, SAVE, sweep } from '../sign/pdf'
import { makeRoom } from '../sign/room'
import { assemble, contentOf, decoded, join, type Part } from './assemble'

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
  /** What is under it shows through, as under a highlighter. */
  through?: boolean
  /** Makes it a form field, which other apps can change, instead of part of the page (D15). */
  field?: { called: string; /** In points. */ size: number; /** #rrggbb */ ink: string }
}

/** What was filled in at one place of a field of the form the document came with (D70). */
export interface Filled {
  /** What pdf.js calls the place. */
  id: string
  /** What the field holds now, or whether this checkbox or radio button is on. */
  value: string | boolean
  /** What it shows, for copying and for reading aloud. */
  says: string
  /** Which of the job's pictures shows it, unless the file has its own. */
  picture?: number
  rotation: Rotation
  /** Nobody changed it here, so what the file shows of it stays, and this is only for where the file has no picture to go by. */
  untouched?: boolean
}

/** A file the document is made from. */
export interface Source {
  pdf: Uint8Array
  password?: string
}

export interface Job {
  /** The first one gives everything that isn't on a page. */
  sources: readonly Source[]
  /** What the pages are, unless they are the first source's as they came. */
  parts?: readonly Part[]
  pages: readonly PageBox[]
  /** PNG files. */
  pictures: readonly Uint8Array[]
  /** In painting order. */
  stamps: readonly Stamp[]
  filled?: readonly Filled[]
  /** Makes what was filled in part of the page. Without it, it stays in the form. */
  flatten?: boolean
  /** Leaves in the files attached to the first source (D34). */
  keepFiles?: boolean
  /** Makes it a request for others to sign: all that its own form shows becomes part of the pages, and the form goes. */
  request?: Manifest
}

export interface Read {
  /** The one form that is shown and signed (D58), with no password. */
  pdf: Uint8Array
  /** What any finished copy leaves out, whatever is placed: not the attached files, which are a choice. */
  removes: Removed[]
  /** What the files attached to it are called, as text from outside: one for each that `keepFiles` would leave in. */
  files: string[]
  /** Whether its form has each reader draw the fields itself, from their text and not from the picture they have. */
  redraws: boolean
  form: FormPlaces
}

/** Where the document's own form is, and what pdf.js doesn't tell of it. */
export interface FormPlaces {
  /** The pages that have a part of it, 0-based, and whether one has Tab go along its rows or down its columns. */
  pages: { index: number; tabs?: 'rows' | 'columns' }[]
  /** Its checkboxes and radio buttons that have a picture, by what pdf.js calls each. */
  buttons: Map<string, ButtonPlace>
  /** What its fields are called for people. pdf.js misses it where a field with several places says it once. */
  tips: Map<string, string>
}

export interface ButtonPlace {
  /** The name of the state it is on in, which tells the buttons of a group apart also where two of them say the same. */
  on: string
  /** Whether it is on, where its picture says so. */
  ticked?: boolean
  /** Readers show the file's own picture of it when it is on. */
  pictured: boolean
}

const MOST_PIXELS = 2 ** 26 // 67 megapixels: an A4 or US Legal page scanned at 600 dpi is under it

/** A picture in the PDF is too large to show (D41). */
export class PictureTooLarge extends Error {}

/** A source needs a password, or another one. */
export class SourceLocked extends Error {
  /** Which one, 0-based. */
  readonly source: number

  constructor(source: number) {
    super()
    this.source = source
  }
}

/** Reads a document as it will be shown. */
export async function readPdf(sources: readonly Source[], parts?: readonly Part[]): Promise<Read> {
  const { pdf, doc, removed } = await putTogether(sources, parts, true)
  return { pdf, removes: [...removed], files: attachedTo(doc), redraws: redraws(doc), form: formIn(doc) }
}

/** The document as it is shown, in the one form that is signed, and read with everything taken out that a finished copy leaves out. */
async function putTogether(sources: readonly Source[], parts: readonly Part[] | undefined, keepFiles?: boolean) {
  makeRoom()
  const removed = new Set<Removed>() // from the whole of each source, also what only a page that was left out had
  const cleaned = (doc: PDFDocument, keepFiles?: boolean) => {
    for (const what of clean(doc, keepFiles)) removed.add(what)
    return doc
  }
  const read = async ({ pdf, password }: Source, at: number) => {
    const whole = await normalizePdf(pdf, password).catch((error: unknown) => {
      // pdf-lib has no class for them: none was given, or a wrong one.
      const locked = error instanceof Error && ['NEEDS PASSWORD', 'Password incorrect'].includes(error.message)
      throw locked ? new SourceLocked(at) : error
    })
    const doc = await loadPdf(whole)
    refuseLarge(doc)
    return { whole, doc: cleaned(doc, keepFiles && !at) }
  }

  const [first, ...others] = sources
  const base = await read(first, 0)
  if (!parts) return { pdf: base.whole, doc: base.doc, removed }
  const isFrom = (source: number) => (part: Part) => 'index' in part && (part.from ?? 0) === source
  let pdf = await assemble(base.whole, others.length ? parts.map((part) => (!('index' in part) || isFrom(0)(part) ? part : EMPTY)) : parts)
  if (others.length) {
    const added: Parameters<typeof join>[1][number][] = []
    for (const [n, source] of others.entries()) {
      const { whole } = await read(source, n + 1)
      const doc = cleaned(await loadPdf(await assemble(whole, parts.filter(isFrom(n + 1)), true)))
      // A name no file can hold its own of, and the same each time, so that what is shown is what is signed (D58).
      const id = `OpenInk${hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(whole))))}`
      drawFields(doc, id, (what) => removed.add(what))
      added.push({ doc, places: parts.flatMap((part, at) => (isFrom(n + 1)(part) ? [at] : [])) })
    }
    const doc = await loadPdf(pdf)
    join(doc, added)
    pdf = await normalizePdf(await doc.save(SAVE))
  }
  return { pdf, doc: cleaned(await loadPdf(pdf), keepFiles), removed }
}

const EMPTY: Part = { width: 1, height: 1, turn: 0 } // where another source's page will go

// Refused here, as pdf.js would leave it out without a word, and it would still be in the finished copy.
function refuseLarge({ context }: PDFDocument) {
  for (const [, object] of context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFStream) || context.lookup(object.dict.get(name('Subtype'))) !== name('Image')) continue
    const side = (...keys: string[]) =>
      Math.max(...keys.map((key) => {
        const value = context.lookup(object.dict.get(name(key)))
        return value instanceof PDFNumber ? value.asNumber() : 0
      }))
    if (side('Width', 'W') * side('Height', 'H') > MOST_PIXELS) throw new PictureTooLarge()
  }
}

const ANYWHERE = 1e6 // points

/**
 * Makes the fields of a document part of its pages, as its form can't go into another document's.
 * shortcut: what has no picture of itself, or isn't to be trusted to have the right one, is left out and told; have the page paint it, as it does what is filled in here, once people miss it.
 */
function drawFields(doc: PDFDocument, id: string, covers: Covers) {
  const isField = (kind: string) => kind === '/Widget'
  for (const page of doc.getPages()) {
    const annotations = page.node.Annots()?.asArray().map((entry) => doc.context.lookup(entry)) ?? []
    if (!annotations.some((entry) => entry instanceof PDFDict && isField(String(entry.get(name('Subtype')))))) continue
    stampPage(page, { view: [-ANYWHERE, -ANYWHERE, ANYWHERE, ANYWHERE], userUnit: 1 }, [], [], () => new Map(), covers, isField, new Map(), id)
  }
}

/** What the finished copy leaves out (D16, D21, D34, D58). `covered-files` are kept ones whose pin was where something was placed. */
export type Removed = 'scripts' | 'actions' | 'xfa' | 'media' | 'files' | 'signatures' | 'portfolio' | 'notes' | 'covered-files' | 'request'

export interface Written {
  pdf: Uint8Array
  removed: Removed[]
}

type Covers = (what: Removed) => void

const name = PDFName.of

/** Builds the finished PDF from its sources, which stay as they are: what was placed becomes part of the pages, or of its form. */
export async function writePdf({ sources, parts, pages, pictures, stamps, filled = [], flatten, keepFiles, request }: Job): Promise<Written> {
  const { doc, removed } = await putTogether(sources, parts, keepFiles) // as it was shown
  if (doc.getPageCount() !== pages.length) throw new Error('pdf-lib and pdf.js count different pages')
  const attached = keepFiles ? attachedTo(doc).length : 0
  const images = await Promise.all(pictures.map((png) => doc.embedPng(png)))
  let tags: Tagged | undefined
  const covers = (what: Removed) => void removed.add(what)
  let addField: ReturnType<typeof fieldsOf> | undefined
  const says = fillIn(doc, filled, images)
  const annotations = () => new Set(doc.getPages().flatMap(({ node }) => annotationsOf(node)).map((entry) => doc.context.lookup(entry)))
  const before = annotations()
  if (request && doc.getPages().some(({ node }, index) => annotationsOf(node).some((entry) => isLost(doc, doc.context.lookup(entry), says[index])))) {
    throw new Error('What a field shows cannot become part of its page')
  }
  doc.getPages().forEach((page, index) => {
    const placed = stamps.filter((stamp) => stamp.page === index)
    const own = inOrder(request ? placed.map((stamp) => ({ ...stamp, field: undefined })) : placed) // a request has no fields but its own
    const flat = flatten && says[index].size > 0
    if (!own.length && !flat && !request) return
    const covered = coveredBy(own.map((stamp) => placeOf(stamp, pages[index])))
    const goesUnder: GoesUnder = flat ? flattened(says[index], covered) : covered
    const allFields: GoesUnder = (kind, extent, annotation) => kind === '/Widget' || goesUnder(kind, extent, annotation)
    stampPage(page, pages[index], own, images, () => (tags ??= readTags(doc)), covers, request ? allFields : goesUnder, says[index])
    for (const stamp of own) if (stamp.field) (addField ??= fieldsOf(doc))(page, stamp, stamp.field, pages[index], images[stamp.picture])
  })
  const after = annotations()
  leaveForm(doc, new Set([...before].filter((annotation) => !after.has(annotation))))
  const pdf = await normalizePdf(await doc.save(SAVE))
  // A file whose pin went can still be in the list of the whole document.
  if (removed.has('covered-files') && attachedTo(await loadPdf(pdf)).length === attached) removed.delete('covered-files')
  return { pdf: request ? await makeRequest(pdf, request) : pdf, removed: [...removed] }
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
function stampPage(
  page: PDFPage,
  box: PageBox,
  stamps: Stamp[],
  images: PDFImage[],
  tagged: () => Tagged,
  covers: Covers,
  goesUnder: GoesUnder,
  says: Says,
  // Not a name the source could have used: a viewer that finds none in the form's resources may look in the page's.
  id = `OpenInk${crypto.randomUUID()}`,
) {
  const { node, doc } = page
  const { context } = doc
  const parents = context.lookup(node.get(name('StructParents')))
  const form = context.register(
    context.flateStream(contentOf(context, node), {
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
  const saying = (text: string, drawing: string) => `/Span <</ActualText ${PDFHexString.fromText(text)}>> BDC ${drawing} EMC`
  const under = takeUnder(page, goesUnder, covers, says).map(({ ref, cm, text }, index) => {
    xObjects.set(name(`${id}u${index}`), ref)
    const drawing = `q ${cm} cm /${id}u${index} Do Q`
    return text === undefined ? drawing : saying(text, drawing)
  })
  const drawn = stamps.filter(({ field }) => !field).map((stamp) => {
    xObjects.set(name(id + stamp.picture), images[stamp.picture].ref)
    return saying(stamp.says, `q ${stamp.through ? `/${id}m gs ` : ''}${matrix(stamp.rotation, placeOf(stamp, box))} cm /${id}${stamp.picture} Do Q`)
  })
  node.set(name('Resources'), context.obj({ XObject: xObjects, ExtGState: { [`${id}m`]: { Type: 'ExtGState', BM: 'Multiply' } } }))
  node.set(name('Contents'), context.register(context.stream([`/${id} Do`, ...under, ...drawn].join('\n'))))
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

function hasFlag(annotation: PDFDict, flag: number) {
  const flags = annotation.lookup(name('F'))
  return flags instanceof PDFNumber && (flags.asNumber() & flag) !== 0
}

const cornersOf = ([a, b, c, d]: number[]): Corners => [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)]

const HIDDEN = 2
const NOT_SHOWN = 1 | HIDDEN | 32 // Invisible, Hidden, NoView
const IDENTITY = [1, 0, 0, 1, 0, 0]
const SHAPES = ['QuadPoints', 'InkList', 'Vertices', 'L', 'CL'] // what a reader draws without a picture, which can leave the Rect
const LEADERS = ['LL', 'LLE', 'LLO', 'CO'] // how far the parts of a measured line stand off it

function redraws({ context, catalog }: PDFDocument) {
  const form = context.lookup(catalog.get(name('AcroForm')))
  return form instanceof PDFDict && context.lookup(form.get(name('NeedAppearances'))) === PDFBool.True
}

/** Whether an annotation is to be part of the page, by its kind and the whole of what it may draw on. */
type GoesUnder = (kind: string, extent: Corners, annotation: PDFDict) => boolean

/** What each place that was filled in says now. */
type Says = ReadonlyMap<PDFDict, string>

/** What would be drawn over what is placed. */
const coveredBy =
  (places: Corners[]): GoesUnder =>
  (_, [x0, y0, x1, y1]) =>
    places.some((place) => x0 <= place[2] && x1 >= place[0] && y0 <= place[3] && y1 >= place[1])

/** All that was filled in as well, and what would be drawn over it. A field that shows nothing stays, for someone else to fill in. */
function flattened(says: Says, covered: GoesUnder): GoesUnder {
  const over = coveredBy([...says.keys()].map(insideOf))
  return (kind, extent, annotation) =>
    says.has(annotation) || covered(kind, extent, annotation) || (over(kind, extent, annotation) && !(kind === '/Widget' && isBlank(annotation)))
}

/** The place of a field that was filled in, less a point all round, as the fields of a form often touch. */
function insideOf(widget: PDFDict): Corners {
  const [x0, y0, x1, y1] = cornersOf(numbersIn(widget, 'Rect', 4)!)
  return [x0 + 1, y0 + 1, x1 - 1, y1 - 1]
}

/** So many numbers under this key. */
function numbersIn(dict: PDFDict, key: string, length: number) {
  const array = dict.lookup(name(key))
  const values = array instanceof PDFArray ? array.asArray().map((entry) => dict.context.lookup(entry)) : []
  return values.length === length && values.every((value) => value instanceof PDFNumber) ? values.map((value) => value.asNumber()) : undefined
}

/** Whether a form field without a picture of its own has something to show: a value or a box. */
function isFilled(field: PDFDict) {
  const look = field.lookup(name('MK'))
  return (look instanceof PDFDict && ['BG', 'BC', 'CA'].some((key) => look.has(name(key)))) || hasValue(field)
}

/** A value of its own, or of a field above it. */
function hasValue(field: PDFDict) {
  let from: PDFObject | undefined = field
  for (let depth = 0; from instanceof PDFDict && depth < 100; depth++) {
    const value: PDFObject | undefined = from.lookup(name('V'))
    if (value) return !['()', '<>', '/Off'].includes(String(value))
    from = from.lookup(name('Parent'))
  }
  return false
}

/** Whether readers show what this field says, but there is no picture of it that can become part of the page. */
function isLost(doc: PDFDocument, field: PDFObject | undefined, says: Says) {
  if (!(field instanceof PDFDict) || field.lookup(name('Subtype')) !== name('Widget') || says.has(field)) return false
  if (field.has(name('OC')) || hasFlag(field, NOT_SHOWN) || field.lookup(name('AS')) === name('Off')) return false
  return hasValue(field) && (redraws(doc) || !pictureOf(field))
}

/** What pdf.js shows of an annotation. */
const shownOf = (annotation: PDFDict) => (annotation.has(name('OC')) || hasFlag(annotation, NOT_SHOWN) ? undefined : pictureOf(annotation))

/** The picture that an annotation has of itself, which may still be printed or shown elsewhere when pdf.js doesn't. */
function pictureOf(annotation: PDFDict) {
  const pictures = annotation.lookup(name('AP'))
  let normal = pictures instanceof PDFDict ? pictures.lookup(name('N')) : undefined
  const state = annotation.lookup(name('AS'))
  if (normal instanceof PDFDict && state instanceof PDFName) normal = normal.lookup(state)
  return normal instanceof PDFStream ? normal : undefined
}

/** Whether a form field is sure to show nothing. One with a blank picture and a value isn't: some readers draw the value. */
function isBlank(field: PDFDict) {
  if (isFilled(field)) return false
  const shown = hasFlag(field, HIDDEN) ? undefined : pictureOf(field)
  if (!shown) return true
  try {
    return /^(\s|\/Tx|BMC|EMC|BT|ET|q|Q)*$/.test(new TextDecoder().decode(decoded(shown)))
  } catch {
    return false
  }
}

/**
 * Takes annotations off a page, and says how to draw what they show as part of the page instead. One without a picture of itself is drawn by each reader in its own way, so it is left out.
 */
function takeUnder({ node, doc }: PDFPage, goesUnder: GoesUnder, covers: Covers, says: Says) {
  const { context, catalog } = doc
  const under: { ref: PDFRef; cm: string; text?: string }[] = []
  const form = context.lookup(catalog.get(name('AcroForm')))
  const redrawn = redraws(doc)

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
  const drawn: { extent: Corners; isField: boolean }[] = []
  /** Whether it would come out on top of one that was above it and is now part of the page. */
  const wasUnder = (kind: string, [x0, y0, x1, y1]: Corners, annotation: PDFDict) => {
    const isField = kind === '/Widget'
    const isOver = drawn.some(({ extent, ...above }) => {
      const spare = isField && above.isField ? 1 : 0 // the fields of a form often touch
      return x0 < extent[2] - spare && x1 > extent[0] + spare && y0 < extent[3] - spare && y1 > extent[1] + spare
    })
    // Those that show nothing can stay where they are. Of the flags only Hidden is sure: NoView still prints, and readers show most kinds that are Invisible.
    return isOver && kind !== '/Popup' && !hasFlag(annotation, HIDDEN) && !(kind === '/Link' && !pictureOf(annotation)) && !(isField && isBlank(annotation))
  }
  const annotations = node.Annots()?.asArray() ?? []
  // From the top one down, as one that goes takes those under it along.
  const left = annotations.toReversed().flatMap((entry) => {
    const annotation = context.lookup(entry)
    if (!(annotation instanceof PDFDict)) return []
    const kind = String(annotation.get(name('Subtype')))
    const rect = numbersIn(annotation, 'Rect', 4)
    const extent = extentOf(annotation, rect)
    if (!goesUnder(kind, extent, annotation) && !wasUnder(kind, extent, annotation)) return [entry]

    taken.add(annotation)
    // A reader draws the fields itself when the form asks for it, and their pictures may say something else.
    const text = says.get(annotation) // which has the right picture
    const shown = rect && !(redrawn && kind === '/Widget' && text === undefined) ? shownOf(annotation) : undefined
    const ref = shown && context.getObjectRef(shown)
    const cm = shown && placed(shown, rect)
    if (kind === '/FileAttachment') covers('covered-files')
    if (ref && cm) {
      shown.dict.set(name('Type'), name('XObject'))
      shown.dict.set(name('Subtype'), name('Form'))
      const shared = kind === '/Widget' && form instanceof PDFDict && form.get(name('DR'))
      if (shared && !shown.dict.has(name('Resources'))) shown.dict.set(name('Resources'), shared)
      under.push({ ref, cm, text })
      drawn.push({ extent, isField: kind === '/Widget' })
    } else if (text) throw new Error('What a field shows has no place on its page')
    else if (text !== undefined) return [] // turned off, which this form has no picture of
    else if (kind === '/Widget' ? !isBlank(annotation) : kind === '/Link' ? pictureOf(annotation) : !['/Popup', '/FileAttachment'].includes(kind)) covers('notes')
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
  if (annotations.length) node.set(name('Annots'), context.obj(left.filter(isLeft).reverse()))
  return under.reverse()
}

/** How to draw an annotation's picture where the annotation is, if that can be said. */
function placed(picture: PDFStream, rect: number[] | undefined) {
  const bbox = numbersIn(picture.dict, 'BBox', 4)
  return bbox && rect && fit(cornersOf(bbox), numbersIn(picture.dict, 'Matrix', 6) ?? IDENTITY, cornersOf(rect))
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

/** A picture as the look of a field in this place. */
function lookOf(image: PDFImage, rotation: Rotation, [x0, y0, x1, y1]: Corners) {
  const { context } = image.doc
  const [w, h] = [x1 - x0, y1 - y0]
  const look = context.stream(`q ${matrix(rotation, [0, 0, w, h])} cm /Picture Do Q`, {
    Type: 'XObject',
    Subtype: 'Form',
    BBox: [0, 0, w, h],
    Resources: { XObject: { Picture: image.ref } },
  })
  return context.register(look)
}

const OFF = name('Off')

/** What pdf.js calls an annotation. */
const idOf = ({ objectNumber, generationNumber }: PDFRef) => `${objectNumber}R${generationNumber || ''}`

const annotationsOf = (page: PDFDict) => {
  const list = page.lookup(name('Annots'))
  return list instanceof PDFArray ? list.asArray() : []
}

const ONS = new WeakMap<PDFDict, PDFName[]>() // as many buttons can share one long list

/** What a checkbox or radio button has pictures for, the state it is in, and the one in which it is on. */
function statesOf(button: PDFDict) {
  const pictures = button.lookup(name('AP'))
  const states = pictures instanceof PDFDict ? pictures.lookup(name('N')) : undefined
  const ons = states instanceof PDFDict ? (ONS.get(states) ?? states.keys().filter((key) => key !== OFF)) : []
  if (states instanceof PDFDict) ONS.set(states, ons)
  const now = button.lookup(name('AS'))
  const isOn = now instanceof PDFName && now !== OFF && (!ons.length || (states instanceof PDFDict && states.has(now)))
  return { states, ons, now, on: isOn ? now : (ons[0] ?? name('Yes')) }
}

/** What a widget or a field above it is called for people. */
function tipOf(widget: PDFDict, shown: ReturnType<typeof readOnce>) {
  let from: PDFObject | undefined = widget
  for (let depth = 0; from instanceof PDFDict && depth < 100; depth++) {
    const tip = shown(from.lookup(name('TU')))
    if (tip) return tip
    from = from.lookup(name('Parent'))
  }
}

const TABS = new Map<string, 'rows' | 'columns'>([['/R', 'rows'], ['/C', 'columns']])

function formIn(doc: PDFDocument): FormPlaces {
  const redrawn = redraws(doc)
  const shown = readOnce()
  const form: FormPlaces = { pages: [], buttons: new Map(), tips: new Map() }
  doc.getPages().forEach(({ node }, index) => {
    for (const entry of annotationsOf(node)) {
      const widget = doc.context.lookup(entry)
      if (!(widget instanceof PDFDict) || widget.lookup(name('Subtype')) !== name('Widget')) continue
      if (form.pages.at(-1)?.index !== index) form.pages.push({ index, tabs: TABS.get(String(node.lookup(name('Tabs')))) })
      if (!(entry instanceof PDFRef)) continue
      const tip = tipOf(widget, shown)
      if (tip) form.tips.set(idOf(entry), tip)
      const { states, ons, now, on } = statesOf(widget)
      if (!(states instanceof PDFDict && ons.length)) continue
      const hasPicture = (state: PDFObject | undefined) => !redrawn && state instanceof PDFName && states.lookup(state) instanceof PDFStream
      const picture = states.lookup(on)
      form.buttons.set(idOf(entry), {
        on: on.decodeText(),
        ticked: hasPicture(now) ? now === on : undefined,
        pictured: ons.length === 1 && hasPicture(on) && !!placed(picture as PDFStream, numbersIn(widget, 'Rect', 4)) && !widget.has(name('OC')),
      })
    }
  })
  return form
}

/** Fills in the document's form, and gives what that was on each page. */
function fillIn(doc: PDFDocument, filled: readonly Filled[], images: PDFImage[]): Says[] {
  const { context } = doc
  const byId = new Map(filled.map((one) => [one.id, one]))
  const [found, fields] = [new Set<string>(), new Set<PDFDict>()]
  const says = doc.getPages().map(({ node }) => {
    const those = new Map<PDFDict, string>()
    const painted = new Map<PDFObject, PDFDict>()
    const entries = annotationsOf(node)
    for (const entry of entries) {
      const one = entry instanceof PDFRef ? byId.get(idOf(entry)) : undefined
      if (!one) continue
      const { id, value, says: text, picture, rotation, untouched } = one
      const widget = context.lookup(entry, PDFDict)
      found.add(id)
      // Its value can be another than what it shows, which is all that the person saw.
      if (untouched && !isLost(doc, widget, new Map())) continue
      const rect = numbersIn(widget, 'Rect', 4)
      if (!rect) throw new Error('A field that was filled in has no place')
      const field = emptied(widget)
      const { states, on } = statesOf(widget)
      const state = typeof value === 'string' ? undefined : value ? on : OFF
      // The buttons of a group have one value, which the one that is on gives.
      if (value !== false || !fields.has(field)) field.set(name('V'), state ?? PDFHexString.fromText(String(value)))
      fields.add(field)
      if (state) widget.set(name('AS'), state)
      if (picture !== undefined) {
        const look = lookOf(images[picture], rotation, cornersOf(rect))
        const looks = context.obj({}) // which name what it can be
        for (const key of [OFF, on]) if (states instanceof PDFDict && states.has(key)) looks.set(key, states.get(key)!)
        if (state) looks.set(state, look)
        widget.set(name('AP'), context.obj({ N: state ? looks : look }))
        painted.set(entry, widget)
      }
      those.set(widget, text)
    }
    // Readers draw them in this order, and here these were shown over all the others. Tab follows it too, so it only changes for that.
    const over = coveredBy([...painted.values()].map(insideOf))
    const isHidden = entries.slice(entries.findIndex((entry) => painted.has(entry))).some((entry) => {
      const other = context.lookup(entry)
      const rect = other instanceof PDFDict && !painted.has(entry) && numbersIn(other, 'Rect', 4)
      return rect && over('', cornersOf(rect), other)
    })
    if (isHidden) node.set(name('Annots'), context.obj([...entries.filter((entry) => !painted.has(entry)), ...painted.keys()]))
    return those
  })
  if (found.size !== byId.size) throw new Error('A field that was filled in is not in the document')
  return says
}

/** The field a widget is a place of: the first with a name, from it up. What the widget says of its value itself goes. */
function emptied(widget: PDFDict) {
  widget.delete(name('OC')) // shown whatever the layers, as here
  const passed = new Set<PDFDict>()
  let field = widget
  for (;;) {
    for (const key of ['RV', 'I']) field.delete(name(key)) // the same value in other forms
    const above = field.lookup(name('Parent'))
    if (field.has(name('T')) || !(above instanceof PDFDict) || passed.has(above)) return field
    field.delete(name('V'))
    passed.add(field)
    field = above
  }
}

/** Takes fields that went off the pages out of the form, which would still tell what they held. */
function leaveForm({ context, catalog }: PDFDocument, gone: ReadonlySet<unknown>) {
  const form = catalog.lookup(name('AcroForm'))
  if (!gone.size || !(form instanceof PDFDict)) return
  const seen = new Set<PDFDict>()
  /** Whether that leaves any in a list that had some. */
  const leaves = (dict: PDFDict, key: string, depth = 0): boolean => {
    const list = dict.lookup(name(key))
    if (!(list instanceof PDFArray) || !list.size() || depth > 100) return true
    const left = list.asArray().filter((entry) => {
      const field = context.lookup(entry)
      if (!(field instanceof PDFDict) || gone.has(field)) return false
      if (seen.has(field)) return true
      seen.add(field)
      return leaves(field, 'Kids', depth + 1)
    })
    dict.set(name(key), context.obj(left))
    return left.length > 0
  }
  leaves(form, 'Fields')
  form.delete(name('CO')) // the order of sums, whose scripts went (D16)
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
    const colour = [1, 3, 5].map((at) => parseInt(ink.slice(at, at + 2), 16) / 255)
    const field = context.register(
      context.obj({
        Type: 'Annot',
        Subtype: 'Widget',
        FT: 'Tx',
        Ff: stamp.says.includes('\n') ? 1 << 12 : 0, // Multiline
        T: PDFString.of(newName(`${called} `)),
        V: PDFHexString.fromText(stamp.says),
        DA: PDFString.of(`/${font} ${written([size / box.userUnit])} Tf ${written(colour)} rg`),
        Q: 0,
        Rect: [...place],
        F: 4, // printed
        P: ref,
        MK: { R: (360 - stamp.rotation) % 360 }, // counted the other way
        BS: { W: 0 },
        AP: { N: lookOf(image, stamp.rotation, place) },
      }),
    )
    fields.push(field)
    node.set(name('Annots'), context.obj([...(node.Annots()?.asArray() ?? []), field])) // a list of its own, as pages can share one
  }
}

// D16's and D74's: all but those that lead somewhere, which are left for the reader to choose.
// Maps, as the file chooses the names that are looked up.
const ACTIONS = new Map<string, Removed>([
  ['JavaScript', 'scripts'],
  ['Launch', 'actions'],
  ['GoToE', 'actions'], // it opens an attached file in place of the pages
  ['SubmitForm', 'actions'],
  ['ImportData', 'actions'],
  ['ResetForm', 'actions'],
  ['Hide', 'actions'],
  ['SetOCGState', 'actions'],
  ['Rendition', 'media'], // it can hold a script too
  ['Sound', 'media'],
  ['Movie', 'media'],
  ['GoTo3DView', 'media'],
  ['RichMediaExecute', 'media'],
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

/** Reads names as they can be shown, each only once: a million files or fields can share one long name. */
function readOnce() {
  const read = new Map<PDFObject, string>()
  return (text: PDFObject | undefined) => {
    if (!(text instanceof PDFString || text instanceof PDFHexString)) return ''
    let shown = read.get(text)
    if (shown === undefined) {
      shown = readable(text.decodeText())
      read.set(text, shown)
    }
    return shown
  }
}

/** What the attached files that are left after `clean` are called: once for each file that something names. */
function attachedTo({ context }: PDFDocument) {
  const files: string[] = []
  const nameOf = readOnce()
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
export function clean(doc: PDFDocument, keepFiles = false): Set<Removed> {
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
    for (const value of object.values()) visit(value) // what is in it directly; the rest is visited on its own
    const does = nameIn(object, 'S')
    const action = ACTIONS.get(does)
    if (action) {
      // Emptied where it is, as anything can point at it.
      for (const key of object.keys()) object.delete(key)
      emptied.add(object)
      removed.add(action)
    }
  }
  for (const [, object] of context.enumerateIndirectObjects()) visit(object)

  // This one runs by itself, so it may only say where to start.
  const opens = context.lookup(catalog.get(name('OpenAction')))
  const isPlace = opens instanceof PDFArray || (opens instanceof PDFDict && nameIn(opens, 'S') === 'GoTo' && !opens.has(name('Next')))
  if (opens && !isPlace) {
    catalog.delete(name('OpenAction'))
    if (opens instanceof PDFDict && !emptied.has(opens)) removed.add('actions')
  }

  const names = context.lookup(catalog.get(name('Names')))
  drop(names, 'JavaScript', 'scripts')
  if (!keepFiles) drop(names, 'EmbeddedFiles', 'files')
  drop(context.lookup(catalog.get(name('AcroForm'))), 'XFA', 'xfa')
  drop(catalog, 'Collection', 'portfolio') // it opens the files in place of the pages that were signed
  drop(catalog, 'Perms', 'signatures')
  drop(catalog, 'OpenInkRequest', 'request') // it speaks of the file as it was
  catalog.delete(name('NeedsRendering')) // only XFA's
  sweep(doc)
  return removed
}

