import {
  PDFArray,
  PDFDict,
  PDFHexString,
  PDFName,
  PDFNull,
  PDFNumber,
  PDFObjectCopier,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
  decodePDFRawStream,
  type PDFContext,
  type PDFDocument,
  type PDFObject,
} from '@cantoo/pdf-lib'
import type { Rotation } from '../edit/geometry'
import { loadPdf, normalizePdf, sweep, SAVE } from '../sign/pdf'

/** A page of the document as it is put together: one of a source's, turned further, or an empty one, in points. */
export type Part = { turn: Rotation } & (
  | { /** 0-based, in the source. */ index: number; /** Which source, where it isn't the first. */ from?: number }
  | { width: number; height: number }
)

const name = PDFName.of
const INHERITED = ['Resources', 'MediaBox', 'CropBox', 'Rotate']

/**
 * Puts a document together from pages of `pdf`, a normalizePdf result, and gives another. The same pages always give the
 * same bytes, so what is shown is what is signed (D58). Nothing of a page that is left out is still in it (D68): when
 * that can't be made sure of it throws. With `bare`, what isn't on a page goes too, to put the pages in another document.
 */
export async function assemble(pdf: Uint8Array, parts: readonly Part[], bare = false): Promise<Uint8Array> {
  const doc = await loadPdf(pdf)
  const { context, catalog } = doc
  const all = doc.getPages()
  if (!bare && parts.every((part, at) => 'index' in part && part.index === at && !part.turn) && parts.length === all.length) return pdf

  const tree = context.nextRef()
  const turns = new Map(all.map(({ node }) => [node, ownTurn(context.lookup(node.getInheritableAttribute(name('Rotate'))))]))
  const kept = new Map<PDFDict, PDFRef>()
  const leaves = parts.map((part) => {
    if (!('index' in part)) {
      return context.register(context.obj({ Type: 'Page', Parent: tree, MediaBox: [0, 0, part.width, part.height], Rotate: part.turn, Resources: {} }))
    }
    const page = all[part.index]
    if (!page) throw new Error('A page the source has not got')
    const { node } = page
    if (!kept.has(node)) {
      for (const key of INHERITED) {
        const value = node.getInheritableAttribute(name(key))
        if (value) node.set(name(key), value)
      }
    }
    // A file can list one page twice, and each is turned by itself.
    const leaf = kept.has(node) ? node.clone(context) : node
    const ref = leaf === node ? page.ref : context.register(leaf)
    kept.set(leaf, ref)
    leaf.set(name('Rotate'), PDFNumber.of((turns.get(node)! + part.turn) % 360))
    leaf.set(name('Parent'), tree)
    return ref
  })
  context.assign(tree, context.obj({ Type: 'Pages', Kids: leaves, Count: leaves.length }))
  catalog.set(name('Pages'), tree)
  if (parts.length !== all.length || parts.some((part, at) => !('index' in part) || part.index !== at)) catalog.delete(name('PageLabels')) // by position

  const gone = all.filter(({ node }) => !kept.has(node))
  if (bare || gone.length) cutOut(doc, kept, new Set(gone.map(({ ref }) => ref)))
  return normalizePdf(await doc.save(SAVE))
}

/**
 * Puts pages of other documents into `base`, each in the place of an empty one. What they come from is a `bare` result, so
 * nothing but the pages and their layers comes with them.
 */
export function join(base: PDFDocument, added: readonly { doc: PDFDocument; /** 0-based, for each of its pages. */ places: readonly number[] }[]) {
  const { context, catalog } = base
  const tree = context.lookup(catalog.get(name('Pages')), PDFDict)
  const kids = tree.lookup(name('Kids'), PDFArray) // flat, as `assemble` made it
  for (const { doc, places } of added) {
    const copier = PDFObjectCopier.for(doc.context, context)
    doc.getPages().forEach(({ ref }, at) => {
      const copy = copier.copy(ref)
      context.lookup(copy, PDFDict).set(name('Parent'), catalog.get(name('Pages'))!)
      kids.set(places[at], copy)
    })
    joinLayers(doc, base, copier)
  }
}

/** Has the layers of the pages that were copied shown and hidden as they were. */
function joinLayers(from: PDFDocument, { context, catalog }: PDFDocument, copier: PDFObjectCopier) {
  const dictIn = (held: PDFDict, key: string) => {
    const value = held.context.lookup(held.get(name(key)))
    return value instanceof PDFDict ? value : undefined
  }
  const listIn = (held: PDFDict | undefined, key: string) => {
    const value = held && held.context.lookup(held.get(name(key)))
    return value instanceof PDFArray ? value.asArray() : []
  }
  const layers = dictIn(from.catalog, 'OCProperties')
  const listed = listIn(layers, 'OCGs')
  if (!layers || !listed.length) return
  const theirs = dictIn(layers, 'D')
  const ours = dictIn(catalog, 'OCProperties') ?? context.obj({})
  catalog.set(name('OCProperties'), ours)
  const shown = dictIn(ours, 'D') ?? context.obj({})
  ours.set(name('D'), shown)
  const add = (held: PDFDict, key: string, value: PDFObject) => held.set(name(key), context.obj([...listIn(held, key), value]))
  const startsOff = (held?: PDFDict) => held !== undefined && isNamed(held.context, held, 'BaseState', 'OFF')
  for (const layer of listed) {
    const copy = copier.copy(layer)
    add(ours, 'OCGs', copy)
    const isOff = listIn(theirs, 'OFF').includes(layer) || (startsOff(theirs) && !listIn(theirs, 'ON').includes(layer))
    if (isOff !== startsOff(shown)) add(shown, isOff ? 'OFF' : 'ON', copy)
  }
  for (const entry of listIn(theirs, 'AS')) add(shown, 'AS', copier.copy(entry)) // which ones only show on a screen, or in print
}

const ownTurn = (value: PDFObject | undefined) => {
  const turn = value instanceof PDFNumber ? value.asNumber() : 0
  return turn % 90 ? 0 : ((turn % 360) + 360) % 360
}

// What stays when a page is left out. Lists of what is known to be safe, as anything else could lead to that page or
// repeat what it said: tags, bookmarks, article threads, previews, what an editing app left for itself. The metadata too,
// as it can hold a picture of page 1.
// shortcut: the tags of the pages that stay go too, so a screen reader reads them in drawing order; cut the tree when someone needs it.
const CATALOG = 'Type Pages Version Extensions AcroForm OCProperties Lang ViewerPreferences PageLayout OutputIntents AF Names'.split(' ')
const PAGE = 'Type Parent MediaBox CropBox BleedBox TrimBox ArtBox Rotate Resources Contents Group Annots UserUnit Tabs AF'.split(' ')
const LINKS = ['GoTo', 'GoToR', 'URI', 'Named']
const LAYERS = ['BaseState', 'ON', 'OFF', 'AS', 'Locked', 'RBGroups', 'Intent']

const keep = (dict: PDFDict, keys: readonly string[]) => {
  for (const key of dict.keys()) if (!keys.includes(key.decodeText())) dict.delete(key)
}

/** Takes every trace of the `gone` pages out of the document. */
function cutOut(doc: PDFDocument, kept: ReadonlyMap<PDFDict, PDFRef>, gone: ReadonlySet<PDFRef>) {
  const { context, catalog } = doc
  const dictOf = (value: PDFObject | undefined) => {
    const held = context.lookup(value)
    return held instanceof PDFDict ? held : undefined
  }
  const listOf = (value: PDFObject | undefined) => {
    const held = context.lookup(value)
    return held instanceof PDFArray ? held.asArray() : []
  }
  // Nulled and not deleted: a number that is free is given to the next new object, and what pointed at the page would then point at that.
  const drop = (entry: PDFObject | undefined) => {
    if (entry instanceof PDFRef) context.assign(entry, PDFNull)
  }

  const places = destinations(context, catalog)
  const annotations = new Set<PDFDict>()
  for (const [page, ref] of kept) {
    keep(page, PAGE)
    for (const entry of listOf(page.get(name('Annots')))) {
      const annotation = dictOf(entry)
      if (!annotation || annotations.has(annotation)) continue
      annotations.add(annotation)
      annotation.set(name('P'), ref)
      const popup = dictOf(annotation.get(name('Popup')))
      popup?.set(name('P'), ref)
      for (const key of ['AA', 'StructParent']) annotation.delete(name(key))
      relink(context, annotation, places, gone)
    }
  }
  for (const ref of gone) {
    for (const entry of listOf(dictOf(ref)?.get(name('Annots')))) {
      const annotation = dictOf(entry)
      if (annotation && !annotations.has(annotation)) drop(entry)
    }
  }
  for (const ref of gone) drop(ref)

  // A field stays with the parts of it that are on a page.
  const seen = new Set<PDFObject>()
  const hasPart = (entry: PDFObject): boolean => {
    const field = dictOf(entry)
    if (!field) return false
    if (seen.has(field)) return annotations.has(field) || field.has(name('Kids'))
    seen.add(field)
    field.delete(name('AA'))
    const kids = listOf(field.get(name('Kids'))).filter(hasPart)
    if (kids.length) field.set(name('Kids'), context.obj(kids))
    else field.delete(name('Kids'))
    const stays = kids.length > 0 || annotations.has(field)
    if (!stays) drop(entry)
    return stays
  }
  const form = dictOf(catalog.get(name('AcroForm')))
  if (form) {
    form.set(name('Fields'), context.obj(listOf(form.get(name('Fields'))).filter(hasPart)))
    for (const key of ['CO', 'XFA']) form.delete(name(key))
  }
  // One that the form doesn't list is still reached from its parts.
  for (const annotation of annotations) {
    let top = annotation
    const above = new Set([top])
    for (let next = dictOf(top.get(name('Parent'))); next && !above.has(next); next = dictOf(top.get(name('Parent')))) {
      top = next
      above.add(top)
    }
    if (top !== annotation) hasPart(top)
  }
  if (![...annotations].some((annotation) => isNamed(context, annotation, 'Subtype', 'Widget'))) catalog.delete(name('AcroForm'))

  keep(catalog, CATALOG)
  const names = dictOf(catalog.get(name('Names')))
  if (names) keep(names, ['EmbeddedFiles'])
  sweep(doc)

  // Pages often share one list of everything they draw with, so each keeps only what it names itself.
  for (const [page] of kept) cutResources(context, page, contentOf(context, page))
  const byForm: Uint8Array[] = [] // what draws with the form's own: how its fields are written, and pictures without resources
  for (const [, object] of context.enumerateIndirectObjects()) {
    const dict = object instanceof PDFStream ? object.dict : object
    const written = dict instanceof PDFDict ? context.lookup(dict.get(name('DA'))) : undefined
    if (written instanceof PDFString || written instanceof PDFHexString) byForm.push(written.asBytes())
    if (object instanceof PDFStream) {
      for (const key of ['PieceInfo', 'StructParent', 'StructParents']) object.dict.delete(name(key))
      if (object.dict.has(name('Resources'))) cutResources(context, object.dict, decoded(object))
      else if (isNamed(context, object.dict, 'Subtype', 'Form')) byForm.push(decoded(object))
    } else if (object instanceof PDFDict && object.has(name('CharProcs')) && object.has(name('Resources'))) {
      cutResources(context, object, glyphsOf(context, object))
    }
  }
  if (form) {
    const written = context.lookup(form.get(name('DA')))
    if (written instanceof PDFString || written instanceof PDFHexString) byForm.push(written.asBytes())
    cutResources(context, form, joined(byForm), 'DR')
  }
  cutLayers(doc, kept)
  sweep(doc)

  // Whatever still says it is on one of those pages was missed above.
  for (const [, object] of context.enumerateIndirectObjects()) {
    const dict = object instanceof PDFStream ? object.dict : object
    if (!(dict instanceof PDFDict)) continue
    for (const key of ['P', 'Pg']) if (gone.has(dict.get(name(key)) as PDFRef)) throw new Error('Something of a page that is left out remains')
  }
}

/** What the names of places in the document stand for. */
function destinations(context: PDFContext, catalog: PDFDict) {
  const places = new Map<string, PDFObject>()
  const add = (called: PDFObject | undefined, value: PDFObject | undefined) => {
    const key = nameOf(called)
    const place = context.lookup(value)
    const list = place instanceof PDFDict ? context.lookup(place.get(name('D'))) : place
    if (key !== undefined && list instanceof PDFArray) places.set(key, list)
  }
  const old = context.lookup(catalog.get(name('Dests')))
  if (old instanceof PDFDict) for (const [key, value] of old.entries()) add(key, value)
  const names = context.lookup(catalog.get(name('Names')))
  const seen = new Set<PDFObject>()
  const toVisit = names instanceof PDFDict ? [context.lookup(names.get(name('Dests')))] : []
  while (toVisit.length) {
    const node = toVisit.pop()
    if (!(node instanceof PDFDict) || seen.has(node)) continue
    seen.add(node)
    const kids = context.lookup(node.get(name('Kids')))
    if (kids instanceof PDFArray) for (const kid of kids.asArray()) toVisit.push(context.lookup(kid))
    const pairs = context.lookup(node.get(name('Names')))
    if (pairs instanceof PDFArray) for (let at = 0; at + 1 < pairs.size(); at += 2) add(context.lookup(pairs.get(at)), pairs.get(at + 1))
  }
  return places
}

export const nameOf = (value: PDFObject | undefined) =>
  value instanceof PDFName || value instanceof PDFString || value instanceof PDFHexString ? value.decodeText() : undefined

/** Has a link say where it goes by the page itself, and takes off one to a page that is gone. */
function relink(context: PDFContext, annotation: PDFDict, places: ReadonlyMap<string, PDFObject>, gone: ReadonlySet<PDFRef>) {
  /** Undefined when it leads nowhere any more. */
  const placeOf = (value: PDFObject | undefined) => {
    const held = context.lookup(value)
    const place = held instanceof PDFArray ? held : places.get(nameOf(held) ?? '')
    const page = place instanceof PDFArray && place.size() ? place.get(0) : undefined
    return page && !gone.has(page as PDFRef) && !(page instanceof PDFDict) ? place : undefined
  }
  if (annotation.has(name('Dest'))) {
    const place = placeOf(annotation.get(name('Dest')))
    if (place) annotation.set(name('Dest'), place)
    else annotation.delete(name('Dest'))
  }
  for (const key of ['A', 'PA']) {
    const action = context.lookup(annotation.get(name(key)))
    if (!annotation.has(name(key))) continue
    const does = action instanceof PDFDict ? (nameOf(context.lookup(action.get(name('S')))) ?? '') : ''
    const place = does === 'GoTo' && action instanceof PDFDict ? placeOf(action.get(name('D'))) : undefined
    if (!(action instanceof PDFDict) || !LINKS.includes(does) || (does === 'GoTo' && !place)) {
      annotation.delete(name(key))
      continue
    }
    const link = action.clone(context) // another page's link can share it
    for (const other of ['Next', 'SD']) link.delete(name(other))
    if (place) link.set(name('D'), place)
    annotation.set(name(key), link)
  }
}

/** Leaves the layers that something on a page is in. */
function cutLayers({ context, catalog }: PDFDocument, kept: ReadonlyMap<PDFDict, PDFRef>) {
  const layers = context.lookup(catalog.get(name('OCProperties')))
  if (!(layers instanceof PDFDict)) return
  const reached = new Set<PDFObject>()
  const toVisit: (PDFObject | undefined)[] = [...kept.keys()].flatMap((page) => [page.get(name('Resources')), page.get(name('Annots'))])
  while (toVisit.length) {
    const object = toVisit.pop()
    if (!object || reached.has(object)) continue
    reached.add(object)
    if (object instanceof PDFRef) toVisit.push(context.lookup(object))
    else if (object instanceof PDFStream) toVisit.push(object.dict)
    else if (object instanceof PDFDict) toVisit.push(...object.values())
    else if (object instanceof PDFArray) toVisit.push(...object.asArray())
  }
  const listed = context.lookup(layers.get(name('OCGs')))
  const unused = new Set(listed instanceof PDFArray ? listed.asArray().filter((layer) => !reached.has(layer)) : [])
  keep(layers, ['OCGs', 'D'])
  const shown = context.lookup(layers.get(name('D')))
  if (shown instanceof PDFDict) keep(shown, LAYERS)
  const seen = new Set<PDFObject>()
  const cut = (object: PDFObject | undefined) => {
    if (!object || seen.has(object)) return
    seen.add(object)
    if (object instanceof PDFArray) {
      for (let at = object.size() - 1; at >= 0; at--) {
        if (unused.has(object.get(at))) object.remove(at)
        else if (!reached.has(object.get(at))) cut(context.lookup(object.get(at)))
      }
    } else if (object instanceof PDFDict) for (const value of object.values()) cut(context.lookup(value))
  }
  cut(layers)
  for (const layer of unused) if (layer instanceof PDFRef) context.assign(layer, PDFNull)
}

const KINDS = ['XObject', 'Pattern', 'Font', 'ExtGState', 'Shading', 'ColorSpace', 'Properties']
const DEFAULTS = ['DefaultGray', 'DefaultRGB', 'DefaultCMYK'] // used without being named

/** Gives what draws `content` resources of its own, with only what is named in it. */
function cutResources(context: PDFContext, holder: PDFDict, content: Uint8Array, key = 'Resources') {
  const resources = context.lookup(holder.get(name(key)))
  if (!(resources instanceof PDFDict)) return
  const kinds = KINDS.flatMap((kind) => {
    const held = context.lookup(resources.get(name(kind)))
    return held instanceof PDFDict ? [[kind, held] as const] : []
  })
  // What has no resources of its own draws with these.
  const named = new Set(DEFAULTS)
  const read = new Set<PDFObject>()
  const toRead = [content]
  while (toRead.length) {
    for (const found of namesIn(toRead.pop()!)) named.add(found)
    for (const [, held] of kinds) {
      for (const [called, value] of held.entries()) {
        if (!named.has(called.decodeText())) continue
        for (const used of [context.lookup(value), maskOf(context, value)]) {
          if (!used || read.has(used)) continue
          read.add(used)
          const dict = used instanceof PDFStream ? used.dict : used
          if (!(dict instanceof PDFDict)) continue
          if (dict.has(name('Resources'))) {
            // Written right here, so it isn't among the objects that are gone through for their own.
            if (!(value instanceof PDFRef) && dict.has(name('CharProcs'))) cutResources(context, dict, glyphsOf(context, dict))
            continue
          }
          if (dict.has(name('CharProcs'))) toRead.push(glyphsOf(context, dict))
          else if (used instanceof PDFStream && (isNamed(context, dict, 'Subtype', 'Form') || dict.has(name('PatternType')))) toRead.push(decoded(used))
        }
      }
    }
  }
  const own = context.obj({})
  for (const [kind, held] of kinds) {
    const left = context.obj({})
    for (const [called, value] of held.entries()) if (named.has(called.decodeText())) left.set(called, value)
    if (left.keys().length) own.set(name(kind), left)
  }
  holder.set(name(key), own)
}

const isNamed = (context: PDFContext, dict: PDFDict, key: string, value: string) => context.lookup(dict.get(name(key))) === name(value)

/** What a graphics state draws its soft mask with. */
function maskOf(context: PDFContext, state: PDFObject) {
  const held = context.lookup(state)
  const mask = held instanceof PDFDict ? context.lookup(held.get(name('SMask'))) : undefined
  return mask instanceof PDFDict ? context.lookup(mask.get(name('G'))) : undefined
}

/** Every name in a content stream, and maybe more: what looks like one in a text counts too. */
function namesIn(content: Uint8Array) {
  const text = new TextDecoder('latin1').decode(content)
  const plain = (_: string, hex: string) => String.fromCharCode(parseInt(hex, 16))
  return new Set(Array.from(text.matchAll(/\/([^\s\0()<>[\]{}/%]*)/g), ([, found]) => found.replace(/#([\da-f]{2})/gi, plain)))
}

export const decoded = (stream: PDFStream) => {
  if (!(stream instanceof PDFRawStream)) throw new Error('Part of this PDF cannot be read')
  return decodePDFRawStream(stream).decode()
}

const joined = (parts: readonly Uint8Array[]) => {
  const whole = new Uint8Array(parts.reduce((size, part) => size + part.length + 1, 0)).fill(10)
  let at = 0
  for (const part of parts) {
    whole.set(part, at)
    at += part.length + 1
  }
  return whole
}

/** How a font draws its letters, when that is with content of its own. */
function glyphsOf(context: PDFContext, font: PDFDict) {
  const glyphs = context.lookup(font.get(name('CharProcs')))
  const streams = glyphs instanceof PDFDict ? glyphs.values().map((glyph) => context.lookup(glyph)) : []
  return joined(streams.flatMap((stream) => (stream instanceof PDFStream ? [decoded(stream)] : [])))
}

/** A page's own content as one stream. */
export function contentOf(context: PDFContext, page: PDFDict) {
  const contents = context.lookup(page.get(name('Contents')))
  const streams = contents instanceof PDFArray ? contents.asArray().map((ref) => context.lookup(ref)) : [contents]
  return joined(streams.flatMap((stream) => (stream instanceof PDFStream ? [decoded(stream)] : [])))
}
