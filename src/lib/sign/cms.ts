import * as asn1js from 'asn1js'
import {
  AlgorithmIdentifier,
  Attribute,
  Certificate,
  ContentInfo,
  EncapsulatedContentInfo,
  IssuerAndSerialNumber,
  SignedAndUnsignedAttributes,
  SignedData,
  SignerInfo,
} from 'pkijs'
import { sign, signatureAlgorithm } from './signature'

const SHA256 = '2.16.840.1.101.3.4.2.1'
const ID_DATA = '1.2.840.113549.1.7.1'

/** A detached CAdES SignedData over `digest` (SHA-256 of the signed bytes), as DER. */
export async function createCms(
  digest: Uint8Array,
  privateKey: CryptoKey,
  certificateChain: readonly Uint8Array[],
): Promise<Uint8Array> {
  const certificates = certificateChain.map((der) => Certificate.fromBER(Uint8Array.from(der)))
  const leaf = certificates[0]
  const leafHash = await crypto.subtle.digest('SHA-256', Uint8Array.from(certificateChain[0]))
  const signedAttrs = new SignedAndUnsignedAttributes({
    type: 0,
    attributes: [
      new Attribute({ type: '1.2.840.113549.1.9.3', values: [new asn1js.ObjectIdentifier({ value: ID_DATA })] }),
      new Attribute({ type: '1.2.840.113549.1.9.4', values: [new asn1js.OctetString({ valueHex: digest })] }),
      // signing-certificate-v2 (RFC 5035) naming the leaf by its hash; hashAlgorithm is left out as SHA-256 is its default.
      new Attribute({
        type: '1.2.840.113549.1.9.16.2.47',
        values: [
          new asn1js.Sequence({
            value: [
              new asn1js.Sequence({
                value: [new asn1js.Sequence({ value: [new asn1js.OctetString({ valueHex: leafHash })] })],
              }),
            ],
          }),
        ],
      }),
    ],
  })
  const signedBytes = new Uint8Array(signedAttrs.toSchema().toBER())
  signedBytes[0] = 0x31 // RFC 5652 §5.4: the signature covers the attributes as a SET OF, not as the [0] they travel in
  const signerInfo = new SignerInfo({
    version: 1,
    sid: new IssuerAndSerialNumber({ issuer: leaf.issuer, serialNumber: leaf.serialNumber }),
    digestAlgorithm: new AlgorithmIdentifier({ algorithmId: SHA256 }),
    signedAttrs,
    signatureAlgorithm: signatureAlgorithm(privateKey),
    signature: new asn1js.OctetString({ valueHex: await sign(privateKey, signedBytes) }),
  })
  const signedData = new SignedData({
    version: 1,
    digestAlgorithms: [new AlgorithmIdentifier({ algorithmId: SHA256 })],
    encapContentInfo: new EncapsulatedContentInfo({ eContentType: ID_DATA }),
    certificates,
    signerInfos: [signerInfo],
  })
  const contentInfo = new ContentInfo({ contentType: ContentInfo.SIGNED_DATA, content: signedData.toSchema() })
  return new Uint8Array(contentInfo.toSchema().toBER())
}
