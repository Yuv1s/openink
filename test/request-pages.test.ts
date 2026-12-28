import { deflateSync } from 'node:zlib'
import { decodePDFRawStream, degrees, PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNull, PDFNumber, PDFRawStream, PDFRef } from '@cantoo/pdf-lib'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { expect, it } from 'vitest'
import { type Paper, placeOf, type Rect, rectOf, turn as turned, upright } from '../src/lib/edit/geometry'
import { type PageBox, writePdf } from '../src/lib/export/write'
import { makeRequest } from '../src/lib/request/base'
import type { FieldKind, Manifest, RequestField } from '../src/lib/request/layer'
import { manifestIn, writeManifest } from '../src/lib/request/manifest'
import { holdsRequest } from '../src/lib/request/mark'
import { signTurn, type Signing } from '../src/lib/request/sign'
import { before, type Filled, type Picture, type Turn, writeTurn } from '../src/lib/request/turn'
import { createSelfSignedCertificate } from '../src/lib/sign'
import { StrictPdf, Text } from '../src/lib/sign/strict'

const KINDS: FieldKind[] = ['signature', 'initials', 'date', 'name', 'text', 'checkbox']
const N = PDFName.of
const latin1 = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1')
const load = (pdf: Uint8Array) => PDFDocument.load(pdf, { updateMetadata: false })
const open = (pdf: Uint8Array) => getDocument({ data: pdf.slice(), verbosity: 0 }).promise

const peopleOf = (count: number) => Array.from({ length: count }, (_, at) => ({ id: `p${at + 1}`, name: `Person ${at + 1}`, email: '' }))
const manifestOf = (count: number, fields: RequestField[]): Manifest => ({
  version: 1,
  id: 'ffeeddccbbaa99887766554433221100',
  title: 'Request',
  createdAt: '2026-12-28T00:00:00.000Z',
  sender: { name: 'Sender', email: 'sender@example.com' },
  people: peopleOf(count),
  fields,
})

/** Pages of every kind: upright, turned, showing only a part of themselves, and in larger units. */
async function pagesOf(change: (doc: PDFDocument) => void = () => {}) {
  const doc = await PDFDocument.create()
  for (const [rotation, crop, unit] of [[0, 0, 1], [90, 0, 1], [180, 30, 1], [270, 30, 1], [90, 30, 2.5], [0, 0, 10]]) {
    const page = doc.addPage([612 / unit, 792 / unit])
    page.setMediaBox(-20, 15, 612 / unit, 792 / unit)
    if (crop) page.setCropBox(-20 + crop / unit, 15 + (2 * crop) / unit, (612 - 2 * crop) / unit, (792 - 3 * crop) / unit)
    page.setRotation(degrees(rotation))
    if (unit !== 1) page.node.set(N('UserUnit'), doc.context.obj(unit))
  }
  change(doc)
  const pdf = await doc.save()
  const shown = await open(pdf)
  const boxes: PageBox[] = []
  const papers: Paper[] = []
  for (let n = 1; n <= shown.numPages; n++) {
    const page = await shown.getPage(n)
    const { width, height } = page.getViewport({ scale: 1 })
    boxes.push({ view: page.view, userUnit: page.userUnit })
    papers.push({ width, height, rotation: turned(page.rotate) })
  }
  return { pdf, boxes, papers }
}
type Pages = Awaited<ReturnType<typeof pagesOf>>

/** Where the sender put it, on the page as it is shown. */
const shownAt = (who: number, kind: number): Rect => ({ x: 20 + kind * 80, y: 20 + who * 50, w: kind === 5 ? 14 : 70, h: kind === 5 ? 14 : 30 })
const fieldAt = ({ boxes, papers }: Pages, page: number, who: number, kind: number): RequestField => ({
  id: `f${page * 6 + kind}`,
  personId: `p${who + 1}`,
  type: KINDS[kind],
  page,
  rect: placeOf(upright(shownAt(who, kind), papers[page]), boxes[page]).map((side) => Math.round(side * 1000) / 1000) as RequestField['rect'],
  rotation: papers[page].rotation,
  required: KINDS[kind] !== 'text' && KINDS[kind] !== 'checkbox',
})
const make = ({ pdf, boxes }: Pick<Pages, 'pdf' | 'boxes'>, request: Manifest) =>
  writePdf({ sources: [{ pdf }], pages: boxes, pictures: [], stamps: [], request }).then((written) => written.pdf)

const png = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'))
const pixels = { width: 4, height: 2, data: new Uint8ClampedArray(32).fill(200) }
const says = (field: RequestField) => `${field.type} ${field.personId} – 署名`
const signing = (manifest: Manifest, personId: string): Signing['turn'] => ({
  personId,
  at: new Date('2026-12-28T01:02:03Z'),
  consent: 'I agree.',
  filled: manifest.fields.filter((field) => field.personId === personId).map((field) => (field.type === 'checkbox' ? { id: field.id, on: true } : { id: field.id, text: says(field), pixels })),
})
const { keyPair, certificate } = await createSelfSignedCertificate({ name: 'Person', email: 'person@example.com', keyType: 'p-256' })
const sign = (pdf: Uint8Array, turn: Signing['turn']) => signTurn({ pdf, turn, privateKey: keyPair.privateKey, certificateChain: [certificate] }).then((signed) => signed.pdf)

it.each([1, 2, 10])('works for %i people on turned, cropped and scaled pages', { timeout: 60_000 }, async (count) => {
  const pages = await pagesOf()
  const fields = pages.boxes.flatMap((_, page) => Array.from({ length: count }, (_, who) => KINDS.map((_, kind) => fieldAt(pages, page, who, kind))).flat())
  const manifest = manifestOf(count, fields.map((field, at) => ({ ...field, id: `f${at}` })))
  const sent = await make(pages, manifest)
  expect(await manifestIn(await StrictPdf.open(sent))).toEqual(manifest)

  let file = sent
  for (const { id } of manifest.people) {
    const signed = await sign(file, signing(manifest, id))
    expect(Buffer.compare(signed.subarray(0, file.length), file)).toBe(0)
    file = signed
  }

  const wanted = Object.fromEntries(manifest.fields.map((field) => [`openink_${field.personId}_${field.id}`, field.type === 'checkbox' ? 'Yes' : says(field)]))
  // pdf.js, and that each is where the sender put it and stands upright.
  const doc = await load(file)
  const shown = await open(file)
  const values: Record<string, unknown> = {}
  for (const [page, { width }] of pages.papers.entries()) {
    const viewed = await shown.getPage(page + 1)
    const { transform: [a, b, c, d, e, f], width: seen } = viewed.getViewport({ scale: 1 })
    expect(seen).toBeCloseTo(width)
    for (const { fieldName, fieldValue, fieldType, rect } of await viewed.getAnnotations()) {
      if (fieldType === 'Sig') continue
      values[fieldName] = fieldValue
      const at = manifest.fields.findIndex(({ id }) => fieldName.endsWith(`_${id}`))
      const [xs, ys] = [[rect[0], rect[2]], [rect[1], rect[3]]]
      const corners = xs.map((x, i) => [a * x + c * ys[i] + e, b * x + d * ys[i] + f])
      const { x, y, w, h } = shownAt(Number(manifest.fields[at].personId.slice(1)) - 1, at % 6)
      const found = [Math.min(corners[0][0], corners[1][0]), Math.min(corners[0][1], corners[1][1]), Math.abs(corners[0][0] - corners[1][0]), Math.abs(corners[0][1] - corners[1][1])]
      for (const [i, side] of [x, y, w, h].entries()) expect(Math.abs(found[i] - side)).toBeLessThan(0.02)
      const picture = doc.getForm().getFieldMaybe(fieldName)!.acroField.dict.lookup(N('AP'), PDFDict).lookup(N('N'))
      const look = picture instanceof PDFDict ? picture.lookup(N('Yes')) : picture
      const [ma, mb] = (look as PDFRawStream).dict.lookup(N('Matrix'), PDFArray).asArray().map((one) => (one as PDFNumber).asNumber())
      const [right, down] = [a * ma + c * mb, b * ma + d * mb]
      expect(right).toBeGreaterThan(0)
      expect(down).toBeCloseTo(0)
    }
  }
  expect(values).toEqual(wanted)

  const form = doc.getForm()
  expect(Object.fromEntries(Object.entries(wanted).map(([name, value]) => [name, value === 'Yes' ? form.getCheckBox(name).isChecked() && 'Yes' : form.getTextField(name).getText()]))).toEqual(wanted)

  const strict = await StrictPdf.open(file)
  const listed = (await strict.dict((await strict.dict(strict.trailer.get('Root')))!.get('AcroForm')))!.get('Fields') as never[]
  const read: Record<string, string> = {}
  for (const ref of listed) {
    const held = (await strict.dict(ref))!
    const value = held.get('V')
    if (value instanceof Text) read[(held.get('T') as Text).raw] = Buffer.from(value.raw.slice(4), 'hex').swap16().toString('utf16le')
    else if (!(held.get('T') as Text).raw.endsWith('_seal')) read[(held.get('T') as Text).raw] = (value as { name: string }).name
  }
  expect(read).toEqual(wanted)
})

it('writes only that person\'s fields, their signature and what those are made of', async () => {
  const pages = await pagesOf()
  const manifest = manifestOf(2, [0, 1].flatMap((who) => KINDS.map((_, kind) => ({ ...fieldAt(pages, who, who, kind), id: `f${who * 6 + kind}` }))))
  const sent = await make(pages, manifest)
  const signed = await sign(sent, signing(manifest, 'p1'))
  const [was, is] = [await load(sent), await load(signed)]
  const form = was.getForm()
  const theirs = new Set(form.getFields().filter((field) => field.getName().startsWith('openink_p1_')).map(({ ref }) => String(ref)))
  expect(theirs.size).toBe(7)

  const [all, now] = [was, is].map((doc) => new Map(doc.context.enumerateIndirectObjects().map(([ref, object]) => [String(ref), object])))
  const saying = (object: unknown) => (object instanceof PDFRawStream ? `${object.dict}${latin1(object.contents)}` : String(object))
  for (const [ref, object] of all) {
    if (!theirs.has(ref)) expect(saying(now.get(ref))).toBe(saying(object))
    else {
      const [old, field] = [object as PDFDict, now.get(ref) as PDFDict]
      const changed = field.keys().filter((key) => String(field.get(key)) !== String(old.get(key))).map(String)
      expect(old.keys().every((key) => field.has(key))).toBe(true)
      expect(changed.every((key) => ['/V', '/AS', '/AP'].includes(key))).toBe(true)
      expect(changed).toContain('/V')
    }
  }
  const added = [...now].filter(([ref]) => !all.has(ref)).map(([, object]) => object)
  const kinds = added.map((object) => String((object instanceof PDFRawStream ? object.dict : (object as PDFDict)).get(N(object instanceof PDFRawStream ? 'Subtype' : 'Type')))).sort()
  expect(kinds).toEqual([...Array(5).fill('/Form'), ...Array(10).fill('/Image'), '/Sig'])

  // Nothing in the bytes that no index names.
  const update = latin1(signed.subarray(sent.length))
  const heads = [...update.replace(/stream\n[\s\S]*?\nendstream/g, '').matchAll(/(\d+) 0 obj\n/g)].map(([, num]) => `${num} 0 R`)
  expect(new Set(heads)).toEqual(new Set([...theirs, ...[...now.keys()].filter((ref) => !all.has(ref))]))
  expect(heads).toHaveLength(7 + added.length)
  expect(is.context.trailerInfo.Root).toBe(was.context.trailerInfo.Root)
})

it('makes all that the document\'s own form shows part of its pages, whether or not anything was filled in', async () => {
  const pages = await pagesOf((doc) => {
    const text = doc.getForm().createTextField('theirs')
    text.setText('Kept as a picture')
    text.addToPage(doc.getPage(0), { x: 50, y: 50, width: 200, height: 20 })
    doc.getForm().createTextField('empty').addToPage(doc.getPage(1), { x: 50, y: 50, width: 200, height: 20 })
  })
  const sent = await make(pages, manifestOf(1, [fieldAt(pages, 0, 0, 0)]))
  expect((await load(sent)).getForm().getFields().map((field) => field.getName())).toEqual(['openink_p1_f0', 'openink_p1_seal'])
  const { items } = await (await (await open(sent)).getPage(1)).getTextContent()
  expect(items.map((item) => ('str' in item ? item.str : '')).join('')).toContain('Kept as a picture')
})

it('refuses a field that is not wholly on a page that is there', async () => {
  const pages = await pagesOf()
  const field = fieldAt(pages, 2, 0, 0)
  const { view: [left, bottom, right, top] } = pages.boxes[2]
  const at = (...rect: RequestField['rect']) => make(pages, manifestOf(1, [{ ...field, rect }]))
  await expect(at(left, bottom, right, top)).resolves.toBeDefined()
  await expect(at(left - 1, bottom, right, top)).rejects.toThrow()
  await expect(at(left, bottom - 1, right, top)).rejects.toThrow()
  await expect(at(left, bottom, right + 1, top)).rejects.toThrow()
  await expect(at(left, bottom, right, top + 1)).rejects.toThrow()
  await expect(make(pages, manifestOf(1, [{ ...field, page: 6 }]))).rejects.toThrow()
})

it('takes the most of everything in a turn, and not one more', async () => {
  const pages = await pagesOf()
  const kinds = ['name', 'text', 'checkbox', 'signature'].map((type) => KINDS.indexOf(type as FieldKind))
  const fields = kinds.map((kind) => ({ ...fieldAt(pages, 0, 0, kind), required: KINDS[kind] === 'signature' || KINDS[kind] === 'name' }))
  const manifest = manifestOf(1, fields)
  const from = await before(await StrictPdf.open(await make(pages, manifest)), manifest, 'p1')
  const idOf = (type: FieldKind) => fields.find((field) => field.type === type)!.id
  const picture: Picture = { width: 1, height: 1, colours: deflateSync(new Uint8Array(3)), solid: deflateSync(new Uint8Array(1)) }
  const [name, text, signature]: Filled[] = [
    { id: idOf('name'), text: 'Ann', picture },
    { id: idOf('text'), text: 'one\ntwo', picture },
    { id: idOf('signature'), text: 'Ann', picture },
  ]
  const good: Turn = { personId: 'p1', at: new Date('2026-12-28T01:02:03Z'), consent: 'I agree.', filled: [name, text, signature] }
  const write = (over: Partial<Turn>) => () => writeTurn(from, manifest, { ...good, ...over }, 1024)
  const saying = (one: Filled, says: string) => ({ filled: good.filled.map((held) => (held === one ? { ...one, text: says } : held)) as Filled[] })
  const drawn = (width: number, height: number, colours = picture.colours) => ({ filled: [name, text, { ...signature, picture: { ...picture, width, height, colours } }] as Filled[] })

  expect(write({})).not.toThrow()
  for (const [under, over] of [
    [saying(name, 'a'.repeat(200)), saying(name, 'a'.repeat(201))],
    [saying(text, 'a'.repeat(2000)), saying(text, 'a'.repeat(2001))],
    [saying(text, 'a\nb'), saying(name, 'a\nb')],
    [saying(name, 'Ann'), saying(name, 'A\u202enn')],
    [saying(name, 'Ann'), saying(name, ' ')],
    [{ consent: 'a'.repeat(4096) }, { consent: 'a'.repeat(4097) }],
    [{ consent: '署'.repeat(1365) }, { consent: '署'.repeat(1366) }], // three bytes each
    [{ consent: 'a' }, { consent: ' \n' }],
    [drawn(2000, 2000), drawn(2000, 2001)],
    [drawn(1, 1), drawn(0, 1)],
    [{ filled: [name, signature] }, { filled: [text, signature] }], // all that is required
    [{ at: new Date('9999-12-31T23:59:59Z') }, { at: new Date('+010000-01-01T00:00:00Z') }],
  ] as [Partial<Turn>, Partial<Turn>][]) {
    expect(write(under)).not.toThrow()
    expect(write(over)).toThrow()
  }

  const MOST = 16 * 1024 * 1024
  const sized = (size: number) => write(drawn(1, 1, new Uint8Array(size)))
  const spare = sized(MOST - 100_000)().update.length - (MOST - 100_000)
  expect(sized(MOST - spare)().update.length).toBe(MOST)
  expect(sized(MOST - spare + 1)).toThrow()
})

it('needs a tick where one is required', async () => {
  const pages = await pagesOf()
  const manifest = manifestOf(1, [{ ...fieldAt(pages, 0, 0, 5), required: true }])
  const from = await before(await StrictPdf.open(await make(pages, manifest)), manifest, 'p1')
  const write = (on: boolean) => () => writeTurn(from, manifest, { personId: 'p1', at: new Date(0), consent: 'Yes', filled: [{ id: 'f5', on }] }, 1024)
  expect(write(true)).not.toThrow()
  expect(write(false)).toThrow()
})

it('finds a request only in a file that holds one as OpenInk writes it', async () => {
  const pages = await pagesOf()
  const manifest = manifestOf(1, [fieldAt(pages, 0, 0, 0)])
  const sent = await make(pages, manifest)
  expect(await manifestIn(await StrictPdf.open(pages.pdf))).toBeUndefined()
  const other = async (change: (doc: PDFDocument, ref: PDFRef) => void) => {
    const doc = await load(sent)
    change(doc, doc.catalog.get(N('OpenInkRequest')) as PDFRef)
    return manifestIn(await StrictPdf.open(await doc.save({ useObjectStreams: false, updateFieldAppearances: false })))
  }
  const holds = (bytes: Uint8Array, dict = {}) => other(({ context }, ref) => context.assign(ref, context.stream(bytes, dict)))
  const json = writeManifest(manifest)
  expect(decodePDFRawStream((await load(sent)).catalog.lookup(N('OpenInkRequest')) as PDFRawStream).decode()).toEqual(json)
  await expect(holds(json)).resolves.toEqual(manifest)
  await expect(holds(json, { Note: 'x' })).rejects.toThrow()
  await expect(holds(deflateSync(json), { Filter: 'FlateDecode' })).rejects.toThrow()
  await expect(holds(new TextEncoder().encode(JSON.stringify({ ...manifest, version: 2 })))).rejects.toThrow()
  await expect(other(({ context }, ref) => context.assign(ref, context.obj({})))).rejects.toThrow()
  await expect(other(({ context }, ref) => context.delete(ref))).rejects.toThrow()
  await expect(other(({ catalog, context }) => catalog.set(N('OpenInkRequest'), context.obj(1)))).rejects.toThrow()
})

/** A page that names pictures which are not there: the numbers that come next, which a turn's own objects would take. */
const nameNext = (doc: PDFDocument) => {
  const next = doc.context.largestObjectNumber + 1
  const names = Object.fromEntries(Array.from({ length: 200 }, (_, at) => [`Next${at}`, PDFRef.of(next + at)]))
  doc.getPage(0).node.set(N('Resources'), doc.context.obj({ XObject: names }))
}

it('leaves nothing on a page that a later signature could fill', async () => {
  const pages = await pagesOf()
  const manifest = manifestOf(2, [0, 1].map((who) => ({ ...fieldAt(pages, 0, who, 0), id: `f${who}` })))
  const doc = await load(pages.pdf)
  nameNext(doc)
  const sent = await makeRequest(await doc.save(), manifest)
  expect(await (await StrictPdf.open(sent)).refersAhead()).toBe(false)
  const signed = await sign(await sign(sent, signing(manifest, 'p1')), signing(manifest, 'p2'))
  const names = (await load(signed)).getPage(0).node.Resources()!.lookup(N('XObject'), PDFDict)
  expect(names.keys()).toHaveLength(200)
  expect(names.keys().every((key) => names.get(key, true) === PDFNull)).toBe(true)
})

it('refuses to sign what names an object that is not there yet, also when it is by now', async () => {
  const pages = await pagesOf()
  const manifest = manifestOf(2, [0, 1].map((who) => ({ ...fieldAt(pages, 0, who, 0), id: `f${who}` })))
  const sent = await make(pages, manifest)
  const tampered = await load(sent)
  const plain = await tampered.save({ useObjectStreams: false, updateFieldAppearances: false })
  await expect(sign(plain, signing(manifest, 'p1'))).resolves.toBeDefined()
  nameNext(tampered)
  const ahead = await tampered.save({ useObjectStreams: false, updateFieldAppearances: false })
  await expect(sign(ahead, signing(manifest, 'p1'))).rejects.toThrow()
  // The same, once a save that something else made has put objects there.
  const strict = await StrictPdf.open(ahead)
  const size = strict.trailer.get('Size') as number
  const root = strict.trailer.get('Root') as { num: number }
  const start = ahead.length + 1
  const object = `\n${size} 0 obj\n<<>>\nendobj\n`
  const more = `${object}xref\n${size} 1\n${String(start).padStart(10, '0')} 00000 n \ntrailer\n<</Size ${size + 300}/Root ${root.num} 0 R/Prev ${strict.sections[0].offset}>>\nstartxref\n${ahead.length + object.length}\n%%EOF\n`
  const later = await StrictPdf.open(new Uint8Array(Buffer.concat([ahead, Buffer.from(more)])))
  expect(later.sections).toHaveLength(2)
  expect(await later.refersAhead()).toBe(true)
})

it('refuses to sign after a save that gives numbers out again', async () => {
  const pages = await pagesOf()
  const manifest = manifestOf(1, [fieldAt(pages, 0, 0, 0)])
  const sent = await make(pages, manifest)
  const { trailer, sections } = await StrictPdf.open(sent)
  const [size, root] = [trailer.get('Size') as number, (trailer.get('Root') as { num: number }).num]
  const saved = (says: number) => new Uint8Array(Buffer.concat([sent, Buffer.from(`\nxref\n0 0\ntrailer\n<</Size ${says}/Root ${root} 0 R/Prev ${sections[0].offset}>>\nstartxref\n${sent.length + 1}\n%%EOF\n`)]))
  expect(await (await StrictPdf.open(saved(size))).refersAhead()).toBe(false)
  expect(await (await StrictPdf.open(saved(size - 1))).refersAhead()).toBe(true)
  await expect(sign(saved(size - 1), signing(manifest, 'p1'))).rejects.toThrow()
})

it('makes what the sender placed part of the pages, also what would have been a field', async () => {
  const pages = await pagesOf()
  const stamp = { page: 0, x: 50, y: 50, w: 200, h: 20, rotation: 0 as const, picture: 0, says: 'Placed by the sender', field: { called: 'Text', size: 12, ink: '#000000' } }
  const request = manifestOf(1, [fieldAt(pages, 1, 0, 0)])
  const { pdf } = await writePdf({ sources: [{ pdf: pages.pdf }], pages: pages.boxes, pictures: [png], stamps: [stamp], request })
  const drawn = latin1(decodePDFRawStream((await load(pdf)).getPage(0).node.Contents() as PDFRawStream).decode())
  expect(drawn).toContain(String(PDFHexString.fromText('Placed by the sender')))
  expect((await load(pdf)).getForm().getFields()).toHaveLength(2)
})

it.each<[string, boolean, (doc: PDFDocument, widget: PDFDict) => void]>([
  ['the form has its readers draw it', true, (doc) => doc.getForm().acroForm.dict.set(N('NeedAppearances'), doc.context.obj(true))],
  ['it has no picture', true, (_, widget) => widget.delete(N('AP'))],
  ['it is hidden, so nobody saw it', false, (_, widget) => (widget.delete(N('AP')), widget.set(N('F'), PDFNumber.of(2)))],
])('refuses to lose what a field says when %s', async (_, isLost, change) => {
  const pages = await pagesOf((doc) => {
    const text = doc.getForm().createTextField('theirs')
    text.setText('Seen by the sender')
    text.addToPage(doc.getPage(0), { x: 50, y: 50, width: 200, height: 20 })
  })
  const doc = await load(pages.pdf)
  change(doc, doc.getForm().getTextField('theirs').acroField.getWidgets()[0].dict)
  const pdf = await doc.save({ updateFieldAppearances: false })
  const made = make({ ...pages, pdf }, manifestOf(1, [fieldAt(pages, 1, 0, 0)]))
  await (isLost ? expect(made).rejects.toThrow('What a field shows') : expect(made).resolves.toBeDefined())
})

it.each<[string, string, (doc: PDFDocument, widget: PDFDict) => void]>([
  ['what the file shows', 'the file', () => {}],
  ['nothing where the file shows nothing', 'nothing', (doc, widget) => widget.set(N('AP'), doc.context.obj({ N: doc.context.register(doc.context.stream('', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 200, 20] })) }))],
  ['its value where the file has no picture of it', 'the value', (_, widget) => widget.delete(N('AP'))],
  ['its value where the form has its readers draw it', 'the value', (doc) => doc.getForm().acroForm.dict.set(N('NeedAppearances'), doc.context.obj(true))],
])('shows of a field that nobody changed %s', async (_, shows, change) => {
  const pages = await pagesOf((doc) => {
    const text = doc.getForm().createTextField('rent')
    text.setText('$1,234.50')
    text.addToPage(doc.getPage(0), { x: 50, y: 50, width: 200, height: 20 })
  })
  const doc = await load(pages.pdf)
  const { dict } = doc.getForm().getTextField('rent').acroField.getWidgets()[0]
  doc.getForm().getTextField('rent').acroField.dict.set(N('V'), PDFHexString.fromText('1234.5'))
  change(doc, dict)
  const pdf = await doc.save({ updateFieldAppearances: false })
  const [{ id }] = await (await (await open(pdf)).getPage(1)).getAnnotations()
  const filled = [{ id, value: '1234.5', says: '1234.5', picture: 0, rotation: 0 as const, untouched: true }]
  const { pdf: sent } = await writePdf({ sources: [{ pdf }], pages: pages.boxes, pictures: [png], stamps: [], filled, request: manifestOf(1, [fieldAt(pages, 1, 0, 0)]) })

  const words = (await (await (await open(sent)).getPage(1)).getTextContent()).items.map((item) => ('str' in item ? item.str : '')).join('')
  expect(words).toBe(shows === 'the file' ? '$1,234.50' : '')
  const made = await load(sent)
  const pictures = made.context.enumerateIndirectObjects().filter(([, object]) => object instanceof PDFRawStream && object.dict.get(N('Subtype')) === N('Image'))
  expect(pictures.length > 0).toBe(shows === 'the value') // a picture of a value nobody saw mustn't be in the file either
  const drawn = latin1(decodePDFRawStream(made.getPage(0).node.Contents() as PDFRawStream).decode())
  expect(drawn.includes(String(PDFHexString.fromText('1234.5')))).toBe(shows === 'the value')
})

it('keeps what a page shows, also when the document\'s own form leads to it', async () => {
  const pages = await pagesOf()
  const manifest = manifestOf(1, [fieldAt(pages, 0, 0, 0)])
  const doc = await load(pages.pdf)
  const { context, catalog } = doc
  const page = doc.getPage(0)
  const kept = {
    picture: context.register(context.stream('0 0 9 9 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 9, 9] })),
    drawing: context.register(context.stream('/V Do')),
    box: context.register(context.obj([0, 0, 612, 792])),
    look: context.register(context.stream('0 0 5 5 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 5, 5] })),
    layers: context.register(context.obj({ OCGs: [], D: {} })),
  }
  page.node.set(N('Resources'), context.obj({ XObject: { V: kept.picture } }))
  page.node.set(N('Contents'), kept.drawing)
  page.node.set(N('MediaBox'), kept.box)
  page.node.set(N('Annots'), context.obj([{ Type: 'Annot', Subtype: 'Stamp', Rect: [0, 0, 5, 5], AP: { N: kept.look } }]))
  catalog.set(N('OCProperties'), kept.layers)
  const field = context.register(context.obj({ T: PDFHexString.fromText('theirs'), FT: 'Tx', V: Object.values(kept) }))
  catalog.set(N('AcroForm'), context.obj({ Fields: [field] }))
  const sent = await load(await makeRequest(await doc.save(), manifest))
  for (const ref of Object.values(kept)) expect([undefined, PDFNull]).not.toContain(sent.context.lookup(ref))
  expect(sent.context.lookup(field)).toBeUndefined()
})

it('finds the place that a rectangle in a file came from', () => {
  const box = { view: [10, 20, 310, 420], userUnit: 2 }
  const rect = { x: 30, y: 40, w: 100, h: 60 }
  expect(rectOf(placeOf(rect, box), box)).toEqual(rect)
})

it('tells a file with a request from one that only names it', () => {
  const says = (text: string) => holdsRequest(new TextEncoder().encode(text))
  expect(says('<< /Type /Catalog /OpenInkRequest 12 0 R >>')).toBe(true)
  expect(says('(/OpenInkRequest is a key) /OpenInkRequest 3 0 R')).toBe(true)
  expect(says('(/OpenInkRequest is a key)')).toBe(false)
  expect(says('/OpenInkReques')).toBe(false)
})
