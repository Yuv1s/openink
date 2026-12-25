import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { PDFDocument } from '@cantoo/pdf-lib'
import { AuthenticatedSafe, Certificate, type ECPrivateKey, EncryptedData, PFX, PrivateKeyInfo, SafeBag, SafeContents } from 'pkijs'
import { expect, test, vi } from 'vitest'
import { readCertificateFile } from '../src/lib/sign/import'
import { createSessionId, normalizePdf, signPdf } from '../src/lib/sign'
import { CertificateError } from '../src/lib/sign/problem'
import { verifyPdf } from '../src/lib/sign/verify'
import { checkSignedPdf, outDir } from './helpers/pdftools'

// Made by fixtures/certificates/make.sh.
const file = (name: string) => new Uint8Array(readFileSync(new URL(`fixtures/certificates/${name}.p12`, import.meta.url)))
const PASSWORD = 'påss word 1'
const NOW = new Date('2026-12-24')
const read = (name: string, password = PASSWORD) => readCertificateFile(file(name), password, NOW)
const reason = (reading: Promise<unknown>) =>
  reading.then(
    () => 'none',
    (error: unknown) => (error instanceof CertificateError ? error.reason : error),
  )
const nameOf = (der: Uint8Array) => {
  const { subject } = Certificate.fromBER(Uint8Array.from(der))
  return (subject.typesAndValues.find(({ type }) => type === '2.5.4.3')!.value as { valueBlock: { value: string } }).valueBlock.value
}

test('reads a certificate with its issuers in order, and leaves out one that is not among them', async () => {
  const { chain, pkcs8, algorithm, ...rest } = await read('chain')
  expect(chain.map(nameOf)).toEqual(['Jané Doe', 'Example Middle', 'Example Root'])
  expect(rest).toEqual({ name: 'Jané Doe', email: 'jane@example.com', issuer: 'Example Middle', validTo: new Date('2099-12-31T23:59:59Z') })
  expect((await crypto.subtle.importKey('pkcs8', pkcs8, algorithm, false, ['sign'])).algorithm).toMatchObject({ modulusLength: 2048 })
})

test.each([
  ['p256', 'P-256'],
  ['p384', 'P-384'],
  ['p521', 'P-521'],
])('reads a %s key', async (name, namedCurve) => {
  const { chain, algorithm, issuer } = await read(name)
  expect(algorithm).toEqual({ name: 'ECDSA', namedCurve })
  expect([chain.length, issuer]).toEqual([1, undefined]) // self-signed
})

test.each(['chain', 'p256', 'p384', 'p521'])('signs with %s so that it checks out, issuers included', { timeout: 60_000 }, async (name) => {
  const { chain, pkcs8, algorithm, issuer } = await read(name)
  const privateKey = await crypto.subtle.importKey('pkcs8', pkcs8, algorithm, false, ['sign'])
  const doc = await PDFDocument.create()
  doc.addPage()
  const pdf = await normalizePdf(await doc.save())
  const signed = await signPdf(pdf, { privateKey, certificateChain: chain, sessionId: createSessionId(), signingTime: NOW })
  mkdirSync(outDir, { recursive: true })
  const written = path.join(outDir, `brought-${name}.pdf`)
  writeFileSync(written, signed)
  checkSignedPdf(written)
  expect((await verifyPdf(signed)).signatures).toMatchObject([{ status: 'valid', signer: { name: 'Jané Doe', email: 'jane@example.com', issuer } }])
  const text = Buffer.from(signed).toString('latin1').toLowerCase()
  for (const der of chain) expect(text).toContain(Buffer.from(der).toString('hex'))
})

test.each(['old-encryption', 'no-key', 'no-match', 'unsupported-key', 'weak-key', 'weak-signature', 'not-for-signing', 'expired', 'not-yet'])('refuses a file for %s', async (name) => {
  expect(await reason(read(name))).toBe(name)
})

test('refuses old encryption of the certificates alone', async () => {
  expect(await reason(read('old-certificates'))).toBe('old-encryption')
})

test.each(['weak-pss', 'weak-dsa'])('refuses SHA-1 in other kinds of signature: %s', async (name) => {
  expect(await reason(read(name))).toBe('weak-signature')
})

test("takes the issuer's certificate that is good now, wherever it is in the file", async () => {
  const { chain } = await read('renewed-issuer')
  expect(chain.map(nameOf)).toEqual(['Jané Doe', 'Example Middle'])
  expect(Certificate.fromBER(Uint8Array.from(chain[1])).notAfter.value).toEqual(new Date('2099-12-31T23:59:59Z'))
})

test('takes the certificate that can sign now, when others for the same key last longer', async () => {
  const { chain, validTo } = await read('renewed')
  expect(validTo).toEqual(new Date('2099-12-31T23:59:59Z'))
  expect(chain).toHaveLength(1)
})

test.each([
  ["it is not a certificate's", 0, 'no-match', 1],
  ['there is another', 1, 'no-key', 2],
  ['what comes after it is too much', 100, 'not-certificate', 1],
])('reads a key that is not locked by itself, and wipes it when %s', async (_, more, expected, read) => {
  const { privateKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign'])
  const pkcs8 = await crypto.subtle.exportKey('pkcs8', privateKey)
  const contents = (keys: number) => ({
    privacyMode: 0,
    value: new SafeContents({ safeBags: Array.from({ length: keys }, () => new SafeBag({ bagId: '1.2.840.113549.1.12.10.1.1', bagValue: PrivateKeyInfo.fromBER(pkcs8) })) }),
  })
  const pfx = new PFX({ parsedValue: { integrityMode: 0, authenticatedSafe: new AuthenticatedSafe({ parsedValue: { safeContents: [1, more].flatMap((keys) => (keys ? [contents(keys)] : [])) } }) } })
  const password = Uint8Array.from(new TextEncoder().encode(PASSWORD)).buffer
  await pfx.parsedValue!.authenticatedSafe!.makeInternalValues({ safeContents: more ? [{}, {}] : [{}] })
  await pfx.makeInternalValues({ password, iterations: 1, pbkdf2HashAlgorithm: 'SHA-256', hmacHashAlgorithm: 'SHA-256' })
  const filling = vi.spyOn(Uint8Array.prototype, 'fill')
  const opening = vi.spyOn(SafeContents, 'fromBER')
  expect(await reason(readCertificateFile(new Uint8Array(pfx.toSchema().toBER()), PASSWORD, NOW))).toBe(expected)
  const wiped = (filling.mock.contexts as Uint8Array[]).filter(({ length }) => length === pkcs8.byteLength)
  filling.mockRestore()
  expect(wiped).toHaveLength(read)
  expect(wiped.every((key) => key.every((byte) => !byte))).toBe(true)
  // Nor is it left in what it was read out of.
  const { calls, results } = opening.mock
  const bags = results.flatMap(({ value }) => (value as SafeContents).safeBags.map(({ bagValue }) => bagValue as PrivateKeyInfo))
  expect(bags).toHaveLength(1 + more)
  const left = [
    ...calls.map(([contents]) => contents as ArrayBuffer),
    ...bags.flatMap(({ privateKey, parsedKey }) => [privateKey.valueBlock.valueHexView, (parsedKey as ECPrivateKey).privateKey.valueBlock.valueHexView]),
  ]
  opening.mockRestore()
  expect(left.every((held) => Buffer.from(held as Uint8Array).every((byte) => !byte))).toBe(true)
})

test('wipes a key that it could not make out', async () => {
  const { decrypt } = EncryptedData.prototype
  let key = new Uint8Array()
  const decrypting = vi.spyOn(EncryptedData.prototype, 'decrypt').mockImplementation(async function (this: EncryptedData, ...args) {
    const opened = await decrypt.apply(this, args)
    try {
      PrivateKeyInfo.fromBER(opened)
    } catch {
      return opened // the certificates
    }
    key = new Uint8Array(opened)
    key[0] = 4 // no longer a list
    return opened
  })
  expect(await reason(read('p256'))).toBe('not-certificate')
  decrypting.mockRestore()
  expect(key.length).toBeGreaterThan(100)
  expect(key.every((byte) => !byte)).toBe(true)
})

test.each(['long-chain', 'long-alone', 'many-certificates'])('refuses a file with too much in it: %s', async (name) => {
  expect(await reason(read(name))).toBe('not-certificate')
})

test('says when it ended', async () => {
  await expect(read('expired')).rejects.toMatchObject({ when: new Date('2021-01-01T00:00:00Z') })
})

test('tells a wrong password from a file that is not one', async () => {
  expect(await reason(read('chain', 'pass word 1'))).toBe('wrong-password')
  expect(await reason(read('chain', ''))).toBe('wrong-password')
  const whole = file('chain')
  for (const bytes of [new Uint8Array(), new TextEncoder().encode('%PDF-1.7'), whole.subarray(0, 2000), new Uint8Array(1024 * 1024 + 1)]) {
    expect(await reason(readCertificateFile(bytes, PASSWORD, NOW))).toBe('not-certificate')
  }
  // Nothing tells whether such a file is whole.
  expect(await reason(read('no-mac'))).toBe('not-certificate')
})

test('does not start on more rounds than a real file has', async () => {
  const deriving = vi.spyOn(crypto.subtle, 'deriveKey')
  const rounds = () => deriving.mock.calls.reduce((sum, [how]) => sum + (how as Pbkdf2Params).iterations, 0)
  expect(await reason(read('many-rounds'))).toBe('not-certificate')
  expect(rounds()).toBe(0)
  // Its two parts take six million each, which is within the limit only one by one.
  expect(await reason(read('many-rounds-together'))).toBe('not-certificate')
  expect(rounds()).toBe(6_000_000) // and not the second part's
  deriving.mockRestore()
})
