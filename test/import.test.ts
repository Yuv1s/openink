import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { PDFDocument } from '@cantoo/pdf-lib'
import { Certificate } from 'pkijs'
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
