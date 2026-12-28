import { PDFName, PDFRef } from '@cantoo/pdf-lib'
import { clean } from '../export/write'
import { loadPdf } from '../sign/pdf'
import { sameBytes, verifyPdf } from '../sign/verify'
import { type Dict, isCount, isName, need, Ref, StrictPdf, Text, unpackTo, type Value } from '../sign/strict'
import { withLayer } from './base'
import { fieldName, type Manifest, type Person, sealName } from './layer'
import { manifestIn } from './manifest'
import { type Before, before, type Filled, MOST_PIXELS, MOST_PIXELS_IN_ALL, type Picture, ROOMS, seal, type Turn, writeTurn } from './turn'

// How a request is judged: OpenInk makes it again, the base from its manifest and each turn from the few plain things that
// it says, and it must come out as the same bytes. So there is no list of allowed changes to get around (D76).

export interface Judged {
  manifest: Manifest
  /** How many bytes were sent, before anybody signed. */
  sent: number
  /** The turns so far, in their order. `end` is where the file ended then. */
  turns: { personId: string; at: Date; consent: string; filled: Record<string, string | boolean>; end: number }[]
}

const MARK = new TextEncoder().encode('/OpenInkRequest ')
/** Whether a base with a request is in the file: its catalog names the manifest in plain bytes, which no later save takes away. */
function heldOne(bytes: Uint8Array) {
  for (let at = indexOf(bytes, MARK); at >= 0; at = indexOf(bytes, MARK, at + 1)) {
    if (/^\d+ 0 R/.test(String.fromCharCode(...bytes.subarray(at + MARK.length, at + MARK.length + 20)))) return true
  }
  return false
}

/** What a request in a file comes to, or nothing when the file holds none. Throws at anything that OpenInk wouldn't write. */
export async function judgeRequest(bytes: Uint8Array): Promise<Judged | undefined> {
  const wasOne = heldOne(bytes)
  const newest = await StrictPdf.open(bytes).catch((error: unknown) => {
    if (wasOne) throw error
    return undefined // some other PDF, which isn't read as strictly
  })
  if (!newest) return undefined
  const manifest = await manifestIn(newest)
  if (!manifest) {
    need(!wasOne) // a later save took it out
    return undefined
  }

  const offsets = newest.sections.map(({ offset }) => offset).reverse()
  const base = await remadeBase(bytes.subarray(0, endAfter(bytes, offsets[0])), manifest)
  let at = base.length
  need(sameBytes(bytes.subarray(0, at), base))

  const turns: Judged['turns'] = []
  for (const [index, offset] of offsets.slice(1).entries()) {
    const person: Person | undefined = manifest.people[index] // nobody is skipped, and nobody comes twice
    need(person)
    const from = await before(await StrictPdf.open(bytes.subarray(0, at)), manifest, person.id)
    const { turn, cms, room } = await turnIn(await StrictPdf.open(bytes, offset), from, manifest, person)
    const made = writeTurn(from, manifest, turn, room)
    seal(made, cms)
    const end = at + made.update.length
    need(sameBytes(bytes.subarray(at, end), made.update))
    at = end
    const filled = Object.fromEntries(turn.filled.map((one) => [one.id, 'on' in one ? one.on : one.text]))
    turns.push({ personId: person.id, at: turn.at, consent: turn.consent, filled, end })
  }
  need(at === bytes.length)
  if (!turns.length) await before(newest, manifest, manifest.people[0].id) // the first person can sign it

  if (turns.length) {
    const { signatures, problem } = await verifyPdf(bytes)
    need(!problem && signatures.length === turns.length)
    const states = new Set(signatures.map(({ covers }) => covers?.state))
    for (const { status, later, covers } of signatures) {
      const isLast = covers?.state === turns.length + 1
      need(covers?.of === turns.length + 1 && (isLast ? status === 'valid' : status === 'changed' && later === 'signed'))
    }
    need(turns.every((_, index) => states.has(index + 2))) // one for each, after the base
  }
  return { manifest, sent: base.length, turns }
}

/**
 * The document as it would be sent, made again from what a file has under the request's layer. The layer's objects come
 * last, as many as the manifest asks for. Anything else that leads to one of them leads nowhere once they are off, and
 * what a finished copy would leave out is taken out, so either shows as a difference.
 */
async function remadeBase(base: Uint8Array, manifest: Manifest) {
  const doc = await loadPdf(base)
  const { context, catalog } = doc
  const layer = manifest.people.length + manifest.fields.reduce((sum, { type }) => sum + (type === 'checkbox' ? 3 : 2), 0) + 3 // font, form, manifest
  const under = context.largestObjectNumber - layer
  need(under > 0)
  const isLayer = (ref: unknown) => ref instanceof PDFRef && ref.objectNumber > under
  for (const { node } of doc.getPages()) {
    const list = node.Annots()?.asArray()
    if (list) node.set(PDFName.of('Annots'), context.obj(list.filter((entry) => !isLayer(entry))))
  }
  for (const key of ['AcroForm', 'OpenInkRequest']) catalog.delete(PDFName.of(key))
  for (const [ref] of context.enumerateIndirectObjects()) if (isLayer(ref)) context.delete(ref)
  context.largestObjectNumber = under
  clean(doc, true) // files that the sender chose to keep are listed when it opens, as in any PDF
  return withLayer(doc, manifest)
}

function indexOf(bytes: Uint8Array, mark: Uint8Array, from = 0) {
  for (let at = bytes.indexOf(mark[0], from); at >= 0; at = bytes.indexOf(mark[0], at + 1)) if (mark.every((byte, i) => bytes[at + i] === byte)) return at
  return -1
}

const END = new TextEncoder().encode('%%EOF')
/** Where the save with this index ends. What a wrong end leads to can't be made again. */
function endAfter(bytes: Uint8Array, offset: number) {
  const at = indexOf(bytes, END, offset)
  return at < 0 ? bytes.length : at + END.length
}

/** The plain things that a turn says. Whatever else is in it shows once it is written again. */
async function turnIn(state: StrictPdf, from: Before, { fields }: Manifest, person: Person) {
  const { entries } = state.sections[0]
  let next = from.trailer.get('Size') as number // where a turn's new objects start, in the order writeTurn adds them
  const filled: Filled[] = []
  let pixels = MOST_PIXELS_IN_ALL
  for (const field of fields.filter(({ personId }) => personId === person.id)) {
    const { num } = from.fields.get(fieldName(field))!
    if (!entries.has(num)) continue
    const value = (await state.dict(new Ref(num, 0)))?.get('V')
    if (field.type === 'checkbox') {
      filled.push({ id: field.id, on: isName(value, 'Yes') })
      continue
    }
    const picture = await pictureAt(state, next, pixels)
    pixels -= picture.width * picture.height
    filled.push({ id: field.id, text: charactersOf(value), picture })
    next += 3 // how solid it is, its colours and its look
  }

  const place = await state.dict(new Ref(from.fields.get(sealName(person))!.num, 0))
  const signature = await state.dict(place?.get('V'))
  const said = (await state.find(signature?.get('OpenInkTurn'))).value
  const contents = signature?.get('Contents')
  need(said instanceof Map && contents instanceof Text && contents.hex && contents.raw.length % 2 === 0)
  const { cms, room } = cmsIn(contents.raw)
  return { turn: { personId: person.id, at: timeOf(said), consent: charactersOf(said.get('Consent')), filled } satisfies Turn, cms, room }
}

function charactersOf(value: Value | undefined) {
  need(value instanceof Text && value.hex && /^FEFF([\dA-F]{4})*$/.test(value.raw))
  return Array.from(value.raw.slice(4).matchAll(/.{4}/g), ([unit]) => String.fromCharCode(parseInt(unit, 16))).join('')
}

function timeOf(said: Dict) {
  const time = said.get('Time')
  const parts = time instanceof Text && !time.hex && /^D:(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z$/.exec(time.raw)
  need(parts)
  const at = new Date(`${parts[1]}-${parts[2]}-${parts[3]}T${parts[4]}:${parts[5]}:${parts[6]}Z`)
  need(!Number.isNaN(at.getTime()))
  return at
}

/** Its two runs of bytes, which unpack to exactly the pixels that it says it has. */
async function pictureAt(state: StrictPdf, num: number, most: number): Promise<Picture> {
  const [mask, picture] = [await state.find(new Ref(num, 0)), await state.find(new Ref(num + 1, 0))]
  need(picture.value instanceof Map && picture.stream && mask.stream)
  const [width, height] = [picture.value.get('Width'), picture.value.get('Height')]
  need(isCount(width) && isCount(height) && width * height > 0 && width * height <= Math.min(MOST_PIXELS, most))
  await unpackTo(picture.stream, width * height * 3)
  await unpackTo(mask.stream, width * height)
  return { width, height, colours: picture.stream, solid: mask.stream }
}

/** The signature, as long as it says it is itself. What is after it in its room must be nothing. */
function cmsIn(hex: string) {
  need(/^[\da-f]+$/.test(hex))
  const all = Uint8Array.from({ length: hex.length / 2 }, (_, at) => parseInt(hex.slice(at * 2, at * 2 + 2), 16))
  need(all[0] === 0x30 && (all[1] === 0x82 || all[1] === 0x83)) // over 255 bytes, as every signature with a certificate is
  const digits = all[1] - 0x80
  const length = 2 + digits + all.subarray(2, 2 + digits).reduce((sum, byte) => sum * 256 + byte, 0)
  need(length <= all.length && all.length === ROOMS.find((room) => length <= room))
  return { cms: all.subarray(0, length), room: all.length }
}
