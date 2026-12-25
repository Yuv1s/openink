import * as asn1js from 'asn1js'
import {
  AlgorithmIdentifier,
  AuthenticatedSafe,
  CertBag,
  Certificate,
  ContentInfo,
  EncryptedContentInfo,
  EncryptedData,
  getCrypto,
  PBES2Params,
  PBKDF2Params,
  RSASSAPSSParams,
  PFX,
  PKCS8ShroudedKeyBag,
  PrivateKeyInfo,
  SafeContents,
} from 'pkijs'
import { CertificateError, MAX_CHAIN_BYTES, type CertificateProblem } from './problem'
import { sameBytes, signerOf, WEAK } from './verify'

function must(sure: unknown, reason: CertificateProblem): asserts sure {
  if (!sure) throw new CertificateError(reason)
}

export interface ImportedCertificate {
  /** DER, the signer's first and each one's issuer after it, as far as the file has them. */
  chain: Uint8Array[]
  /** The private key. Whoever takes it wipes it after use. */
  pkcs8: Uint8Array<ArrayBuffer>
  algorithm: RsaHashedImportParams | EcKeyImportParams
  /** As the certificate says, which nobody checked. */
  name: string
  email: string
  issuer?: string
  validTo: Date
}

export const MAX_BYTES = 1024 * 1024
const MAX_BAGS = 100
// The file says how often to hash the password. The browser does the first kind, and script the second, far slower.
const MAX_ROUNDS = 10_000_000
const MAX_MAC_ROUNDS = 100_000

const [DATA, ENCRYPTED_DATA] = ['1.2.840.113549.1.7.1', '1.2.840.113549.1.7.6']
const [PBES2, PBKDF2] = ['1.2.840.113549.1.5.13', '1.2.840.113549.1.5.12']
const MAC_HASHES = new Map([
  ['1.3.14.3.2.26', 'SHA-1'], // only checks the password here, which SHA-1 is still good for
  ['2.16.840.1.101.3.4.2.1', 'SHA-256'],
  ['2.16.840.1.101.3.4.2.2', 'SHA-384'],
  ['2.16.840.1.101.3.4.2.3', 'SHA-512'],
])
const CURVES = new Map([
  ['1.2.840.10045.3.1.7', 'P-256'],
  ['1.3.132.0.34', 'P-384'],
  ['1.3.132.0.35', 'P-521'],
])
const [RSA_KEY, EC_KEY] = ['1.2.840.113549.1.1.1', '1.2.840.10045.2.1']
const KEY_USAGE = '2.5.29.15'

/**
 * Reads the key and the certificates out of a .p12 or .pfx file, and checks that they can sign (D17). The file is from
 * outside, so what it asks for is held to limits before any of it is done. Throws CertificateError.
 */
export async function readCertificateFile(file: Uint8Array, password: string, now = new Date()): Promise<ImportedCertificate> {
  must(file.length <= MAX_BYTES, 'not-certificate')
  const keys: ReturnType<typeof keyIn>[] = []
  let certificates: Held[]
  try {
    certificates = await open(Uint8Array.from(file).buffer, Uint8Array.from(new TextEncoder().encode(password)).buffer, keys)
    must(keys.length === 1, 'no-key')
  } catch (error) {
    for (const { pkcs8 } of keys) pkcs8.fill(0)
    throw error instanceof CertificateError ? error : new CertificateError('not-certificate', { cause: error })
  }
  const [{ pkcs8, kind }] = keys
  try {
    const { algorithm, owns } = await signing(pkcs8, kind)
    const own = []
    for (const one of certificates) if (await owns(one.certificate)) own.push(one)
    must(own.length, 'no-match')
    // A renewed certificate can be beside the old one, for the same key: the one that lasts longest, of those that can sign now.
    const ready = ({ certificate }: Held) => Number(certificate.notBefore.value <= now && now <= certificate.notAfter.value && maySign(certificate))
    const [leaf] = own.sort((a, b) => ready(b) - ready(a) || byEnd(a, b))
    const chain = await chainFrom(leaf, certificates, now)
    // The signature holds them written anew, and names the first by the hash of its bytes, so they must come out the same.
    must(chain.every(({ certificate, der }) => sameBytes(new Uint8Array(certificate.toSchema().toBER()), der)), 'not-certificate')
    must(maySign(leaf.certificate), 'not-for-signing')
    const { notBefore, notAfter } = leaf.certificate
    if (now > notAfter.value) throw new CertificateError('expired', { when: notAfter.value })
    if (now < notBefore.value) throw new CertificateError('not-yet', { when: notBefore.value })
    const { name, email, issuer } = signerOf(leaf.certificate)
    return { chain: chain.map(({ der }) => der), pkcs8, algorithm, name, email, issuer, validTo: notAfter.value }
  } catch (error) {
    pkcs8.fill(0)
    throw error
  }
}

interface Held {
  certificate: Certificate
  der: Uint8Array
}

/** The certificates in the file, once its password is known to be right. Its keys go into `keys`, to be wiped also when this fails. */
async function open(file: ArrayBuffer, password: ArrayBuffer, keys: ReturnType<typeof keyIn>[]) {
  const pfx = PFX.fromBER(file)
  must(pfx.authSafe.contentType === DATA && pfx.macData, 'not-certificate')
  const content = bytesOf(pfx.authSafe.content)
  const { mac, macSalt, iterations = 1 } = pfx.macData
  const hashAlgorithm = MAC_HASHES.get(mac.digestAlgorithm.algorithmId)
  must(hashAlgorithm && iterations >= 1 && iterations <= MAX_MAC_ROUNDS, 'not-certificate')
  const right = await getCrypto(true).verifyDataStampedWithPassword({
    password,
    hashAlgorithm,
    salt: bytesOf(macSalt),
    iterationCount: iterations,
    contentToVerify: content,
    signatureToVerify: bytesOf(mac.digest),
  })
  must(right, 'wrong-password')

  const certificates: Held[] = []
  const { safeContents } = AuthenticatedSafe.fromBER(content)
  must(safeContents.length <= MAX_BAGS, 'not-certificate')
  let [rounds, bags] = [0, 0]
  const limited = (encryption: AlgorithmIdentifier) => must((rounds += roundsOf(encryption)) <= MAX_ROUNDS, 'not-certificate')
  for (const part of safeContents) {
    const contents = await opened(part, password, limited)
    let safeBags: SafeContents['safeBags'] = []
    try {
      safeBags = SafeContents.fromBER(contents).safeBags
      must((bags += safeBags.length) <= MAX_BAGS, 'not-certificate')
      for (const { bagValue } of safeBags) {
        if (bagValue instanceof PKCS8ShroudedKeyBag) {
          const { encryptionAlgorithm: contentEncryptionAlgorithm, encryptedData: encryptedContent } = bagValue
          limited(contentEncryptionAlgorithm)
          const encryptedContentInfo = new EncryptedContentInfo({ contentType: DATA, contentEncryptionAlgorithm, encryptedContent })
          keys.push(keyIn(await new EncryptedData({ encryptedContentInfo }).decrypt({ password })))
        } else if (bagValue instanceof PrivateKeyInfo) {
          keys.push(keyIn(bagValue.toSchema().toBER()))
        } else if (bagValue instanceof CertBag && bagValue.parsedValue instanceof Certificate) {
          certificates.push({ certificate: bagValue.parsedValue, der: new Uint8Array(bytesOf(bagValue.certValue)) })
        }
      }
    } finally {
      new Uint8Array(contents).fill(0)
      for (const { bagValue } of safeBags) if (bagValue instanceof PrivateKeyInfo) wipe(bagValue)
    }
  }
  return certificates
}

/** A private key and what kind it is. pkijs's own reader fails on a kind it doesn't know, so it couldn't be named. */
function keyIn(der: ArrayBuffer) {
  const pkcs8 = new Uint8Array(der)
  try {
    const { result } = asn1js.fromBER(der, { copyInput: false }) // or a second copy of the key would stay behind
    must(result instanceof asn1js.Sequence, 'not-certificate')
    return { pkcs8, kind: new AlgorithmIdentifier({ schema: result.valueBlock.value[1] }) }
  } catch (error) {
    pkcs8.fill(0)
    throw error
  }
}

/** Wipes a key that pkijs has read: where it was read from, and the copy that its parts were read from. */
function wipe({ privateKey, parsedKey }: PrivateKeyInfo) {
  privateKey.valueBlock.valueHexView.fill(0)
  const part = parsedKey && ('privateExponent' in parsedKey ? parsedKey.privateExponent : parsedKey.privateKey)
  if (part) new Uint8Array(part.valueBlock.valueHexView.buffer).fill(0)
}

/** A part of the file as it is without its password. */
async function opened({ contentType, content }: ContentInfo, password: ArrayBuffer, limited: (encryption: AlgorithmIdentifier) => void): Promise<ArrayBuffer> {
  if (contentType === DATA) return bytesOf(content)
  must(contentType === ENCRYPTED_DATA, 'not-certificate')
  const data = new EncryptedData({ schema: content })
  limited(data.encryptedContentInfo.contentEncryptionAlgorithm)
  return data.decrypt({ password })
}

/** How many rounds a part takes to open. Only today's encryption is taken. */
function roundsOf({ algorithmId, algorithmParams }: AlgorithmIdentifier) {
  must(algorithmId === PBES2, 'old-encryption')
  const { keyDerivationFunc } = new PBES2Params({ schema: algorithmParams })
  must(keyDerivationFunc.algorithmId === PBKDF2, 'not-certificate')
  const { iterationCount } = new PBKDF2Params({ schema: keyDerivationFunc.algorithmParams })
  must(iterationCount >= 1, 'not-certificate') // or it would make room for others
  return iterationCount
}

const bytesOf = (block: unknown): ArrayBuffer => {
  must(block instanceof asn1js.OctetString, 'not-certificate')
  return block.getValue()
}

function algorithmOf({ algorithmId, algorithmParams }: AlgorithmIdentifier) {
  const curve = algorithmId === EC_KEY && algorithmParams instanceof asn1js.ObjectIdentifier && CURVES.get(algorithmParams.valueBlock.toString())
  must(curve || algorithmId === RSA_KEY, 'unsupported-key')
  return curve ? { name: 'ECDSA', namedCurve: curve } : { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }
}

/** How the key signs, and whether a certificate is this key's: what the key has signed is checked with it. */
async function signing(pkcs8: Uint8Array<ArrayBuffer>, kind: AlgorithmIdentifier) {
  const algorithm = algorithmOf(kind)
  const key = await crypto.subtle.importKey('pkcs8', pkcs8, algorithm, false, ['sign']).catch((cause: unknown) => {
    throw new CertificateError('unsupported-key', { cause })
  })
  const { modulusLength = 0 } = key.algorithm as Partial<RsaHashedKeyAlgorithm>
  must(!modulusLength || modulusLength >= 2048, 'weak-key')
  must(modulusLength <= 8192, 'unsupported-key')
  const by = { name: algorithm.name, hash: 'SHA-256' }
  const text = crypto.getRandomValues(new Uint8Array(32))
  const signature = await crypto.subtle.sign(by, key, text)
  const owns = async ({ subjectPublicKeyInfo }: Certificate) => {
    try {
      const theirs = await crypto.subtle.importKey('spki', subjectPublicKeyInfo.toSchema().toBER(), algorithm, false, ['verify'])
      return await crypto.subtle.verify(by, theirs, signature, text)
    } catch {
      return false // another kind of key
    }
  }
  return { algorithm, owns }
}

const [RSA_PSS, DSA_SHA1] = ['1.2.840.113549.1.1.10', '1.2.840.10040.4.3']

/** Whether it was signed with SHA-1 or MD5. RSA-PSS names its hash beside it, and means SHA-1 when it doesn't. */
function isWeak({ algorithmId, algorithmParams }: AlgorithmIdentifier) {
  if (algorithmId !== RSA_PSS) return [...WEAK, DSA_SHA1].includes(algorithmId)
  const { hashAlgorithm } = new RSASSAPSSParams(algorithmParams ? { schema: algorithmParams } : {})
  return WEAK.includes(hashAlgorithm.algorithmId)
}

const byEnd = (a: Held, b: Held) => b.certificate.notAfter.value.getTime() - a.certificate.notAfter.value.getTime()

/**
 * What a certificate that comes back from a backup says, and how its key signs, once the two were seen to belong
 * together. Without the key, as when only a passphrase opens it, the certificate says what kind it is.
 */
export async function readKept(der: Uint8Array<ArrayBuffer>, pkcs8?: Uint8Array<ArrayBuffer>) {
  try {
    const certificate = Certificate.fromBER(der)
    must(sameBytes(new Uint8Array(certificate.toSchema().toBER()), der), 'not-certificate')
    const { algorithm, owns } = pkcs8 ? await signing(pkcs8, keyIn(pkcs8.buffer).kind) : { algorithm: algorithmOf(certificate.subjectPublicKeyInfo.algorithm), owns: undefined }
    must(!owns || (await owns(certificate)), 'no-match')
    return { algorithm, ...signerOf(certificate), validTo: certificate.notAfter.value.getTime() }
  } catch (error) {
    throw error instanceof CertificateError ? error : new CertificateError('not-certificate', { cause: error })
  }
}

/** The signer's certificate, then who issued it, and so on for as long as the file has them. The rest is left out. */
async function chainFrom(leaf: Held, all: readonly Held[], now: Date) {
  const chain: Held[] = []
  let size = 0
  const add = (one: Held) => {
    must((size += one.der.length) <= MAX_CHAIN_BYTES, 'not-certificate')
    chain.push(one)
  }
  add(leaf)
  // An issuer can have renewed its own certificate too: the one that lasts longest, of those that have begun.
  const begun = ({ certificate }: Held) => Number(certificate.notBefore.value <= now)
  const latest = all.toSorted((a, b) => begun(b) - begun(a) || byEnd(a, b))
  for (let last = leaf; !last.certificate.subject.isEqual(last.certificate.issuer); last = chain.at(-1)!) {
    // Its issuer's word for it is only as good as this. A root's signature of itself says nothing, so it isn't looked at.
    must(!isWeak(last.certificate.signatureAlgorithm), 'weak-signature')
    let issuer: Held | undefined
    for (const one of latest) {
      if (chain.includes(one) || !one.certificate.subject.isEqual(last.certificate.issuer)) continue
      if (!(await last.certificate.verify(one.certificate).catch(() => false))) continue
      issuer = one
      break
    }
    if (!issuer) break
    add(issuer)
  }
  return chain
}

/** Without a key usage a certificate is for anything (RFC 5280 §4.2.1.3). */
function maySign({ extensions }: Certificate) {
  const usage = extensions?.find(({ extnID }) => extnID === KEY_USAGE)
  if (!usage) return true
  const bits = usage.parsedValue as unknown
  return bits instanceof asn1js.BitString && ((bits.valueBlock.valueHexView[0] ?? 0) & 0xc0) !== 0 // digitalSignature or nonRepudiation
}
