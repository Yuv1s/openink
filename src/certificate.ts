import type { CertificateError } from './lib/sign/problem'
import { addCertificate, getCertificate, replaceCertificate, type BroughtCertificate, type CertificateRecord, type OwnCertificate } from './lib/store'

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('')

/** What is wrong with a name or an email for a certificate, in plain words. */
export function problemWith({ name, email }: { name: string; email: string }): { name?: string; email?: string } {
  const length = [...name].length
  return {
    ...(!length ? { name: 'Enter your name.' } : length > 64 ? { name: 'Use 64 characters or fewer.' } : {}),
    ...(/^[!-?A-~]+@[!-?A-~]+$/.test(email) ? {} : { email: 'Enter an email like name@example.com.' }),
  }
}

interface Person {
  name: string
  email: string
}

const { subtle } = crypto
const fingerprintOf = async (certificate: Uint8Array) => hex(await subtle.digest('SHA-256', certificate as Uint8Array<ArrayBuffer>))

/**
 * Makes a certificate (D3, D6). The key is stored twice: a copy that can only sign, and one for a backup, encrypted with
 * a key kept beside it. So a script in OpenInk's own pages could read it out, which the trust in this browser that D6
 * states allows for.
 */
async function make({ name, email }: Person): Promise<OwnCertificate> {
  const { createSelfSignedCertificate } = await import('./lib/sign/certificate')
  const { certificate, keyPair } = await createSelfSignedCertificate({ name, email, keyType: 'rsa-3072' })
  const pkcs8 = await subtle.exportKey('pkcs8', keyPair.privateKey)
  const { algorithm } = keyPair.privateKey
  try {
    const signingKey = await subtle.importKey('pkcs8', pkcs8, algorithm as RsaHashedKeyAlgorithm, false, ['sign'])
    const deviceKey = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
    const nonce = crypto.getRandomValues(new Uint8Array(12))
    const ciphertext = await subtle.encrypt({ name: 'AES-GCM', iv: nonce }, deviceKey, pkcs8)
    return { kind: 'self', name, email, certificate, signingKey, deviceKey, encryptedKey: { nonce, ciphertext }, fingerprint: await fingerprintOf(certificate) }
  } finally {
    new Uint8Array(pkcs8).fill(0)
  }
}

/** The certificate this device signs with, made the first time. */
export async function ownCertificate(person: Person, signal: AbortSignal): Promise<CertificateRecord> {
  // Another tab may make one meanwhile: the first one kept is the one both use.
  return (await getCertificate()) ?? addCertificate(await make(person), signal)
}

/** Makes a new certificate in place of the one with the fingerprint `was`, which is then gone. */
export async function renewCertificate(person: Person, was: string | undefined): Promise<OwnCertificate> {
  const made = await make(person)
  await replaceCertificate(made, was)
  return made
}

/** The keys of certificates that were brought, by fingerprint, once their passphrase was given. Gone with this page (D6). */
const unlocked = new Map<string, CryptoKey>()

/** A key from a passphrase, as D6 has it for imported keys and backups. */
async function keyFrom(passphrase: string, salt: Uint8Array<ArrayBuffer>) {
  // The same letter can be typed as one character or as two.
  const typed = await subtle.importKey('raw', new TextEncoder().encode(passphrase.normalize('NFC')), 'PBKDF2', false, ['deriveKey'])
  return subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 600_000 }, typed, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

/**
 * Takes the certificate in a .p12 or .pfx file in place of the one with the fingerprint `was`, or of none. Its key is
 * kept under the passphrase, which is then asked for once in every page that signs. Throws CertificateError for a file
 * that can't be used.
 */
export async function importCertificate(file: Blob, password: string, passphrase: string, was: string | undefined): Promise<BroughtCertificate> {
  const { MAX_BYTES, readCertificateFile } = await import('./lib/sign/import')
  // One that is too large isn't read whole only to be refused.
  const { pkcs8, chain, validTo, ...said } = await readCertificateFile(new Uint8Array(await file.slice(0, MAX_BYTES + 1).arrayBuffer()), password)
  try {
    const [salt, nonce] = [16, 12].map((length) => crypto.getRandomValues(new Uint8Array(length)))
    const ciphertext = await subtle.encrypt({ name: 'AES-GCM', iv: nonce }, await keyFrom(passphrase, salt), pkcs8)
    const signingKey = await subtle.importKey('pkcs8', pkcs8, said.algorithm, false, ['sign'])
    const [certificate, ...issuers] = chain
    const fingerprint = await fingerprintOf(certificate)
    const record: BroughtCertificate = { kind: 'imported', ...said, certificate, issuers, validTo: validTo.getTime(), encryptedKey: { salt, nonce, ciphertext }, fingerprint }
    await replaceCertificate(record, was)
    unlocked.set(fingerprint, signingKey)
    return record
  } finally {
    pkcs8.fill(0)
  }
}

/** The key to sign with, or undefined while it needs its passphrase. */
export const signingKeyOf = (certificate: CertificateRecord) => (certificate.kind === 'self' ? certificate.signingKey : unlocked.get(certificate.fingerprint))

/** Opens the key of a certificate that was brought, until this page goes. False when it isn't the right passphrase. */
export async function unlock({ fingerprint, algorithm, encryptedKey: { salt, nonce, ciphertext } }: BroughtCertificate, passphrase: string): Promise<boolean> {
  const key = await keyFrom(passphrase, salt)
  const pkcs8 = await subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, ciphertext).catch((error: unknown) => {
    if (error instanceof DOMException && error.name === 'OperationError') return undefined
    throw error
  })
  if (!pkcs8) return false
  try {
    unlocked.set(fingerprint, await subtle.importKey('pkcs8', pkcs8, algorithm, false, ['sign']))
    return true
  } finally {
    new Uint8Array(pkcs8).fill(0)
  }
}

/** Whether it is past its last day. shortcut: one OpenInk made isn't looked at, as it lasts ten years; do so before 2036. */
export const hasEnded = (certificate: CertificateRecord) => certificate.kind === 'imported' && certificate.validTo < Date.now()

/** The day of a moment, in words. */
export const day = (when: Date | number | undefined) => (when === undefined ? '' : new Date(when).toLocaleDateString('en', { dateStyle: 'long' }))

/** Why a certificate file can't be used, and what to do, in plain words. */
export function whyNotCertificate({ reason, when }: CertificateError): string {
  switch (reason) {
    case 'not-certificate':
      return "OpenInk can't read this as a certificate. Choose a .p12 or .pfx file that has a password."
    case 'wrong-password':
      return "Wrong password. It's the one that was set when the file was made."
    case 'old-encryption':
      return 'This file uses old encryption. Export it again with AES-256.'
    case 'no-key':
      return 'This file should hold exactly one private key. Export your certificate again, with its own key and no others.'
    case 'no-match':
      return "The private key in this file doesn't belong to any certificate in it. Export them again together."
    case 'unsupported-key':
      return "OpenInk can't sign with this kind of key. It takes RSA up to 8,192 bits, P-256, P-384 and P-521."
    case 'weak-key':
      return "This certificate's key is too short to be safe. OpenInk needs RSA of at least 2,048 bits."
    case 'weak-signature':
      return 'This certificate was issued with SHA-1 or MD5, which are no longer safe. Ask whoever issued it for a new one.'
    case 'not-for-signing':
      return "This certificate isn't meant for signing. Ask whoever issued it for one that is."
    case 'expired':
      return `This certificate ended on ${day(when)}. Ask whoever issued it for a new one.`
    case 'not-yet':
      return `This certificate only starts on ${day(when)}. If that has passed, check the date on this device.`
  }
}
