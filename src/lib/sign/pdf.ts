import {
  ParseSpeeds,
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFInvalidObject,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFStream,
  PDFString,
  type PDFObject,
} from '@cantoo/pdf-lib'
import { createCms } from './cms'
import { mustHaveFit } from './room'

export interface SignPdfOptions {
  privateKey: CryptoKey
  /** DER certificates, the signer's first. */
  certificateChain: readonly Uint8Array[]
  /** 16 random bytes naming the signing session, kept whole in the signature (D22). */
  sessionId: Uint8Array
  signingTime: Date
  location?: string
  reason?: string
}

// A fixed-width /ByteRange slot: ten characters hold any offset below 10 GB.
const SLOT = '**********'
const BYTE_RANGE = `0 /${SLOT} /${SLOT} /${SLOT}`

// pdf-lib stops every 50 objects to let a page breathe, which takes minutes for a big file. This only runs in workers.
const LOAD = { updateMetadata: false, parseSpeed: ParseSpeeds.Fastest }
export const SAVE = { useObjectStreams: false, addDefaultPage: false, updateFieldAppearances: false, objectsPerTick: Infinity }

/** Without a password it still opens a PDF that only limits what may be done with it, as every reader does. */
export async function loadPdf(pdf: Uint8Array, password = '') {
  const doc = await PDFDocument.load(pdf, { ...LOAD, password })
  mustHaveFit()
  return doc
}

/**
 * pdf-lib's normal save of what it reads in `pdf` (D5): one copy of each object, found through an exact classic xref.
 * pdf-lib takes the last copy of an object in the file while pdf.js and qpdf follow the xref, so the app shows,
 * edits and signs only this form, and every reader then sees the same document (D58). It has no password. Throws when
 * something the document uses can't be read.
 */
export async function normalizePdf(pdf: Uint8Array, password?: string): Promise<Uint8Array> {
  // The first save can still differ from the next (its trailer /Size counts a dropped xref stream), so save until it holds still.
  let current = pdf
  for (let pass = 0; pass < 3; pass++) {
    const next = await saveAgain(current, pass ? undefined : password)
    if (sameBytes(next, current)) return current
    current = next
  }
  throw new Error('pdf-lib does not settle on one form of this PDF')
}

async function saveAgain(pdf: Uint8Array, password?: string): Promise<Uint8Array> {
  const doc = await loadPdf(pdf, password)
  sweep(doc)
  return doc.save(SAVE)
}

/** Deletes what nothing leads to, so what was taken out isn't still in the file. Throws at anything left that can't be read. */
export function sweep({ context }: PDFDocument) {
  const { Root, Info, ID } = context.trailerInfo
  const kept = new Set<PDFObject>()
  const toVisit: (PDFObject | undefined)[] = [Root, Info, ID]
  while (toVisit.length) {
    const object = toVisit.pop()
    if (!object || kept.has(object)) continue
    // pdf-lib would write it back as it came, unchecked, for another reader to make something of.
    if (object instanceof PDFInvalidObject) throw new Error('Part of this PDF cannot be read')
    kept.add(object)
    if (object instanceof PDFRef) toVisit.push(context.lookup(object))
    else if (object instanceof PDFStream) toVisit.push(object.dict)
    else if (object instanceof PDFDict) for (const value of object.values()) toVisit.push(value)
    else if (object instanceof PDFArray) for (const entry of object.asArray()) toVisit.push(entry)
  }
  for (const [ref] of context.enumerateIndirectObjects()) if (!kept.has(ref)) context.delete(ref)
}

/**
 * The document's form, made if it has none, and names for new fields that none of its own have. Read by hand, as pdf-lib
 * throws at a form that is broken in ways readers put up with.
 */
export function formOf({ context, catalog }: PDFDocument) {
  const [FORM, FIELDS] = [PDFName.of('AcroForm'), PDFName.of('Fields')]
  const held = context.lookup(catalog.get(FORM))
  const dict = held instanceof PDFDict ? held : context.obj({})
  if (dict !== held) catalog.set(FORM, context.register(dict))
  const listed = context.lookup(dict.get(FIELDS))
  const fields = listed instanceof PDFArray ? listed : context.obj([])
  if (fields !== listed) dict.set(FIELDS, fields)
  const taken = new Set(
    fields.asArray().map((entry) => {
      const field = context.lookup(entry)
      const called = field instanceof PDFDict && context.lookup(field.get(PDFName.of('T')))
      return called instanceof PDFString || called instanceof PDFHexString ? called.decodeText() : ''
    }),
  )
  const newName = (start: string) => {
    let n = 1
    while (taken.has(start + n)) n++
    taken.add(start + n)
    return start + n
  }
  return { dict, fields, newName }
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i])

/** Signs `pdf`, which must be a normalizePdf result, in one incremental update after its untouched bytes (D5, D28). */
export async function signPdf(pdf: Uint8Array, options: SignPdfOptions): Promise<Uint8Array> {
  if (options.sessionId.length !== 16) throw new Error('The session ID must be 16 bytes')
  if (options.certificateChain.length === 0) throw new Error('The certificate chain must start with the signer')
  if (!sameBytes(await saveAgain(pdf), pdf)) {
    throw new Error('Only a normalizePdf result can be signed: pdf.js and pdf-lib could read this PDF differently')
  }
  for (const room of [16 * 1024, 64 * 1024]) {
    const signed = await signWithRoom(pdf, options, room)
    if (signed) return signed
  }
  throw new Error('The signature does not fit in 64 KiB')
}

/** Returns undefined when the CMS needs more than `room` bytes. */
async function signWithRoom(pdf: Uint8Array, options: SignPdfOptions, room: number): Promise<Uint8Array | undefined> {
  const doc = await PDFDocument.load(pdf, { ...LOAD, forIncrementalUpdate: true })
  const { context } = doc
  const page = doc.getPage(0)
  const placeholder = '0'.repeat(room * 2)
  const sig = context.register(
    context.obj({
      Type: 'Sig',
      Filter: 'Adobe.PPKLite',
      SubFilter: 'ETSI.CAdES.detached',
      ByteRange: [0, SLOT, SLOT, SLOT],
      Contents: PDFHexString.of(placeholder),
      M: PDFString.fromDate(options.signingTime),
      Location: options.location === undefined ? undefined : PDFHexString.fromText(options.location),
      Reason: options.reason === undefined ? undefined : PDFHexString.fromText(options.reason),
      OpenInkSessionID: PDFHexString.of(hex(options.sessionId)),
    }),
  )
  const form = formOf(doc)
  const widget = context.register(
    context.obj({
      Type: 'Annot',
      Subtype: 'Widget',
      FT: 'Sig',
      T: PDFString.of(form.newName('Signature')),
      V: sig,
      Rect: [0, 0, 0, 0],
      F: 132,
      P: page.ref,
    }),
  )
  form.fields.push(widget)
  form.dict.set(PDFName.of('SigFlags'), PDFNumber.of(3))
  // Not page.node.addAnnot(): it also rewrites the page's content streams and resources.
  const annots = page.node.Annots()
  if (annots) annots.push(widget)
  else page.node.set(PDFName.of('Annots'), context.obj([widget]))

  const out = await doc.commit({ useObjectStreams: false, objectsPerTick: Infinity })

  const update = latin1(out.subarray(pdf.length))
  const byteRangeAt = pdf.length + indexOfOnce(update, BYTE_RANGE)
  const start = pdf.length + indexOfOnce(update, `<${placeholder}>`)
  const end = start + placeholder.length + 2
  out.set(ascii(`0 ${start} ${end} ${out.length - end}`.padEnd(BYTE_RANGE.length)), byteRangeAt)
  const covered = new Uint8Array(out.length - (end - start))
  covered.set(out.subarray(0, start))
  covered.set(out.subarray(end), start)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', covered))
  const cms = await createCms(digest, options.privateKey, options.certificateChain)
  if (cms.length > room) return undefined
  out.set(ascii(hex(cms)), start + 1)
  return out
}

function indexOfOnce(text: string, needle: string): number {
  const at = text.indexOf(needle)
  if (at < 0 || text.includes(needle, at + 1)) throw new Error('The signature placeholder must appear exactly once')
  return at
}

export const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
const ascii = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0))
const latin1 = (bytes: Uint8Array) => new TextDecoder('latin1').decode(bytes)
