import { type PDFContext, PDFArray, PDFDict, PDFHexString, type PDFDocument, PDFName, PDFNull, type PDFObject, PDFPageLeaf, PDFPageTree, PDFRef, PDFStream, PDFString } from '@cantoo/pdf-lib'
import { loadPdf, normalizePdf, SAVE } from '../sign/pdf'
import { type Dict, Name, Ref, Text, type Value } from '../sign/strict'
import { type Drawn, fieldOf, fontOf, formOf, type Manifest, sealOf, tickedLook, waitingLook } from './layer'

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

const FORM_KEYS = ['Fields', 'Kids', 'Parent', 'V', 'DV', 'RV', 'Opt', 'XFA'].map((key) => PDFName.of(key))
/**
 * What the document's own form is made of: its fields, their places on the pages, what those belong to and what they say.
 * Not their pictures, which are part of the pages by now, or the fonts.
 */
function ownForm(doc: PDFDocument): Set<PDFObject> {
  const { context, catalog } = doc
  const own = new Set<PDFObject>()
  const toVisit: (PDFObject | undefined)[] = [catalog.get(PDFName.of('AcroForm'))]
  for (const [, object] of context.enumerateIndirectObjects()) if (isPlace(object)) toVisit.push(object)
  for (const { node } of doc.getPages()) for (const entry of node.Annots()?.asArray() ?? []) if (isPlace(context.lookup(entry))) toVisit.push(entry)
  while (toVisit.length) {
    const object = context.lookup(toVisit.pop())
    if (!object || own.has(object) || object instanceof PDFPageLeaf || object instanceof PDFPageTree || object === catalog) continue
    if (object instanceof PDFArray) for (const one of object.asArray()) toVisit.push(one)
    else if (object instanceof PDFDict) toVisit.push(...FORM_KEYS.map((key) => object.get(key)))
    else if (!(object instanceof PDFString || object instanceof PDFHexString || object instanceof PDFStream)) continue
    own.add(object)
  }
  return own
}
const isPlace = (object: PDFObject | undefined) => object instanceof PDFDict && object.lookup(PDFName.of('Subtype')) === PDFName.of('Widget')

/** Makes a request from a finished document, whose own form goes: what it looks like must be part of its pages by now. */
export async function makeRequest(finished: Uint8Array, manifest: Manifest): Promise<Uint8Array> {
  const doc = await loadPdf(await normalizePdf(finished))
  const { context, catalog } = doc
  const [ANNOTS, FORM] = [PDFName.of('Annots'), PDFName.of('AcroForm')]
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
    const waiting = add(waitingLook(field))
    const looks = field.type === 'checkbox' ? { on: add(tickedLook(field)), off: waiting } : { look: waiting }
    place(field.page, fieldOf(field, refOf(field.page), looks))
  }
  for (const person of manifest.people) place(0, sealOf(person, refOf(0)))
  pages.forEach(({ node }, index) => (lists[index].length ? node.set(ANNOTS, context.obj(lists[index])) : node.delete(ANNOTS)))

  const form = add(formOf(fields, add(fontOf())))
  catalog.set(FORM, PDFRef.of(form.num, form.gen))
  catalog.set(PDFName.of('OpenInkRequest'), context.register(context.stream(new TextEncoder().encode(JSON.stringify(manifest)))))
  return normalizePdf(await doc.save(SAVE))
}
