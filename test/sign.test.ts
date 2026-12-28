import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  PDFArray,
  type PDFContext,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFString,
  StandardFonts,
  decodePDFRawStream,
} from '@cantoo/pdf-lib'
import { encode as encodePng } from '@cantoo/pdf-lib/upng'
import * as asn1js from 'asn1js'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { AltName, AttributeTypeAndValue, BasicConstraints, Certificate, ContentInfo, Extension, SignedData } from 'pkijs'
import { describe, expect, it } from 'vitest'
import { createSelfSignedCertificate, createSessionId, normalizePdf, signPdf, type KeyType } from '../src/lib/sign'
import { sign, signatureAlgorithm } from '../src/lib/sign/signature'
import { verifyPdf } from '../src/lib/sign/verify'
import { checkSignedPdf, outDir, pdfsigLines, repoRoot, runPdfTool } from './helpers/pdftools'

mkdirSync(outDir, { recursive: true })

const latin1 = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1')
const SIGNED_ATTRIBUTES = ['1.2.840.113549.1.9.3', '1.2.840.113549.1.9.4', '1.2.840.113549.1.9.16.2.47']
const USER_PASSWORD = 'openink-user'

/** A new certificate, and a non-extractable copy of its key that does the signing (D6). */
async function signer(keyType: KeyType) {
  const { certificate, keyPair } = await createSelfSignedCertificate({ name: 'Zoë Ink — 署名', email: 'zoe@example.com', keyType })
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', keyPair.privateKey)
  const algorithm = keyPair.privateKey.algorithm as RsaHashedImportParams | EcKeyImportParams
  const privateKey = await crypto.subtle.importKey('pkcs8', pkcs8, algorithm, false, ['sign'])
  expect(privateKey.extractable).toBe(false)
  return { certificate, privateKey }
}

async function basePdf(useObjectStreams: boolean, build?: (doc: PDFDocument) => Promise<void> | void) {
  const doc = await PDFDocument.create()
  const page = doc.addPage([595, 842])
  page.drawText('OpenInk signing spike', { x: 72, y: 760, size: 20, font: await doc.embedFont(StandardFonts.Helvetica) })
  await build?.(doc)
  return doc.save({ useObjectStreams })
}

interface Signed {
  file: string
  signed: Uint8Array
  update: string
  sessionId: Uint8Array
}

/** Signs, writes test/out/<name>.pdf and holds it to pdfsig, qpdf --check and qpdf's reading of the form. */
async function signAndCheck(name: string, pdf: Uint8Array, privateKey: CryptoKey, chain: Uint8Array[], fieldName = 'Signature1') {
  const sessionId = createSessionId()
  const signed = await signPdf(pdf, { privateKey, certificateChain: chain, sessionId, signingTime: new Date(), location: 'Lyon' })
  expect(Buffer.compare(signed.subarray(0, pdf.length), pdf)).toBe(0) // the original bytes, untouched
  const file = path.join(outDir, `${name}.pdf`)
  writeFileSync(file, signed)
  checkSignedPdf(file)
  expect((await verifyPdf(signed)).signatures.map(({ status }) => status)).toEqual(['valid'])
  // qpdf follows the cross-reference chain, so this proves the update's xref reaches the new field and page.
  const { acroform } = JSON.parse(runPdfTool('qpdf', ['--json', '--json-key=acroform', file]).stdout)
  expect(acroform.fields.filter((field: { fieldtype: string }) => field.fieldtype === '/Sig')).toMatchObject([
    { fullname: fieldName, pageposfrom1: 1, annotation: { annotationflags: 132 } },
  ])
  const result: Signed = { file, signed, update: latin1(signed.subarray(pdf.length)), sessionId }
  return { ...result, ...(await expectSignature(result, chain, fieldName)) }
}

/** The field, widget, signature dictionary and CMS that D5 and D28 describe. */
async function expectSignature({ signed, update, sessionId }: Signed, chain: Uint8Array[], fieldName: string) {
  // One revision, without object streams, holding the signature dictionary as a plain indirect object.
  expect(update.match(/%%EOF/g)).toHaveLength(1)
  expect(update).not.toContain('/ObjStm')
  expect(update).toMatch(/\n\d+ 0 obj\n<<\n\/Type \/Sig\n/)
  expect(update).not.toContain('/Prop_Build')

  const doc = await PDFDocument.load(signed, { updateMetadata: false })
  const form = doc.catalog.lookup(PDFName.of('AcroForm'), PDFDict)
  expect(form.lookup(PDFName.of('SigFlags'), PDFNumber).asNumber()).toBe(3)
  const fields = form.lookup(PDFName.of('Fields'), PDFArray)
  const widgetRef = fields.get(fields.size() - 1) as PDFRef
  const widget = doc.context.lookup(widgetRef, PDFDict)
  expect(widget.get(PDFName.of('FT'))).toBe(PDFName.of('Sig'))
  expect(widget.get(PDFName.of('Subtype'))).toBe(PDFName.of('Widget'))
  expect(widget.lookup(PDFName.of('T'), PDFString).decodeText()).toBe(fieldName)
  expect(widget.lookup(PDFName.of('Rect'), PDFArray).asRectangle()).toEqual({ x: 0, y: 0, width: 0, height: 0 })
  expect(widget.lookup(PDFName.of('F'), PDFNumber).asNumber()).toBe(132)
  expect(widget.get(PDFName.of('P'))).toBe(doc.getPage(0).ref)
  expect(doc.getPage(0).node.Annots()?.asArray()).toContain(widgetRef)

  const sig = widget.lookup(PDFName.of('V'), PDFDict)
  expect(sig.get(PDFName.of('Type'))).toBe(PDFName.of('Sig'))
  expect(sig.get(PDFName.of('Filter'))).toBe(PDFName.of('Adobe.PPKLite'))
  expect(sig.get(PDFName.of('SubFilter'))).toBe(PDFName.of('ETSI.CAdES.detached'))
  expect(sig.lookup(PDFName.of('M'), PDFString).asString()).toMatch(/^D:\d{14}Z$/)
  expect(sig.lookup(PDFName.of('Location'), PDFHexString).decodeText()).toBe('Lyon')
  expect(sig.lookup(PDFName.of('OpenInkSessionID'), PDFHexString).asBytes()).toEqual(sessionId)
  const [zero, start, end, rest] = sig
    .lookup(PDFName.of('ByteRange'), PDFArray)
    .asArray()
    .map((n) => (n as PDFNumber).asNumber())
  expect([zero, String.fromCharCode(signed[start]), String.fromCharCode(signed[end - 1]), end + rest]).toEqual([
    0,
    '<',
    '>',
    signed.length,
  ])

  const contents = sig.lookup(PDFName.of('Contents'), PDFHexString).asBytes()
  const signedData = new SignedData({ schema: new ContentInfo({ schema: asn1js.fromBER(contents).result }).content })
  expect(signedData.encapContentInfo.eContent).toBeUndefined() // detached
  expect(signedData.certificates).toHaveLength(chain.length)
  for (const certificate of chain) expect(Buffer.from(contents).includes(Buffer.from(certificate))).toBe(true)
  const [signerInfo] = signedData.signerInfos
  expect(signerInfo.digestAlgorithm.algorithmId).toBe('2.16.840.1.101.3.4.2.1')
  const attributes = signerInfo.signedAttrs?.attributes ?? []
  expect(attributes.map((attribute) => attribute.type)).toEqual(SIGNED_ATTRIBUTES) // and so no signingTime
  const leafHash = new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(chain[0])))
  expect(new Uint8Array(attributes[2].values[0].toBER())).toEqual(
    Uint8Array.of(0x30, 0x26, 0x30, 0x24, 0x30, 0x22, 0x04, 0x20, ...leafHash),
  )
  return { contents, start }
}

/** A certificate for the chain test: a CA when `pathLen` is given, else a signer. */
async function issue(subject: string, publicKey: CryptoKey, issuer: { name: string; privateKey: CryptoKey }, pathLen?: number) {
  const cert = new Certificate()
  const commonName = (value: string) =>
    new AttributeTypeAndValue({ type: '2.5.4.3', value: new asn1js.Utf8String({ value }) })
  cert.version = 2
  cert.serialNumber = new asn1js.Integer({ valueHex: Uint8Array.of(0x40, ...crypto.getRandomValues(new Uint8Array(15))) })
  cert.subject.typesAndValues.push(commonName(subject))
  cert.issuer.typesAndValues.push(commonName(issuer.name))
  cert.notBefore.value = new Date(Date.now() - 3_600_000)
  cert.notAfter.value = new Date(Date.now() + 365 * 86_400_000)
  const ca = pathLen !== undefined
  cert.extensions = [
    new Extension({
      extnID: '2.5.29.19',
      critical: true,
      extnValue: new BasicConstraints(ca ? { cA: true, pathLenConstraint: pathLen } : {}).toSchema().toBER(),
    }),
    new Extension({
      extnID: '2.5.29.15', // keyCertSign and cRLSign for a CA; digitalSignature and nonRepudiation for the signer
      critical: true,
      extnValue: new asn1js.BitString({ valueHex: Uint8Array.of(ca ? 0x06 : 0xc0), unusedBits: ca ? 1 : 6 }).toBER(),
    }),
  ]
  await cert.subjectPublicKeyInfo.importKey(publicKey)
  cert.signature = signatureAlgorithm(issuer.privateKey)
  cert.signatureAlgorithm = signatureAlgorithm(issuer.privateKey)
  const tbs = cert.encodeTBS().toBER()
  cert.tbsView = new Uint8Array(tbs)
  cert.signatureValue = new asn1js.BitString({ valueHex: await sign(issuer.privateKey, tbs) })
  return new Uint8Array(cert.toSchema().toBER())
}

describe('createSelfSignedCertificate', () => {
  it.each(['rsa-3072', 'p-256'] as const)('makes a %s signing certificate', async (keyType) => {
    const name = 'Zoë Ink — 署名'
    const { certificate, keyPair } = await createSelfSignedCertificate({ name, email: 'zoe@example.com', keyType })
    const cert = Certificate.fromBER(Uint8Array.from(certificate))
    expect(cert.version).toBe(2)
    expect(await cert.verify()).toBe(true)
    const serial = cert.serialNumber.valueBlock.valueHexView
    expect([serial.length, serial[0] & 0x80]).toEqual([16, 0])
    for (const dn of [cert.subject, cert.issuer]) {
      expect((dn.typesAndValues[0].value as asn1js.Utf8String).valueBlock.value).toBe(name)
    }
    expect(cert.notAfter.value.getUTCFullYear() - cert.notBefore.value.getUTCFullYear()).toBe(10)
    const extensions = cert.extensions ?? []
    // basicConstraints and keyUsage (critical), subjectAltName, and no extended key usage
    expect(extensions.map((e) => [e.extnID, e.critical])).toEqual([
      ['2.5.29.19', true],
      ['2.5.29.15', true],
      ['2.5.29.17', false],
    ])
    expect((extensions[0].parsedValue as BasicConstraints).cA).toBe(false)
    const keyUsage = extensions[1].parsedValue as asn1js.BitString
    expect([keyUsage.valueBlock.valueHexView[0], keyUsage.valueBlock.unusedBits]).toEqual([0xc0, 6])
    expect((extensions[2].parsedValue as AltName).altNames[0]).toMatchObject({ type: 1, value: 'zoe@example.com' })
    const rsa = keyType === 'rsa-3072'
    expect(cert.signatureAlgorithm.algorithmId).toBe(rsa ? '1.2.840.113549.1.1.11' : '1.2.840.10045.4.3.2')
    expect(cert.signatureAlgorithm.algorithmParams instanceof asn1js.Null).toBe(rsa)
    expect(keyPair.privateKey.extractable).toBe(true)
  })

  it('refuses a name or email address the certificate cannot hold', async () => {
    const make = (name: string, email: string) => createSelfSignedCertificate({ name, email, keyType: 'p-256' })
    await expect(make(' ', 'zoe@example.com')).rejects.toThrow('name')
    await expect(make('x'.repeat(65), 'zoe@example.com')).rejects.toThrow('name')
    await expect(make('Zoë', 'zoë@example.com')).rejects.toThrow('email')
    await expect(make('Zoë', 'zoe.example.com')).rejects.toThrow('email')
  })
})

describe('signPdf', { timeout: 120_000 }, () => {
  it('a. signs a classic-xref PDF with RSA-3072', async () => {
    const { certificate, privateKey } = await signer('rsa-3072')
    const { update } = await signAndCheck('a-classic-rsa', await basePdf(false), privateKey, [certificate])
    expect(update).toMatch(/\nxref\n/)
    expect(update).toContain('\ntrailer\n')
    expect(update).not.toContain('/XRef')
  })

  it('b. signs the normal save of an xref-stream PDF with object streams, with P-256', async () => {
    const raw = await basePdf(true)
    expect(latin1(raw)).toContain('/ObjStm')
    expect(latin1(raw)).toContain('/Type /XRef')
    const pdf = await normalizePdf(raw)
    expect(latin1(pdf)).not.toContain('/ObjStm')
    const { certificate, privateKey } = await signer('p-256')
    const { update } = await signAndCheck('b-xref-stream-p256', pdf, privateKey, [certificate])
    expect(update).toMatch(/\nxref\n/)
  })

  it('c. keeps a Unicode title and author', async () => {
    const title = 'Contrat signé — 契約書 ✓'
    const author = 'Zoë Ink — 署名者'
    const pdf = await basePdf(false, (doc) => {
      doc.setTitle(title)
      doc.setAuthor(author)
    })
    const { certificate, privateKey } = await signer('p-256')
    const { signed } = await signAndCheck('c-unicode-p256', pdf, privateKey, [certificate])
    const doc = await PDFDocument.load(signed, { updateMetadata: false })
    expect([doc.getTitle(), doc.getAuthor()]).toEqual([title, author])
  })

  it('d. carries a root, intermediate and signer chain', async () => {
    const p256 = { name: 'ECDSA', namedCurve: 'P-256' }
    const root = await crypto.subtle.generateKey(p256, false, ['sign', 'verify'])
    const intermediate = await crypto.subtle.generateKey(p256, false, ['sign', 'verify'])
    const leaf = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 3072, publicExponent: Uint8Array.of(1, 0, 1), hash: 'SHA-256' },
      false,
      ['sign', 'verify'],
    )
    const rootIssuer = { name: 'OpenInk Test Root', privateKey: root.privateKey }
    const chain = [
      await issue('OpenInk Test Signer', leaf.publicKey, { name: 'OpenInk Test Intermediate', privateKey: intermediate.privateKey }),
      await issue('OpenInk Test Intermediate', intermediate.publicKey, rootIssuer, 0),
      await issue('OpenInk Test Root', root.publicKey, rootIssuer, 1),
    ]
    await signAndCheck('d-chain-3', await normalizePdf(await basePdf(true)), leaf.privateKey, chain)
  })

  it('e. signs after a PNG stamp on page 1', async () => {
    const width = 64
    const height = 32
    const rgba = new Uint8Array(width * height * 4).map((_, i) => (i % 4 === 3 ? 255 : i % 4 === 0 ? 200 : 40))
    const png = new Uint8Array(encodePng([rgba.buffer], width, height, 0))
    const pdf = await basePdf(false, async (doc) => {
      doc.getPage(0).drawImage(await doc.embedPng(png), { x: 72, y: 600, width: 128, height: 64 })
    })
    const { certificate, privateKey } = await signer('rsa-3072')
    await signAndCheck('e-png-stamp-rsa', pdf, privateKey, [certificate])
  })

  it.each([
    ['direct', false],
    ['indirect', true],
  ] as const)('f. adds to %s page annotations and an existing form', async (annots, useObjectStreams) => {
    let keep: PDFRef[] = []
    const raw = await basePdf(useObjectStreams, (doc) => {
      doc.addPage()
      doc.addPage()
      const page = doc.getPage(0)
      const text = doc.getForm().createTextField('Signature1') // takes the name signPdf would pick first
      text.setText('kept')
      text.addToPage(page, { x: 72, y: 500, width: 200, height: 24 })
      const link = doc.context.register(
        doc.context.obj({
          Type: 'Annot',
          Subtype: 'Link',
          Rect: [72, 700, 272, 720],
          Border: [0, 0, 0],
          A: { S: 'URI', URI: PDFString.of('https://example.com/') },
        }),
      )
      const list = page.node.Annots()
      list?.push(link)
      if (list && annots === 'indirect') page.node.set(PDFName.of('Annots'), doc.context.register(list))
      keep = list?.asArray() as PDFRef[]
    })
    const pdf = await normalizePdf(raw)
    const { certificate, privateKey } = await signer('p-256')
    const { signed } = await signAndCheck(`f-annots-${annots}`, pdf, privateKey, [certificate], 'Signature2')
    const doc = await PDFDocument.load(signed, { updateMetadata: false })
    expect(doc.getPageCount()).toBe(3)
    expect(doc.getPage(0).node.Annots()?.asArray().slice(0, 2)).toEqual(keep)
    expect(doc.getForm().getTextField('Signature1').getText()).toBe('kept')
  })

  it('refuses a PDF that pdf-lib and qpdf read differently, and signs its normal save, which they read alike', async () => {
    const doc = await PDFDocument.create()
    doc.addPage([300, 400])
    const second = doc.addPage([300, 400])
    const clean = await doc.save({ useObjectStreams: false })
    // A second, unreferenced copy of page 2 after %%EOF: the xref still selects the first, pdf-lib keeps the last.
    const copy = `\n${second.ref.objectNumber} 0 obj\n<< /Type /Page /Parent ${second.node.get(PDFName.of('Parent'))} /MediaBox [0 0 900 900] >>\nendobj\n`
    const twoCopies = new Uint8Array(Buffer.concat([clean, Buffer.from(copy, 'latin1')]))
    /** Page 2's width as qpdf (through the xref) and pdf-lib (last copy) read it. */
    const widths = async (pdf: Uint8Array) => {
      const file = path.join(outDir, 'two-copies.pdf')
      writeFileSync(file, pdf)
      const qpdf = runPdfTool('qpdf', [`--show-object=${second.ref.objectNumber}`, file]).stdout
      const pdfLib = (await PDFDocument.load(pdf, { updateMetadata: false })).getPage(1).getWidth()
      return [Number(/\/MediaBox \[ *0 0 (\d+)/.exec(qpdf)?.[1]), pdfLib]
    }
    expect(await widths(twoCopies)).toEqual([300, 900])
    const { certificate, privateKey } = await signer('p-256')
    const options = { privateKey, certificateChain: [certificate], sessionId: createSessionId(), signingTime: new Date() }
    await expect(signPdf(twoCopies, options)).rejects.toThrow('Only a normalizePdf result can be signed')
    const { signed } = await signAndCheck('two-copies-normalized', await normalizePdf(twoCopies), privateKey, [certificate])
    expect(await widths(signed)).toEqual([900, 900])
  })

  // pdf.js goes by the counts in the page tree and pdf-lib by the types, so what is shown wasn't always what is signed.
  it.each<[string, (tree: { pages: PDFDict[]; branches: PDFDict[]; root: PDFDict }) => void]>([
    ['counts that hide a page and still add up', ({ branches, root }) => [...branches, root].forEach((node, at) => node.set(PDFName.of('Count'), PDFNumber.of([1, 2, 1, 4][at])))],
    ['a page without a type', ({ pages }) => pages[1].delete(PDFName.of('Type'))],
    ['a branch without a type', ({ branches }) => branches[0].delete(PDFName.of('Type'))],
    ['a branch that says it is a page', ({ root }) => root.set(PDFName.of('Type'), PDFName.of('Page'))],
    ['a page that is not there', ({ branches }) => branches[1].lookup(PDFName.of('Kids'), PDFArray).push(PDFRef.of(9999))],
  ])('shows the pages that it signs: %s', async (_, change) => {
    const doc = await PDFDocument.create()
    const pages = [1, 2, 3, 4].map((width) => doc.addPage([width * 100, 400]))
    const [ref, root] = [doc.catalog.get(PDFName.of('Pages')), doc.catalog.Pages()]
    const branches = [pages.slice(0, 2), pages.slice(2, 3), pages.slice(3)].map((held) => {
      const node = doc.context.obj({ Type: 'Pages', Parent: ref, Kids: held.map((page) => page.ref), Count: held.length })
      const branch = doc.context.register(node)
      for (const page of held) page.node.set(PDFName.of('Parent'), branch)
      return { node, branch }
    })
    root.set(PDFName.of('Kids'), doc.context.obj(branches.map(({ branch }) => branch)))
    change({ pages: pages.map(({ node }) => node), branches: branches.map(({ node }) => node), root })
    const pdf = await normalizePdf(await doc.save({ useObjectStreams: false, addDefaultPage: false }))
    const shown = await getDocument({ data: pdf.slice(), verbosity: 0 }).promise
    const seen = await Promise.all(Array.from({ length: shown.numPages }, async (_, at) => (await shown.getPage(at + 1)).view[2]))
    expect(seen).toEqual([100, 200, 300, 400])
    expect((await PDFDocument.load(pdf, { updateMetadata: false })).getPages().map((page) => page.getWidth())).toEqual(seen)
  })

  // pdf.js takes the first page and how many there are from the first object in the file, when that has these.
  it.each(['a dictionary', 'a stream'])('shows the pages that it signs: other ones named at the start of the file, in %s', async (kind) => {
    const doc = await PDFDocument.create()
    const pages = [1, 2, 3].map((width) => doc.addPage([width * 100, 400]))
    const first = PDFRef.of(1)
    const was = doc.context.lookup(first)!
    const dict = kind === 'a stream' ? doc.context.obj({}) : (was as PDFDict)
    if (kind === 'a stream') {
      const moved = doc.context.register(was)
      expect(doc.catalog.get(PDFName.of('Pages'))).toBe(first)
      doc.catalog.set(PDFName.of('Pages'), moved)
      for (const { node } of pages) node.set(PDFName.of('Parent'), moved)
      doc.context.assign(first, PDFRawStream.of(dict, new Uint8Array(1)))
      doc.catalog.set(PDFName.of('Kept'), first)
    }
    const saved = async (length: number) => {
      for (const [key, value] of doc.context.obj({ Linearized: 1, L: length, H: [1, 1], O: pages[2].ref.objectNumber, E: 1, N: 2, T: 1 }).entries()) dict.set(key, value)
      return doc.save({ useObjectStreams: false, addDefaultPage: false })
    }
    const made = await saved((await saved(1000)).length)
    const seenIn = async (pdf: Uint8Array) => {
      const shown = await getDocument({ data: pdf.slice(), verbosity: 0 }).promise
      return Promise.all(Array.from({ length: shown.numPages }, async (_, at) => (await shown.getPage(at + 1)).view[2]))
    }
    expect(await seenIn(made)).toEqual([300, 200])
    expect(await seenIn(await normalizePdf(made))).toEqual([100, 200, 300])
  })

  // pdf.js looks an object up by its number alone, and reads the file again by its bytes when the generation doesn't fit.
  it.each([
    ['two objects with one number', '3 1', '3 0'],
    ['a generation longer than a list of objects has room for', '3 10000000', '4 0'],
    ['the number that no object has', '0 5', '4 0'],
  ])('refuses a file that would show other pages than it signs: %s', async (_, one, other) => {
    const page = (width: number) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} 400] >>`
    const objects = { '1 0': '<< /Type /Catalog /Pages 2 0 R >>', '2 0': `<< /Type /Pages /Kids [${one} R ${other} R] /Count 2 >>`, [other]: page(100), [one]: page(200) }
    const text = Object.entries(objects).map(([ref, object]) => `${ref} obj\n${object}\nendobj\n`)
    const pdf = new TextEncoder().encode(`%PDF-1.7\n${text.join('')}trailer\n<< /Size 5 /Root 1 0 R >>\n%%EOF`)
    await expect(normalizePdf(pdf)).rejects.toThrow('different things')
  })

  it('refuses a page tree that goes around', async () => {
    const doc = await PDFDocument.create()
    doc.addPage()
    doc.catalog.Pages().lookup(PDFName.of('Kids'), PDFArray).push(doc.catalog.get(PDFName.of('Pages'))!)
    await expect(normalizePdf(await doc.save({ useObjectStreams: false, addDefaultPage: false }))).rejects.toThrow('cannot be read')
  })

  it('signs a PDF whose form is broken in ways readers put up with', async () => {
    const { certificate, privateKey } = await signer('p-256')
    const forms: ((context: PDFContext) => unknown)[] = [
      () => 3,
      () => ({ Fields: 3 }),
      (context) => ({ Fields: [context.register(context.obj({ FT: 'Tx', T: 3 }))] }),
    ]
    for (const [at, form] of forms.entries()) {
      const pdf = await basePdf(false, ({ context, catalog }) => catalog.set(PDFName.of('AcroForm'), context.obj(form(context) as never)))
      await signAndCheck(`broken-form-${at}`, await normalizePdf(pdf), privateKey, [certificate])
    }
  })

  it('reports a changed byte in a signed range as invalid', async () => {
    const { certificate, privateKey } = await signer('rsa-3072')
    const { signed } = await signAndCheck('negative-base', await basePdf(false), privateKey, [certificate])
    signed[10] ^= 0x01 // inside the binary comment on line 2, so the file still parses
    const file = path.join(outDir, 'negative-range.pdf')
    writeFileSync(file, signed)
    const lines = pdfsigLines(file)
    expect(lines.some((line) => line.startsWith('Signature Validation:'))).toBe(true)
    expect(lines).not.toContain('Signature Validation: Signature is Valid.')
  })

  it('reports a changed byte inside /Contents as invalid', async () => {
    const { certificate, privateKey } = await signer('p-256')
    const { signed, contents, start } = await signAndCheck('negative-contents-base', await basePdf(false), privateKey, [
      certificate,
    ])
    const last = start + 2 * asn1js.fromBER(contents).offset // the last hex digit of the DER: the signature value
    signed[last] = signed[last] === 0x30 ? 0x31 : 0x30
    const file = path.join(outDir, 'negative-contents.pdf')
    writeFileSync(file, signed)
    const lines = pdfsigLines(file)
    expect(lines.some((line) => line.startsWith('Signature Validation:'))).toBe(true)
    expect(lines).not.toContain('Signature Validation: Signature is Valid.')
  })

  it('moves to 64 KiB when the CMS outgrows 16 KiB, and refuses more than 64 KiB', async () => {
    const { certificate, privateKey } = await signer('p-256')
    const extra = await Promise.all(
      Array.from({ length: 60 }, async () =>
        (await createSelfSignedCertificate({ name: 'Filler', email: 'filler@example.com', keyType: 'p-256' })).certificate,
      ),
    )
    const chain = [certificate, ...extra]
    expect(chain.reduce((sum, der) => sum + der.length, 0)).toBeGreaterThan(16 * 1024)
    const { signed } = await signAndCheck('retry-64k', await basePdf(false), privateKey, chain)
    const doc = await PDFDocument.load(signed, { updateMetadata: false })
    const fields = doc.catalog.lookup(PDFName.of('AcroForm'), PDFDict).lookup(PDFName.of('Fields'), PDFArray)
    const sig = fields.lookup(0, PDFDict).lookup(PDFName.of('V'), PDFDict)
    expect(sig.lookup(PDFName.of('Contents'), PDFHexString).asBytes()).toHaveLength(64 * 1024)

    const tooBig = [certificate, ...Array.from({ length: 200 }, () => extra[0])]
    const options = { privateKey, certificateChain: tooBig, sessionId: createSessionId(), signingTime: new Date() }
    await expect(signPdf(await basePdf(false), options)).rejects.toThrow('does not fit in 64 KiB')
  })

  it('refuses a session ID that is not 16 bytes, and an empty chain', async () => {
    const { certificate, privateKey } = await signer('p-256')
    const pdf = await basePdf(false)
    const options = { privateKey, certificateChain: [certificate], sessionId: createSessionId(), signingTime: new Date() }
    await expect(signPdf(pdf, { ...options, sessionId: new Uint8Array(8) })).rejects.toThrow('16 bytes')
    await expect(signPdf(pdf, { ...options, certificateChain: [] })).rejects.toThrow('chain')
  })
})

describe('password-protected PDFs (D4)', { timeout: 120_000 }, () => {
  it.each(['rc4-128', 'aes-128', 'aes-256'])('%s: opens with the user password, saves unencrypted, then signs', async (scheme) => {
    const encrypted = readFileSync(path.join(repoRoot, 'test', 'fixtures', 'encrypted', `${scheme}.pdf`))
    const { certificate, privateKey } = await signer('p-256')
    const options = { privateKey, certificateChain: [certificate], sessionId: createSessionId(), signingTime: new Date() }
    await expect(signPdf(encrypted, options)).rejects.toThrow('NEEDS PASSWORD') // never signs what it cannot read
    await expect(PDFDocument.load(encrypted, { password: 'not the password' })).rejects.toThrow('Password incorrect')

    const doc = await PDFDocument.load(encrypted, { password: USER_PASSWORD, updateMetadata: false })
    // pdf-lib unlinks /Encrypt from the trailer but would still save the dictionary, password verifiers
    // included, as an orphan object; the app's decrypt step has to drop it the same way.
    const { Encrypt } = (await PDFDocument.load(encrypted, { ignoreEncryption: true })).context.trailerInfo
    if (!(Encrypt instanceof PDFRef)) throw new Error('The fixture has no /Encrypt reference')
    doc.context.delete(Encrypt)
    expect(doc.getTitle()).toBe('Encrypted fixture')
    const contents = doc.getPage(0).node.Contents()
    const stream = contents instanceof PDFArray ? contents.lookup(0) : contents
    if (!(stream instanceof PDFRawStream)) throw new Error('The page has no content stream')
    expect(latin1(decodePDFRawStream(stream).decode())).toContain('BT') // streams decrypted, not just strings
    const saved = await doc.save({ useObjectStreams: false })
    const text = latin1(saved)
    expect(text).not.toContain('/Encrypt')
    expect(text).not.toMatch(/\/Filter\s*\/Standard/) // nothing left of the old security handler
    await signAndCheck(`encrypted-${scheme}`, await normalizePdf(saved), privateKey, [certificate])
  })
})
