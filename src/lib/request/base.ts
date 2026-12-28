import { type PDFContext, PDFArray, PDFDict, PDFHexString, type PDFDocument, PDFName, PDFNull, type PDFObject, type PDFPage, PDFPageLeaf, PDFRef, PDFStream, PDFString } from '@cantoo/pdf-lib'
import { loadPdf, normalizePdf, SAVE } from '../sign/pdf'
import { type Dict, Name, Ref, Text, type Value } from '../sign/strict'
import { type Drawn, fieldOf, fontOf, formOf, type Manifest, type RequestField, sealOf, tickedLook, waitingLook } from './layer'
import { writeManifest } from './manifest'

// The document as it is sent: one whole save, after which nothing is written again (D21).

/** A value of the request's layer as pdf-lib holds it. */
function held(context: PDFContext, value: Value): PDFObject {
  if (value instanceof Name) return PDFName.of(value.name)
  if (value instanceof Ref) return PDFRef.of(value.num, value.gen)
  if (value instanceof Text) return value.hex ? PDFHexString.of(value.raw) : PDFString.of(value.raw)
  if (Array.isArray(value)) return context.obj(value.map((one) => held(context, one)))
  if (value instanceof Map) return context.obj(Object.fromEntries(Array.from(value, ([key, one]) => [key, held(context, one)])))
  if (typeof value === 'number') return context.obj(value)
  return value === null ? PDFNull : context.obj(value)
}

/** Takes out what refers to objects that are not there: one that is added later could get that number, and show there. */
function dropDangling({ context }: PDFDocument) {
  const { trailerInfo } = context
  if (trailerInfo.Info && !context.lookup(trailerInfo.Info)) trailerInfo.Info = undefined
  const isGone = (value: PDFObject) => value instanceof PDFRef && !context.lookup(value)
  const toVisit = context.enumerateIndirectObjects().map(([, object]) => object)
  while (toVisit.length) {
    const object = toVisit.pop()
    if (object instanceof PDFArray) {
      for (const [at, one] of object.asArray().entries()) {
        if (isGone(one)) object.set(at, PDFNull)
        else toVisit.push(one)
      }
    } else {
      const dict = object instanceof PDFStream ? object.dict : object
      if (!(dict instanceof PDFDict)) continue
      for (const [key, one] of dict.entries()) {
        if (isGone(one)) dict.set(key, PDFNull)
        else toVisit.push(one)
      }
    }
  }
}

/** What the pages are and show, apart from the form's own places on them. */
function shownOn({ context, catalog }: PDFDocument, pages: PDFPage[]): Set<PDFObject> {
  const shown = new Set<PDFObject>()
  const toVisit: (PDFObject | undefined)[] = [catalog.get(PDFName.of('Pages')), catalog.get(PDFName.of('OCProperties'))]
  for (const { node } of pages) {
    for (const entry of node.Annots()?.asArray() ?? []) {
      const note = context.lookup(entry)
      if (note instanceof PDFDict && !isPlace(note)) toVisit.push(note.get(PDFName.of('AP')))
    }
  }
  while (toVisit.length) {
    const object = context.lookup(toVisit.pop())
    if (!object || shown.has(object) || isPlace(object)) continue
    shown.add(object)
    if (object instanceof PDFArray) for (const one of object.asArray()) toVisit.push(one)
    const dict = object instanceof PDFStream ? object.dict : object
    if (!(dict instanceof PDFDict)) continue
    for (const [key, one] of dict.entries()) if (!(dict instanceof PDFPageLeaf && key === PDFName.of('Annots'))) toVisit.push(one)
  }
  return shown
}

const FORM_KEYS = ['Fields', 'Kids', 'Parent', 'V', 'DV', 'RV', 'Opt', 'XFA'].map((key) => PDFName.of(key))
/**
 * What the document's own form is made of: its fields, their places on the pages, what those belong to and what they say.
 * Not their pictures, which are part of the pages by now, or the fonts, or anything else that a page shows.
 * Of a request, also its manifest: a new request says nothing about who was asked before.
 */
function ownForm(doc: PDFDocument): Set<PDFObject> {
  const { context, catalog } = doc
  const own = new Set<PDFObject>()
  const shown = shownOn(doc, doc.getPages())
  const toVisit: (PDFObject | undefined)[] = [catalog.get(PDFName.of('AcroForm')), catalog.get(PDFName.of('OpenInkRequest'))]
  for (const [, object] of context.enumerateIndirectObjects()) if (isPlace(object)) toVisit.push(object)
  for (const { node } of doc.getPages()) for (const entry of node.Annots()?.asArray() ?? []) if (isPlace(context.lookup(entry))) toVisit.push(entry)
  while (toVisit.length) {
    const object = context.lookup(toVisit.pop())
    if (!object || own.has(object) || shown.has(object) || object instanceof PDFPageLeaf || object === catalog) continue
    if (object instanceof PDFArray) for (const one of object.asArray()) toVisit.push(one)
    else if (object instanceof PDFDict) toVisit.push(...FORM_KEYS.map((key) => object.get(key)))
    else if (!(object instanceof PDFString || object instanceof PDFHexString || object instanceof PDFStream)) continue
    own.add(object)
  }
  return own
}
const isPlace = (object: PDFObject | undefined) => object instanceof PDFDict && object.lookup(PDFName.of('Subtype')) === PDFName.of('Widget')

/** Whether all of it shows: a page shows what its two boxes have in common. */
function isWhollyOn(page: PDFPage | undefined, [x0, y0, x1, y1]: RequestField['rect']) {
  return page && [page.getMediaBox(), page.getCropBox()].every(({ x, y, width, height }) => {
    const [left, right, bottom, top] = [Math.min(x, x + width), Math.max(x, x + width), Math.min(y, y + height), Math.max(y, y + height)]
    const spare = 0.001 // for the rounding
    return x0 >= left - spare && x1 <= right + spare && y0 >= bottom - spare && y1 <= top + spare
  })
}

/** Makes a request from a finished document, whose own form goes: what it looks like must be part of its pages by now. */
export async function makeRequest(finished: Uint8Array, manifest: Manifest): Promise<Uint8Array> {
  return withLayer(await loadPdf(await normalizePdf(finished)), manifest)
}

/** Puts the request's layer on a document, always in the same way: the objects that it is made of come last. */
export async function withLayer(doc: PDFDocument, manifest: Manifest): Promise<Uint8Array> {
  const said = writeManifest(manifest)
  dropDangling(doc)
  const { context, catalog } = doc
  const [ANNOTS, FORM, REQUEST] = ['Annots', 'AcroForm', 'OpenInkRequest'].map((key) => PDFName.of(key))
  const add = (object: Dict | Drawn) => {
    const ref = context.register(
      object instanceof Map
        ? held(context, object)
        : context.stream(object.bytes, Object.fromEntries(Array.from(object.dict, ([key, one]) => [key, held(context, one)]))),
    )
    return new Ref(ref.objectNumber, ref.generationNumber)
  }

  const pages = doc.getPages()
  const lists = pages.map(({ node }) => (node.Annots()?.asArray() ?? []).filter((entry) => !isPlace(context.lookup(entry))))
  // Something else can lead to a field, as a document's tags do, so it goes itself. Its number stays taken: a turn's new
  // object with that number would be where the field was.
  const own = ownForm(doc)
  for (const [ref, object] of context.enumerateIndirectObjects()) if (own.has(object)) context.assign(ref, PDFNull)
  const refOf = (index: number) => {
    const page = pages[index]
    if (!page) throw new Error('A field is on a page that is not there')
    return new Ref(page.ref.objectNumber, page.ref.generationNumber)
  }
  const fields: Ref[] = []
  const place = (index: number, field: Dict) => {
    const ref = add(field)
    fields.push(ref)
    lists[index].push(PDFRef.of(ref.num, ref.gen))
  }
  for (const field of manifest.fields) {
    if (!isWhollyOn(pages[field.page], field.rect)) throw new Error('A field is not wholly on a page')
    const waiting = add(waitingLook(field))
    const looks = field.type === 'checkbox' ? { on: add(tickedLook(field)), off: waiting } : { look: waiting }
    place(field.page, fieldOf(field, refOf(field.page), looks))
  }
  for (const person of manifest.people) place(0, sealOf(person, refOf(0)))
  pages.forEach(({ node }, index) => (lists[index].length ? node.set(ANNOTS, context.obj(lists[index])) : node.delete(ANNOTS)))

  const form = add(formOf(fields, add(fontOf())))
  for (const key of [FORM, REQUEST]) catalog.delete(key) // the new ones come last, whether or not there were any
  catalog.set(FORM, PDFRef.of(form.num, form.gen))
  catalog.set(REQUEST, context.register(context.stream(said)))
  return normalizePdf(await doc.save(SAVE))
}
