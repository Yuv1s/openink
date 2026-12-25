import { readFileSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import { importCertificate, ownCertificate, signingKeyOf, unlock } from '../src/certificate'
import type { CertificateRecord } from '../src/lib/store'

const store = vi.hoisted(() => ({ replaceCertificate: vi.fn<(made: unknown, was?: string) => Promise<void>>(async () => {}) }))
vi.mock('../src/lib/store', () => ({ ...store, getCertificate: async () => undefined, addCertificate: async () => Promise.reject(new Error('full')) }))
afterEach(() => vi.restoreAllMocks())

it.each(['importKey', 'generateKey', 'encrypt', 'addCertificate'])('wipes the private key when %s fails', async (step) => {
  const { subtle } = crypto
  const exportKey = subtle.exportKey.bind(subtle) as (format: 'pkcs8', key: CryptoKey) => Promise<ArrayBuffer>
  let exported: ArrayBuffer | undefined
  vi.spyOn(subtle, 'exportKey').mockImplementation((async (format: 'pkcs8', key: CryptoKey) => {
    const bytes = await exportKey(format, key)
    if (format !== 'pkcs8') return bytes
    if (step !== 'addCertificate') vi.spyOn(subtle, step as 'encrypt').mockRejectedValue(new Error('full')) // the key itself is made by now
    return (exported = bytes)
  }) as typeof subtle.exportKey)
  await expect(ownCertificate({ name: 'Jane Doe', email: 'jane@example.com' }, new AbortController().signal)).rejects.toThrow('full')
  expect(exported!.byteLength).toBeGreaterThan(1000)
  expect(new Uint8Array(exported!).every((byte) => byte === 0)).toBe(true)
})

const file = new Blob([readFileSync(new URL('fixtures/certificates/chain.p12', import.meta.url))])
const bring = (passphrase: string) => importCertificate(file, 'påss word 1', passphrase, 'before')

it('keeps the key of a certificate that is brought under its passphrase, and forgets it with the page', async () => {
  const kept = await bring('Zoë’s long one')
  expect(store.replaceCertificate).toHaveBeenCalledWith(kept, 'before')
  expect(kept).toMatchObject({ kind: 'imported', name: 'Jané Doe', email: 'jane@example.com', issuer: 'Example Middle', validTo: Date.parse('2099-12-31T23:59:59Z') })
  expect(kept.issuers).toHaveLength(2)
  expect(Object.values(kept).some((value) => value instanceof CryptoKey)).toBe(false)
  expect(signingKeyOf(kept)).toMatchObject({ extractable: false, usages: ['sign'] })

  vi.resetModules()
  const reloaded = (await import('../src/certificate')) as { signingKeyOf: typeof signingKeyOf; unlock: typeof unlock }
  expect(reloaded.signingKeyOf(kept)).toBeUndefined()
  expect(await reloaded.unlock(kept, 'zoë’s long one')).toBe(false)
  expect(reloaded.signingKeyOf(kept)).toBeUndefined()
  // The same letter, typed as two.
  expect(await reloaded.unlock(kept, 'Zoë’s long one'.normalize('NFD'))).toBe(true)
  expect(reloaded.signingKeyOf(kept as CertificateRecord)).toMatchObject({ extractable: false, usages: ['sign'] })
})

it.each(['encrypt', 'importKey', 'replaceCertificate'])('wipes a key that is brought, and does not open it, when %s fails', async (step) => {
  const { subtle } = crypto
  const encrypt = subtle.encrypt.bind(subtle)
  let read: Uint8Array | undefined
  vi.spyOn(subtle, 'encrypt').mockImplementation(async (algorithm, key, data) => {
    read = data as Uint8Array
    expect(read.some((byte) => byte !== 0)).toBe(true)
    if (step === 'encrypt') throw new Error('full')
    const done = await encrypt(algorithm, key, data)
    if (step === 'importKey') vi.spyOn(subtle, 'importKey').mockRejectedValue(new Error('full'))
    return done
  })
  if (step === 'replaceCertificate') store.replaceCertificate.mockRejectedValueOnce(new Error('full'))
  await expect(bring('a long passphrase')).rejects.toThrow('full')
  expect(read!.length).toBeGreaterThan(1000)
  expect(read!.every((byte) => byte === 0)).toBe(true)
})
