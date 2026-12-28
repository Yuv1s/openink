import { deflateSync } from 'node:zlib'
import { PDFArray, PDFDict, PDFDocument, PDFName, type PDFObject, PDFRawStream, PDFRef, StandardFonts } from '@cantoo/pdf-lib'
import { describe, expect, it, vi } from 'vitest'
import { makeRequest } from '../src/lib/request/base'
import { judgeRequest } from '../src/lib/request/judge'
import type { FieldKind, Manifest } from '../src/lib/request/layer'
import { addTurn, type Filled, type Picture, type Turn } from '../src/lib/request/turn'
import { createSelfSignedCertificate } from '../src/lib/sign'
import { normalizePdf, SAVE } from '../src/lib/sign/pdf'
import { StrictPdf } from '../src/lib/sign/strict'

const N = PDFName.of
const KINDS: FieldKind[] = ['signature', 'text', 'checkbox']
const manifest: Manifest = {
  version: 1,
  id: '00112233445566778899aabbccddeeff',
  title: 'Trial',
  createdAt: '2026-12-28T00:00:00.000Z',
  sender: { name: 'Sender', email: 'sender@example.com' },
  people: [1, 2, 3].map((at) => ({ id: `p${at}`, name: `Person ${at}`, email: '' })),
  fields: [0, 1, 2].flatMap((who) =>
    KINDS.map((type, at) => ({ id: `f${who * 3 + at}`, personId: `p${who + 1}`, type, page: who % 2, rect: [50 + at * 120, 100 + who * 60, 150 + at * 120, 130 + who * 60] as [number, number, number, number], rotation: 0 as const, required: type === 'signature' })),
  ),
}
async function finished(first = 'Page one') {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  for (const text of [first, 'Page two']) doc.addPage([500, 500]).drawText(text, { x: 50, y: 400, size: 20, font })
  const link = doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 20, 20], Dest: [doc.getPage(1).ref, 'Fit'] })
  doc.getPage(0).node.set(N('Annots'), doc.context.obj([doc.context.register(link)]))
  return doc.save()
}

const picture = { width: 2, height: 1, colours: deflateSync(new Uint8Array(6)), solid: deflateSync(new Uint8Array(2).fill(255)) }
const { keyPair, certificate } = await createSelfSignedCertificate({ name: 'Person', email: 'person@example.com', keyType: 'p-256' })
const turnOf = (who: number, over: Partial<Turn> = {}): Turn => ({
  personId: `p${who + 1}`,
  at: new Date('2026-12-28T01:02:03Z'),
  consent: 'I agree.\nTo all of it.',
  filled: [{ id: `f${who * 3}`, text: `Person ${who + 1} – 署名`, picture }, { id: `f${who * 3 + 1}`, text: 'one\ntwo', picture }, { id: `f${who * 3 + 2}`, on: who === 0 }],
  ...over,
})
const sign = (pdf: Uint8Array, turn: Turn, request = manifest) => addTurn(pdf, request, turn, keyPair.privateKey, [certificate])
const sent = await makeRequest(await finished(), manifest)
const one = await sign(sent, turnOf(0))
const two = await sign(one, turnOf(1))
const three = await sign(two, turnOf(2, { filled: [turnOf(2).filled[0]] }))

const latin1 = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1')
const bytesOf = (text: string) => new Uint8Array(Buffer.from(text, 'latin1'))
const joined = (...parts: (Uint8Array | string)[]) => new Uint8Array(Buffer.concat(parts.map((part) => Buffer.from(typeof part === 'string' ? bytesOf(part) : part))))

it('accepts what OpenInk wrote, and reads who signed what and when', async () => {
  expect(await judgeRequest(await finished())).toBeUndefined()
  expect(await judgeRequest(new TextEncoder().encode('%PDF-1.7 that nobody can read'))).toBeUndefined()
  await expect(judgeRequest(sent.subarray(0, sent.length - 20))).rejects.toThrow() // it was a request
  expect(await judgeRequest(sent)).toEqual({ manifest, sent: sent.length, turns: [] })
  const said = (who: number, filled: Record<string, string | boolean>, end: number) => ({ personId: `p${who + 1}`, at: new Date('2026-12-28T01:02:03Z'), consent: 'I agree.\nTo all of it.', filled, end, signer: { name: 'Person', email: 'person@example.com' } })
  const [first, second, third] = [
    said(0, { f0: 'Person 1 – 署名', f1: 'one\ntwo', f2: true }, one.length),
    said(1, { f3: 'Person 2 – 署名', f4: 'one\ntwo', f5: false }, two.length),
    said(2, { f6: 'Person 3 – 署名' }, three.length),
  ]
  expect((await judgeRequest(one))?.turns).toEqual([first])
  expect((await judgeRequest(two))?.turns).toEqual([first, second])
  expect((await judgeRequest(three))?.turns).toEqual([first, second, third])
})

it('accepts a new request that is made from one that was signed', async () => {
  const again = { ...manifest, id: 'ff112233445566778899aabbccddeeff' }
  const made = await makeRequest(one, again)
  expect((await judgeRequest(made))?.manifest).toEqual(again)
  expect(latin1(one)).toContain(manifest.id)
  expect(latin1(made)).not.toContain(manifest.id) // nor anybody who was asked then
  expect((await judgeRequest(await sign(made, turnOf(0), again)))?.turns).toHaveLength(1)
})

it('refuses a request that nobody could sign, before anybody gets it', async () => {
  const doc = await PDFDocument.load(await finished())
  let deep: PDFObject = doc.context.obj([])
  for (let depth = 0; depth < 150; depth++) deep = doc.context.obj([deep])
  doc.getPage(0).node.set(N('PieceInfo'), deep)
  const made = await makeRequest(await doc.save(SAVE), manifest)
  await expect(sign(made, turnOf(0))).rejects.toThrow()
  await expect(judgeRequest(made)).rejects.toThrow()
})

it('takes a PDF that only mentions requests for what it is', async () => {
  const doc = await PDFDocument.load(await finished())
  doc.getPage(0).node.set(N('Contents'), doc.context.register(doc.context.stream('% /OpenInkRequest and /OpenInkRequest 1 of 2')))
  expect(await judgeRequest(await doc.save(SAVE))).toBeUndefined()
})

it('unpacks no more than a turn may hold, however little it packs into', { timeout: 60_000 }, async () => {
  const fields = [0, 1, 2, 3, 4].map((at) => ({ ...manifest.fields[1], id: `f${at}`, rect: [50, 50 + at * 40, 150, 80 + at * 40] as [number, number, number, number] }))
  const many = { ...manifest, people: manifest.people.slice(0, 1), fields }
  const [colours, solid] = [deflateSync(new Uint8Array(12_000_000)), deflateSync(new Uint8Array(4_000_000))]
  const filled = (count: number, height: number): Turn => turnOf(0, { filled: fields.slice(0, count).map(({ id }) => ({ id, text: 'x', picture: { width: 2000, height, colours, solid } })) })
  const base = await makeRequest(await finished(), many)
  expect((await judgeRequest(await sign(base, filled(4, 2000), many)))?.turns).toHaveLength(1)
  await expect(sign(base, filled(5, 2000), many)).rejects.toThrow()

  // The same from another program, which doesn't keep to it: only the first four are unpacked.
  const file = bytesOf(latin1(await sign(base, filled(5, 1000), many)).replaceAll('/Height 1000', '/Height 2000'))
  const unpacking = vi.spyOn(globalThis, 'DecompressionStream')
  try {
    await judgeRequest(base)
    const before = unpacking.mock.calls.length
    unpacking.mockClear()
    await expect(judgeRequest(file)).rejects.toThrow()
    expect(unpacking.mock.calls.length - before).toBe(8)
  } finally {
    unpacking.mockRestore()
  }
})

it('judges 100 pages with 10 turns in under 5 seconds', { timeout: 120_000 }, async () => {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  for (let page = 1; page <= 100; page++) {
    const sheet = doc.addPage([612, 792])
    for (let line = 0; line < 40; line++) sheet.drawText(`Page ${page}, line ${line}: what the parties agree on.`, { x: 50, y: 740 - line * 17, size: 11, font })
  }
  // A signature as large as the app makes them, that packs badly.
  const [width, height] = [600, 200]
  const noise = Uint8Array.from({ length: width * height * 3 }, (_, at) => (at * 2654435761) >>> 24)
  const drawn = { width, height, colours: deflateSync(noise), solid: deflateSync(noise.subarray(0, width * height)) }
  const large: Manifest = {
    ...manifest,
    people: Array.from({ length: 10 }, (_, at) => ({ id: `p${at + 1}`, name: `Person ${at + 1}`, email: '' })),
    fields: Array.from({ length: 100 }, (_, at) => ({ id: `f${at}`, personId: `p${(at % 10) + 1}`, type: 'signature', page: at, rect: [50, 20, 200, 50], rotation: 0, required: true })),
  }
  let file: Uint8Array = await makeRequest(await doc.save(), large)
  for (const [who, { id }] of large.people.entries()) {
    const filled = large.fields.filter(({ personId }) => personId === id).map((field) => ({ id: field.id, text: `Person ${who + 1}`, picture: drawn }))
    file = await sign(file, turnOf(who, { filled }), large)
  }
  const from = performance.now()
  const judged = await judgeRequest(file)
  const took = performance.now() - from
  expect(judged?.turns).toHaveLength(10)
  expect(took).toBeLessThan(5000)
})

// ---- One row for each forbidden change, each made alone to a file that is known to be good. ----

/** The base with something changed in it, saved again in the form that OpenInk keeps every PDF in. */
async function resaved(change: (doc: PDFDocument) => void) {
  const doc = await PDFDocument.load(sent, { updateMetadata: false })
  change(doc)
  return normalizePdf(await doc.save(SAVE))
}
const fieldIn = (doc: PDFDocument, id: string) => {
  const [ref, dict] = doc.context.enumerateIndirectObjects().find(([, object]) => object instanceof PDFDict && String(object.get(N('T'))).endsWith(`_${id})`))!
  return { ref, dict: dict as PDFDict }
}
const listOf = (doc: PDFDocument, page: number) => doc.getPage(page).node.lookup(N('Annots'), PDFArray)
const formIn = (doc: PDFDocument) => doc.catalog.lookup(N('AcroForm'), PDFDict)
const lookOf = (doc: PDFDocument, id: string) => fieldIn(doc, id).dict.lookup(N('AP'), PDFDict).get(N('N')) as PDFRef

const BASE: [string, (doc: PDFDocument) => void][] = [
  ['a field that is moved', (doc) => fieldIn(doc, 'f0').dict.set(N('Rect'), doc.context.obj([0, 0, 400, 400]))],
  ['a first value on a waiting field', (doc) => fieldIn(doc, 'f1').dict.set(N('V'), doc.context.obj('Yes'))],
  ['an action on a field', (doc) => fieldIn(doc, 'f1').dict.set(N('A'), doc.context.obj({ S: 'URI', URI: 'https://example.com' }))],
  ['a trigger on a field', (doc) => fieldIn(doc, 'f1').dict.set(N('AA'), doc.context.obj({ K: { S: 'JavaScript', JS: 'x' } }))],
  ['another key on a field', (doc) => fieldIn(doc, 'f1').dict.set(N('TU'), doc.context.obj('x'))],
  ['another flag on a field', (doc) => fieldIn(doc, 'f1').dict.set(N('F'), doc.context.obj(2))],
  ['a hidden layer on a field', (doc) => fieldIn(doc, 'f1').dict.set(N('OC'), doc.context.register(doc.context.obj({ Type: 'OCG', Name: 'x' })))],
  ['another waiting look', (doc) => doc.context.assign(lookOf(doc, 'f0'), doc.context.stream('0 g', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 9, 9] }))],
  ['another key on a waiting look', (doc) => (doc.context.lookup(lookOf(doc, 'f0')) as PDFRawStream).dict.set(N('Extra'), doc.context.obj(1))],
  ['two fields that share a look', (doc) => fieldIn(doc, 'f0').dict.lookup(N('AP'), PDFDict).set(N('N'), lookOf(doc, 'f3'))],
  ['a field on two pages', (doc) => listOf(doc, 1).push(fieldIn(doc, 'f0').ref)],
  ['a field that is on its page twice', (doc) => listOf(doc, 0).push(fieldIn(doc, 'f0').ref)],
  ['a field that is on the form\'s list twice', (doc) => formIn(doc).lookup(N('Fields'), PDFArray).push(fieldIn(doc, 'f0').ref)],
  ['a field that is not on its page', (doc) => listOf(doc, 0).remove(1)],
  ['a field given to somebody else', (doc) => fieldIn(doc, 'f0').dict.set(N('T'), doc.context.obj('openink_p2_f0'))],
  ['one field for two people', (doc) => formIn(doc).lookup(N('Fields'), PDFArray).set(3, fieldIn(doc, 'f0').ref)],
  ['a field on another page, in the manifest alone', (doc) => {
    const said = latin1((doc.catalog.lookup(N('OpenInkRequest')) as PDFRawStream).contents).replace('"page":0', '"page":1')
    doc.context.assign(doc.catalog.get(N('OpenInkRequest')) as PDFRef, doc.context.stream(said))
  }],
  ['another field than OpenInk\'s', (doc) => formIn(doc).lookup(N('Fields'), PDFArray).push(doc.context.register(doc.context.obj({ FT: 'Tx', T: 'other' })))],
  ['a place on a page that no list of fields has', (doc) => listOf(doc, 0).insert(0, doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: 'other', Rect: [0, 0, 9, 9] })))],
  ['something drawn over a field', (doc) => listOf(doc, 0).push(doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Square', Rect: [50, 100, 150, 130], IC: [1, 1, 1] })))],
  ['a calculation', (doc) => formIn(doc).set(N('CO'), doc.context.obj([fieldIn(doc, 'f0').ref]))],
  ['looks that a reader makes anew', (doc) => formIn(doc).set(N('NeedAppearances'), doc.context.obj(true))],
  ['another font in the form', (doc) => formIn(doc).set(N('DR'), doc.context.obj({ Font: {} }))],
  ['a field that something else leads to', (doc) => doc.catalog.set(N('StructTreeRoot'), doc.context.obj({ Type: 'StructTreeRoot', K: { Type: 'OBJR', Obj: fieldIn(doc, 'f0').ref } }))],
  ['a page that draws a field\'s look', (doc) => doc.getPage(0).node.set(N('Resources'), doc.context.obj({ XObject: { X: lookOf(doc, 'f0') } }))],
  ['a page that names what is not there yet', (doc) => doc.getPage(0).node.set(N('Resources'), doc.context.obj({ XObject: { X: PDFRef.of(doc.context.largestObjectNumber + 2) } }))],
  ['a script that runs when it opens', (doc) => doc.catalog.set(N('OpenAction'), doc.context.obj({ S: 'JavaScript', JS: 'x' }))],
  ['a script by name', (doc) => doc.catalog.set(N('Names'), doc.context.obj({ JavaScript: { Names: ['x', { S: 'JavaScript', JS: 'x' }] } }))],
  ['permissions of another signature', (doc) => doc.catalog.set(N('Perms'), doc.context.obj({ DocMDP: {} }))],
]

/** Adds a save as another program would: these objects, and a trailer that says what it is told to. */
async function updated(file: Uint8Array, objects: [number, string][], says: { root?: number; size?: number; free?: number } = {}) {
  const { trailer, sections } = await StrictPdf.open(file)
  let text = '\n'
  let index = ''
  for (const [num, body] of objects) {
    index += `${num} 1\n${String(file.length + text.length).padStart(10, '0')} 00000 n \n`
    text += `${num} 0 obj\n${body}\nendobj\n`
  }
  if (says.free) index += `${says.free} 1\n0000000000 00001 f \n`
  const root = says.root ?? (trailer.get('Root') as { num: number }).num
  const size = says.size ?? Math.max(trailer.get('Size') as number, ...objects.map(([num]) => num + 1))
  return joined(file, `${text}xref\n${index}trailer\n<</Size ${size}/Root ${root} 0 R/Prev ${sections[0].offset}>>\nstartxref\n${file.length + text.length}\n%%EOF\n`)
}
/** An object of a file as text, which is how the update of another program would have it. */
async function textIn(file: Uint8Array, find: (object: PDFObject) => boolean): Promise<[number, string]> {
  const doc = await PDFDocument.load(file, { updateMetadata: false })
  const [ref, object] = doc.context.enumerateIndirectObjects().find(([, held]) => find(held))!
  return [ref.objectNumber, String(object)]
}
const isField = (id: string) => (object: PDFObject) => object instanceof PDFDict && String(object.get(N('T'))).endsWith(`_${id})`)
const isType = (type: string) => (object: PDFObject) => object instanceof PDFDict && object.get(N('Type')) === N(type)
const replaced = (file: Uint8Array, was: string | RegExp, is: string, from = 0) => {
  const text = latin1(file)
  const next = text.slice(0, from) + text.slice(from).replace(was, is)
  expect(next).not.toBe(text)
  return bytesOf(next)
}
const other = { ...manifest, id: 'ff112233445566778899aabbccddeeff' }

const FILES: [string, () => Promise<Uint8Array> | Uint8Array][] = [
  ['another person\'s field', async () => {
    const [num, text] = await textIn(one, isField('f3'))
    expect(text).toContain('/Ff 1')
    return updated(one, [[num, text.replace('/Ff 1', '/Ff 1\n/V (Yes)')]])
  }],
  ['the value of who signed before', async () => {
    const [num, text] = await textIn(one, isField('f1'))
    return updated(one, [[num, text.replace(/\/V <[^>]*>/, '/V <FEFF0058>')]])
  }],
  ['a page that is replaced', async () => {
    const [num, text] = await textIn(one, isType('Page'))
    return updated(one, [[num, text.replace('500 500', '400 400')]])
  }],
  ['the same page, written once more', async () => updated(one, [await textIn(one, isType('Page'))])],
  ['another root', async () => {
    const [, text] = await textIn(one, isType('Catalog'))
    return updated(one, [[900, text]], { root: 900 })
  }],
  ['a later save that takes the request out', async () => {
    const [num, text] = await textIn(one, isType('Catalog'))
    expect(text).toContain('/OpenInkRequest')
    return updated(one, [[num, text.replace(/\/OpenInkRequest \d+ 0 R/, '')]])
  }],
  ['a later save that takes the request out, and leads to none before it', async () => {
    const [num, text] = await textIn(one, isType('Catalog'))
    const file = await updated(one, [[num, text.replace(/\/OpenInkRequest \d+ 0 R/, '')]])
    return replaced(file, /\/Prev \d+/, '', one.length)
  }],
  ['an object that is freed', async () => updated(one, [], { free: (await textIn(one, isField('f3')))[0] })],
  ['an empty save', () => updated(one, [])],
  ['an empty save before anybody signed', () => updated(sent, [])],
  ['an index that leads elsewhere', () => {
    const at = latin1(two).lastIndexOf('xref\n', latin1(two).lastIndexOf('startxref') - 1)
    return replaced(two, /(\d{10}) 00000 n \n(\d{10}) 00000 n /, '$2 00000 n \n$1 00000 n ', at)
  }],
  ['a second copy that no index names, in the base', async () => {
    const [num, text] = await textIn(sent, isField('f0'))
    const at = latin1(sent).indexOf('xref\n')
    const extra = `${num} 0 obj\n${text}\nendobj\n\n`
    return replaced(joined(sent.subarray(0, at), extra, sent.subarray(at)), /startxref\n\d+/, `startxref\n${at + extra.length}`)
  }],
  ['a second copy that no index names, in a turn', () => {
    const at = one.length
    return joined(two.subarray(0, at), '\n9 0 obj\n<<>>\nendobj\n', two.subarray(at))
  }],
  ['a byte after the end', () => joined(two, '\n')],
  ['a byte after the end of the base', () => joined(sent, '\n')],
  ['a turn cut short', () => two.subarray(0, two.length - 1)],
  ['a skipped person', async () => sign(sent, turnOf(1))],
  ['a repeated turn', () => joined(one, one.subarray(sent.length))],
  ['a turn from another request', async () => {
    const theirs = await makeRequest(await finished(), other)
    expect(theirs.length).toBe(sent.length)
    return joined(sent, (await sign(theirs, turnOf(0), other)).subarray(theirs.length))
  }],
  ['a turn on another copy', async () => {
    const copy = await makeRequest(await finished('Page 1ne'), manifest)
    expect(copy.length).toBe(sent.length)
    return joined(sent, (await sign(copy, turnOf(0))).subarray(copy.length))
  }],
  ['a field that is hidden, and another put in its place', async () => {
    const [num, text] = await textIn(one, isField('f1'))
    const [list, page] = await textIn(one, isType('Page'))
    const hidden = text.replace('/F 4', '/F 6')
    expect(hidden).not.toBe(text)
    return updated(one, [[num, hidden], [900, text.replace('_f1)', '_f9)')], [list, page.replace(/\/Annots \[/, '/Annots [ 900 0 R')]])
  }],
  ['a base that was changed after it was sent', () => replaced(one, '500 500', '500 400')],
  ['a consent that was changed', () => replaced(one, /(\/Consent <FEFF)0049/, '$10059')],
  ['a time that was changed', () => replaced(one, '/Time (D:2026', '/Time (D:2025')],
  ['a value that was changed', () => replaced(one, '/V <FEFF0050', '/V <FEFF0051')],
  ['room for the signature that holds more', () => replaced(one, /0>( \/M )/, '1>$1')],
  ['a signature in capitals', () => replaced(one, /\/Contents <3082[\da-f]*/, (latin1(one).match(/\/Contents <3082[\da-f]*/)![0]).replace(/[a-f]+$/, '').replace(/<.*/, (hex) => hex.toUpperCase()))],
  ['a picture that unpacks to more', () => sign(sent, turnOf(0, { filled: withPicture({ colours: deflateSync(new Uint8Array(7)) }) }))],
  ['a picture that unpacks to less', () => sign(sent, turnOf(0, { filled: withPicture({ solid: deflateSync(new Uint8Array(1)) }) }))],
  ['a picture that unpacks to far more', () => sign(sent, turnOf(0, { filled: withPicture({ colours: deflateSync(new Uint8Array(50_000_000)) }) }))],
  ['a picture with something after it', () => sign(sent, turnOf(0, { filled: withPicture({ colours: Buffer.concat([picture.colours, Buffer.from('x')]) }) }))],
  ['a picture that is not packed', () => sign(sent, turnOf(0, { filled: withPicture({ colours: new Uint8Array(6) }) }))],
  ['a swapped picture', () => {
    const at = latin1(one).indexOf(latin1(picture.solid), sent.length)
    return joined(one.subarray(0, at), deflateSync(new Uint8Array(2)), one.subarray(at + picture.solid.length))
  }],
]
const withPicture = (over: Partial<Picture>): Filled[] => [{ id: 'f0', text: 'Person 1', picture: { ...picture, ...over } }]

describe('never says that a request is as it should be after', () => {
  it('nothing: the same save without a change is accepted', async () => {
    expect(Buffer.compare(await resaved(() => {}), sent)).toBe(0)
    await expect(sign(sent, turnOf(0, { filled: withPicture({}) })).then(judgeRequest)).resolves.toBeDefined()
  })
  it.each(BASE)('%s', async (_, change) => {
    const file = await resaved(change)
    expect(Buffer.compare(file, sent)).not.toBe(0)
    await expect(judgeRequest(file)).rejects.toThrow()
  })
  // Saving it again would put these right, as it does with every PDF that is opened.
  it.each<[string, (doc: PDFDocument) => void]>([
    ['too few', (doc) => doc.catalog.Pages().set(N('Count'), doc.context.obj(1))],
    ['too many', (doc) => doc.catalog.Pages().set(N('Count'), doc.context.obj(3))],
    ['kept elsewhere', (doc) => doc.catalog.Pages().set(N('Count'), doc.context.register(doc.context.obj(2)))],
  ])('a count of pages that is %s', async (_, change) => {
    const doc = await PDFDocument.load(sent, { updateMetadata: false })
    change(doc)
    await expect(judgeRequest(await doc.save(SAVE))).rejects.toThrow()
  })
  it('other pages named at the start of the file', async () => {
    const doc = await PDFDocument.load(sent, { updateMetadata: false })
    const [[, first]] = doc.context.enumerateIndirectObjects()
    const saved = (length: number) => {
      for (const [key, value] of doc.context.obj({ Linearized: 1, L: length, H: [1, 1], O: doc.getPage(1).ref.objectNumber, E: 1, N: 2, T: 1 }).entries()) (first as PDFDict).set(key, value)
      return doc.save(SAVE)
    }
    const file = await saved((await saved(10_000)).length)
    expect(latin1(file.subarray(0, 400))).toContain('/Linearized 1')
    await expect(judgeRequest(file)).rejects.toThrow()
  })
  it.each(FILES)('%s', async (_, make) => {
    await expect(judgeRequest(await make())).rejects.toThrow()
  })
})

/** Numbers that look random, and are the same every time. */
function seeded(seed: number) {
  return (below: number) => {
    seed = (seed + 0x6d2b79f5) | 0
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below
  }
}

const CHANGES = Number(process.env.OPENINK_CHANGES ?? 1000)
it(`calls no file signed after any of ${CHANGES} changes of one byte`, { timeout: 1_800_000 }, async () => {
  const pick = seeded(20261228)
  // Every kind of object, the indexes and the trailers as often as each other, however many bytes they take.
  const places = [one, two, three].flatMap((file) => {
    const starts = [...latin1(file).matchAll(/\d+ 0 obj\n|xref\n|trailer\n|startxref\n/g)].map(({ index }) => index)
    return [0, ...starts].map((start, at, all) => ({ file, start, end: all[at + 1] ?? file.length }))
  })
  for (let change = 0; change < CHANGES; change++) {
    const { file, start, end } = places[pick(places.length)]
    const at = start + pick(end - start)
    const byte = pick(256)
    const kind = pick(3)
    if (kind === 0 && file[at] === byte) continue
    const changed = kind === 0 ? file.with(at, byte) : kind === 1 ? joined(file.subarray(0, at), Uint8Array.of(byte), file.subarray(at)) : joined(file.subarray(0, at), file.subarray(at + 1))
    const verdict = await judgeRequest(changed).catch(() => undefined)
    if (verdict?.turns.length) expect.fail(`change ${change}: kind ${kind} at ${at} of ${file.length}, byte ${byte}`)
  }
})
