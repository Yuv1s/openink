import { addCertificate, getCertificate, type CertificateRecord } from './lib/store'

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('')

/** What is wrong with a name or an email for a certificate, in plain words. */
export function problemWith({ name, email }: { name: string; email: string }): { name?: string; email?: string } {
  const length = [...name].length
  return {
    ...(!length ? { name: 'Enter your name.' } : length > 64 ? { name: 'Use 64 characters or fewer.' } : {}),
    ...(/^[!-?A-~]+@[!-?A-~]+$/.test(email) ? {} : { email: 'Enter an email like name@example.com.' }),
  }
}

/**
 * The certificate this device signs with, made the first time (D3, D6). The key is stored twice: a copy that can only
 * sign, and one for a backup, encrypted with a key kept beside it. So a script in OpenInk's own pages could read it out,
 * which the trust in this browser that D6 states allows for.
 */
export async function ownCertificate({ name, email }: { name: string; email: string }, signal: AbortSignal): Promise<CertificateRecord> {
  const known = await getCertificate()
  if (known) return known
  const { createSelfSignedCertificate } = await import('./lib/sign/certificate')
  const { certificate, keyPair } = await createSelfSignedCertificate({ name, email, keyType: 'rsa-3072' })
  const { subtle } = crypto
  const pkcs8 = await subtle.exportKey('pkcs8', keyPair.privateKey)
  const { algorithm } = keyPair.privateKey
  try {
    const signingKey = await subtle.importKey('pkcs8', pkcs8, algorithm as RsaHashedKeyAlgorithm, false, ['sign'])
    const deviceKey = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
    const nonce = crypto.getRandomValues(new Uint8Array(12))
    const ciphertext = await subtle.encrypt({ name: 'AES-GCM', iv: nonce }, deviceKey, pkcs8)
    const fingerprint = hex(await subtle.digest('SHA-256', certificate as Uint8Array<ArrayBuffer>))
    // Another tab may have made one meanwhile: the first one kept is the one both use.
    return await addCertificate({ kind: 'self', name, email, certificate, signingKey, deviceKey, encryptedKey: { nonce, ciphertext }, fingerprint }, signal)
  } finally {
    new Uint8Array(pkcs8).fill(0)
  }
}
