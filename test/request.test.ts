import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { deflateSync } from 'node:zlib'
import { degrees, PDFDict, PDFDocument, PDFHexString, PDFName, StandardFonts } from '@cantoo/pdf-lib'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { expect, it } from 'vitest'
import { makeRequest } from '../src/lib/request/base'
import type { FieldKind, Manifest, RequestField } from '../src/lib/request/layer'
import { addTurn, before, type Filled, type Picture, type Turn, writeTurn } from '../src/lib/request/turn'
import { createSelfSignedCertificate } from '../src/lib/sign'
import { StrictPdf } from '../src/lib/sign/strict'
import { verifyPdf } from '../src/lib/sign/verify'
import { outDir, pdfsigLines, runPdfTool } from './helpers/pdftools'

mkdirSync(outDir, { recursive: true })

const KINDS: FieldKind[] = ['signature', 'initials', 'date', 'name', 'text', 'checkbox']
const people = ['Ann Example', 'Bob Example'].map((name, at) => ({ id: `p${at + 1}`, name, email: `person${at + 1}@example.com` }))
const manifest: Manifest = {
  version: 1,
  id: '00112233445566778899aabbccddeeff',
  title: 'Trial agreement',
  createdAt: '2026-12-28T00:00:00.000Z',
  sender: { name: people[0].name, email: people[0].email },
  people,
  // The first page is upright and the second is turned, so its looks are turned back.
  fields: people.flatMap(({ id: personId }, who) =>
    KINDS.map((type, at): RequestField => {
      const [page, y] = [at === 1 ? 1 : 0, 600 - who * 270 - at * 40]
      const [w, h] = type === 'signature' ? [180, 50] : type === 'checkbox' ? [14, 14] : [130, 24]
      return page
        ? { id: `f${who * 6 + at}`, personId, type, page, rect: [100 + who * 60, 100, 100 + h + who * 60, 100 + w], rotation: 90, required: true }
        : { id: `f${who * 6 + at}`, personId, type, page, rect: [200, y, 200 + w, y + h], rotation: 0, required: type !== 'text' && type !== 'checkbox' }
    }),
  ),
}

/** A wave, in place of what the app draws. */
function wave(width: number, height: number): Picture {
  const [colours, solid] = [new Uint8Array(width * height * 3), new Uint8Array(width * height)]
  for (let x = 4; x < width - 4; x++) {
    const middle = Math.round(height / 2 + (height / 3) * Math.sin(x / 9))
    for (const y of [middle - 1, middle, middle + 1]) {
      solid[y * width + x] = 255
      colours[(y * width + x) * 3 + 2] = 150
    }
  }
  return { width, height, colours: deflateSync(colours), solid: deflateSync(solid) }
}
const turnOf = (personId: string): Turn => ({
  personId,
  at: new Date('2026-12-28T01:02:03.456Z'),
  consent: 'I agree to sign this electronically – 署名.',
  filled: manifest.fields
    .filter((field) => field.personId === personId)
    .map(({ id, type }): Filled => (type === 'checkbox' ? { id, on: true } : { id, text: `${type} – 署名`, picture: wave(260, type === 'signature' ? 72 : 48) })),
})

async function base() {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  const [first, second] = [doc.addPage([612, 792]), doc.addPage([612, 792])]
  second.setRotation(degrees(90))
  first.drawText('Trial agreement', { x: 72, y: 720, size: 18, font })
  second.drawText('Initials', { x: 90, y: 100, size: 12, font, rotate: degrees(90) })
  for (const { page, rect, type, personId } of manifest.fields) {
    if (page === 0) first.drawText(`${personId} ${type}`, { x: 72, y: rect[1] + 4, size: 11, font })
  }
  doc.catalog.Pages().set(PDFName.of('Kids'), doc.context.register(doc.context.obj([first.ref, second.ref]))) // as some programs write it
  // A form of its own, which something else in the document leads to as well.
  const theirs = doc.getForm().createTextField('theirs')
  theirs.setText('SECRET')
  theirs.addToPage(first, { x: 400, y: 700, width: 100, height: 20 })
  const says = doc.context.register(PDFHexString.fromText('SECRET')) // as an object of its own
  theirs.acroField.dict.set(PDFName.of('V'), says)
  // One that is written in the page's own list, whose field is not in the form's.
  const loose = doc.context.register(doc.context.obj({ T: PDFHexString.fromText('LOOSE') }))
  first.node.Annots()!.push(doc.context.obj({ Type: 'Annot', Subtype: 'Widget', Rect: [0, 0, 9, 9], Parent: loose }))
  const [widget] = first.node.Annots()!.asArray()
  doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.obj({ Type: 'StructTreeRoot', K: { Type: 'OBJR', Obj: widget, Field: theirs.ref, Form: doc.catalog.get(PDFName.of('AcroForm')), Says: says, Loose: loose } }))
  return makeRequest(await doc.save(), manifest)
}

it('takes the document\'s own form out, whatever else leads to it', async () => {
  const doc = await PDFDocument.load(await base(), { updateMetadata: false })
  const held = doc.context.enumerateIndirectObjects().map(([, object]) => String(object)).join('\n')
  expect(held).toContain('/OBJR')
  expect(held.match(/\/Fields\b/g)).toHaveLength(1)
  const hex = (text: string) => Array.from(text, (char) => char.charCodeAt(0).toString(16).padStart(4, '0')).join('')
  for (const gone of ['theirs', 'SECRET', 'LOOSE']) expect(held.toLowerCase()).not.toContain(hex(gone))
})

it('refuses a turn that is not only that person\'s, once', async () => {
  const file = await base()
  const sent = await before(await StrictPdf.open(file), manifest, 'p1')
  const [turn, other] = [turnOf('p1'), turnOf('p2')]
  const write = (filled: Filled[], from = sent) => () => writeTurn(from, manifest, { ...turn, filled }, 1024)
  expect(write(turn.filled)).not.toThrow()
  expect(write(turn.filled.map((one) => ('on' in one ? { ...one, on: false } : one)))).not.toThrow()
  const [signature, ...rest] = turn.filled
  expect(write([{ id: signature.id, on: true }, ...rest])).toThrow()
  expect(write([...turn.filled.filter((one) => !('on' in one)), { ...signature, id: 'f5' }])).toThrow() // a picture for a tick
  expect(write([signature, ...turn.filled])).toThrow()
  for (const id of ['f6', 'f99']) expect(write([{ ...signature, id }, ...turn.filled])).toThrow() // the other person's, and nobody's
  expect(() => writeTurn(sent, manifest, other, 1024)).toThrow()
  const { keyPair, certificate } = await createSelfSignedCertificate({ ...people[0], keyType: 'p-256' })
  const signed = await addTurn(file, manifest, turn, keyPair.privateKey, [certificate])
  await expect(StrictPdf.open(signed).then((again) => before(again, manifest, 'p1'))).rejects.toThrow()
  await expect(StrictPdf.open(signed).then((again) => before(again, manifest, 'p2'))).resolves.toBeDefined()
})

it.each<[string, boolean, (field: PDFDict, doc: PDFDocument) => void]>([
  ['nothing', true, () => {}],
  ['its page', false, (field, doc) => field.set(PDFName.of('P'), doc.getPage(1).ref)],
  ['its place', false, (field, { context }) => field.set(PDFName.of('Rect'), context.obj([0, 0, 600, 700]))],
  ['its flags', false, (field, { context }) => field.set(PDFName.of('Ff'), context.obj(0))],
  ['its value', false, (field) => field.set(PDFName.of('V'), PDFName.of('Yes'))],
  ['an action', false, (field, { context }) => field.set(PDFName.of('A'), context.obj({ S: 'URI', URI: 'x' }))],
  ['one key that reads as two entries', false, (field) => {
    const next = String(field.get(PDFName.of('Subtype')))
    field.delete(PDFName.of('Subtype'))
    const entries = field.entries()
    for (const [key] of entries) field.delete(key)
    for (const [key, value] of entries) field.set(key === PDFName.of('Type') ? PDFName.of(`Type#20/Annot#20/Subtype`) : key, key === PDFName.of('Type') ? PDFName.of(next.slice(1)) : value)
  }],
  ['the object of a look', false, (field, doc) => field.lookup(PDFName.of('AP'), PDFDict).lookup(PDFName.of('N'), PDFDict).set(PDFName.of('Yes'), doc.getPage(0).ref)],
  ['what a look draws', false, (field, { context }) => field.lookup(PDFName.of('AP'), PDFDict).lookup(PDFName.of('N'), PDFDict).set(PDFName.of('Yes'), context.register(context.stream('1 g', {})))],
])('takes a field for a turn only as it was sent: changed is %s', async (_, isFine, change) => {
  const doc = await PDFDocument.load(await base(), { updateMetadata: false })
  change(doc.getForm().getCheckBox('openink_p1_f5').acroField.dict, doc)
  const file = await doc.save({ useObjectStreams: false, updateFieldAppearances: false })
  const reading = StrictPdf.open(file).then((pdf) => before(pdf, manifest, 'p1'))
  if (isFine) await expect(reading).resolves.toBeDefined()
  else await expect(reading).rejects.toThrow()
  await expect(StrictPdf.open(file).then((pdf) => before(pdf, manifest, 'p2'))).resolves.toBeDefined()
})

it('two people sign one after the other, and every reader finds both signatures and what they filled in', { timeout: 60_000 }, async () => {
  const sent = await base()
  const form = (await PDFDocument.load(sent, { updateMetadata: false })).getForm()
  expect(form.getFields()).toHaveLength(14) // and not the document's own
  const signers = await Promise.all(people.map(({ name, email }) => createSelfSignedCertificate({ name, email, keyType: 'p-256' })))

  let file = sent
  for (const [at, { id }] of people.entries()) {
    const signed = await addTurn(file, manifest, turnOf(id), signers[at].keyPair.privateKey, [signers[at].certificate])
    expect(Buffer.compare(signed.subarray(0, file.length), file)).toBe(0)

    // Written again, it is the same but for the signature.
    const again = writeTurn(await before(await StrictPdf.open(file), manifest, id), manifest, turnOf(id), 16 * 1024)
    const update = signed.slice(file.length)
    update.fill(0x30, again.start + 1, again.end - 1)
    expect(Buffer.compare(update, again.update)).toBe(0)
    file = signed
  }

  const { signatures } = await verifyPdf(file)
  expect(signatures.map(({ status, later, signer }) => [status, later, signer?.name])).toEqual([
    ['changed', 'signed', 'Ann Example'], // as v1 says it: 6c is what can tell more
    ['valid', undefined, 'Bob Example'],
  ])

  const wanted = Object.fromEntries(manifest.fields.map(({ id, personId, type }) => [`openink_${personId}_${id}`, type === 'checkbox' ? 'Yes' : `${type} – 署名`]))
  const shown = await getDocument({ data: file.slice(), verbosity: 0 }).promise
  const annotations = (await Promise.all([1, 2].map(async (n) => (await shown.getPage(n)).getAnnotations()))).flat()
  expect(Object.fromEntries(annotations.filter(({ fieldType }) => fieldType !== 'Sig').map(({ fieldName, fieldValue }) => [fieldName, fieldValue]))).toEqual(wanted)
  expect(annotations.filter(({ fieldType }) => fieldType !== 'Sig').every(({ readOnly }) => readOnly)).toBe(true)
  const filled = (await PDFDocument.load(file, { updateMetadata: false })).getForm()
  const read = Object.keys(wanted).map((name) => [name, wanted[name] === 'Yes' ? (filled.getCheckBox(name).isChecked() ? 'Yes' : 'Off') : filled.getTextField(name).getText()])
  expect(Object.fromEntries(read)).toEqual(wanted)

  const out = path.join(outDir, 'openink-request-signed.pdf')
  writeFileSync(path.join(outDir, 'openink-request-sent.pdf'), sent)
  writeFileSync(out, file)
  const said = pdfsigLines(out)
  expect(said.filter((line) => line === 'Signature Validation: Signature is Valid.')).toHaveLength(2)
  expect(said.filter((line) => line === 'Signature Type: ETSI.CAdES.detached')).toHaveLength(2)
  for (const name of ['sent', 'signed']) {
    const { status, stderr } = runPdfTool('qpdf', ['--check', path.join(outDir, `openink-request-${name}.pdf`)])
    expect([name, status, stderr.trim()]).toEqual([name, 0, ''])
  }
})
