import * as asn1js from 'asn1js'
import { AltName, AttributeTypeAndValue, BasicConstraints, Certificate, Extension, GeneralName, Time, TimeType } from 'pkijs'
import { sign, signatureAlgorithm } from './signature'

export type KeyType = 'rsa-3072' | 'p-256'

export interface SelfSignedCertificate {
  /** DER. */
  certificate: Uint8Array
  /** Extractable, so the caller can back it up once and keep a non-extractable copy for signing (D6). */
  keyPair: CryptoKeyPair
}

const KEY_ALGORITHMS: Record<KeyType, RsaHashedKeyGenParams | EcKeyGenParams> = {
  'rsa-3072': { name: 'RSASSA-PKCS1-v1_5', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  'p-256': { name: 'ECDSA', namedCurve: 'P-256' },
}

// RFC 5280 §4.1.2.5: UTCTime through 2049, GeneralizedTime from 2050.
const time = (value: Date) =>
  new Time({ type: value.getUTCFullYear() < 2050 ? TimeType.UTCTime : TimeType.GeneralizedTime, value })

export async function createSelfSignedCertificate(subject: {
  name: string
  email: string
  keyType: KeyType
}): Promise<SelfSignedCertificate> {
  const { name, email, keyType } = subject
  // RFC 5280 caps a common name at 64 characters; rfc822Name is an IA5String, so ASCII only.
  if (name.trim() === '' || [...name].length > 64) throw new Error('The name must be 1 to 64 characters')
  if (!/^[!-?A-~]+@[!-?A-~]+$/.test(email)) throw new Error('The email address must be ASCII, with one @')

  const keyPair = await crypto.subtle.generateKey(KEY_ALGORITHMS[keyType], true, ['sign', 'verify'])
  const cert = new Certificate()
  cert.version = 2
  const serial = crypto.getRandomValues(new Uint8Array(16))
  serial[0] = (serial[0] & 0x7f) | 0x40 // positive, and no leading zero to strip, so DER keeps all 16 bytes
  cert.serialNumber = new asn1js.Integer({ valueHex: serial })
  const commonName = new AttributeTypeAndValue({ type: '2.5.4.3', value: new asn1js.Utf8String({ value: name }) })
  cert.subject.typesAndValues.push(commonName)
  cert.issuer.typesAndValues.push(commonName)
  const notBefore = new Date(Math.floor(Date.now() / 1000) * 1000)
  const notAfter = new Date(notBefore)
  notAfter.setUTCFullYear(notAfter.getUTCFullYear() + 10)
  cert.notBefore = time(notBefore)
  cert.notAfter = time(notAfter)
  // No extended key usage: absent means any purpose, which NSS (pdfsig) and Acrobat both accept for signing documents.
  cert.extensions = [
    new Extension({ extnID: '2.5.29.19', critical: true, extnValue: new BasicConstraints({}).toSchema().toBER() }),
    new Extension({
      extnID: '2.5.29.15', // keyUsage: digitalSignature and nonRepudiation
      critical: true,
      extnValue: new asn1js.BitString({ valueHex: new Uint8Array([0xc0]), unusedBits: 6 }).toBER(),
    }),
    new Extension({
      extnID: '2.5.29.17',
      extnValue: new AltName({ altNames: [new GeneralName({ type: 1, value: email })] }).toSchema().toBER(),
    }),
  ]
  await cert.subjectPublicKeyInfo.importKey(keyPair.publicKey)
  cert.signature = signatureAlgorithm(keyPair.privateKey)
  cert.signatureAlgorithm = signatureAlgorithm(keyPair.privateKey)
  const tbs = cert.encodeTBS().toBER()
  cert.tbsView = new Uint8Array(tbs)
  cert.signatureValue = new asn1js.BitString({ valueHex: await sign(keyPair.privateKey, tbs) })
  return { certificate: new Uint8Array(cert.toSchema().toBER()), keyPair }
}
