import * as asn1js from 'asn1js'
import { AlgorithmIdentifier, createCMSECDSASignature } from 'pkijs'

/** How a signature by `key` is named in X.509 and CMS. Throws for any key this module can't sign with. */
export function signatureAlgorithm(key: CryptoKey): AlgorithmIdentifier {
  const { name } = key.algorithm
  // ecdsa-with-SHA256 takes no parameters (RFC 5758 §3.2).
  if (name === 'ECDSA') return new AlgorithmIdentifier({ algorithmId: '1.2.840.10045.4.3.2' })
  // sha256WithRSAEncryption takes NULL parameters (RFC 4055 §5).
  if (name === 'RSASSA-PKCS1-v1_5' && (key.algorithm as RsaHashedKeyAlgorithm).hash.name === 'SHA-256') {
    return new AlgorithmIdentifier({ algorithmId: '1.2.840.113549.1.1.11', algorithmParams: new asn1js.Null() })
  }
  throw new Error('The signing key must be RSASSA-PKCS1-v1_5 with SHA-256, or ECDSA')
}

/** Signs `data` with SHA-256, in the encoding X.509 and CMS expect. */
export async function sign(key: CryptoKey, data: BufferSource): Promise<ArrayBuffer> {
  if (key.algorithm.name === 'RSASSA-PKCS1-v1_5') return crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, data)
  // WebCrypto returns ECDSA as raw r||s; X.509 and CMS need the DER Ecdsa-Sig-Value.
  return createCMSECDSASignature(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, data))
}
