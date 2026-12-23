import { afterEach, expect, it, vi } from 'vitest'
import { ownCertificate } from '../src/certificate'

vi.mock('../src/lib/store', () => ({ getCertificate: async () => undefined, addCertificate: async () => Promise.reject(new Error('full')) }))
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
