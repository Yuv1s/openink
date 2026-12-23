import { deflateSync } from 'node:zlib'
import * as asn1js from 'asn1js'
import {
  AlgorithmIdentifier,
  Attribute,
  AttributeTypeAndValue,
  Certificate,
  ContentInfo,
  createCMSECDSASignature,
  EncapsulatedContentInfo,
  IssuerAndSerialNumber,
  RSASSAPSSParams,
  SignedAndUnsignedAttributes,
  SignedData,
  SignerInfo,
} from 'pkijs'

// Writes PDFs by hand, as other tools or an attacker would, and signs them with whatever it is told to.

const OIDS = {
  'SHA-1': '1.3.14.3.2.26',
  'SHA-256': '2.16.840.1.101.3.4.2.1',
  'SHA-384': '2.16.840.1.101.3.4.2.2',
  'SHA-512': '2.16.840.1.101.3.4.2.3',
}
type Hash = keyof typeof OIDS
const DATA = '1.2.840.113549.1.7.1'

export interface Signer {
  certificate: Uint8Array
  privateKey: CryptoKey
}

type KeyKind = 'rsa-1024' | 'rsa-2048' | 'pss-2048' | 'P-256' | 'P-384' | 'P-521'

const algorithmOf = (kind: KeyKind, hash: Hash) =>
  kind.startsWith('P-')
    ? { name: 'ECDSA', namedCurve: kind }
    : { name: kind.startsWith('pss') ? 'RSA-PSS' : 'RSASSA-PKCS1-v1_5', modulusLength: Number(kind.slice(4)), publicExponent: new Uint8Array([1, 0, 1]), hash }

function signatureAlgorithmOf(key: CryptoKey, hash: Hash): AlgorithmIdentifier {
  const at = Object.keys(OIDS).indexOf(hash) - 1
  if (key.algorithm.name === 'ECDSA') return new AlgorithmIdentifier({ algorithmId: at < 0 ? '1.2.840.10045.4.1' : `1.2.840.10045.4.3.${2 + at}` })
  if (key.algorithm.name === 'RSA-PSS') {
    const hashAlgorithm = new AlgorithmIdentifier({ algorithmId: OIDS[hash], algorithmParams: new asn1js.Null() })
    const maskGenAlgorithm = new AlgorithmIdentifier({ algorithmId: '1.2.840.113549.1.1.8', algorithmParams: hashAlgorithm.toSchema() })
    return new AlgorithmIdentifier({
      algorithmId: '1.2.840.113549.1.1.10',
      algorithmParams: new RSASSAPSSParams({ hashAlgorithm, maskGenAlgorithm, saltLength: 32 }).toSchema(),
    })
  }
  return new AlgorithmIdentifier({ algorithmId: `1.2.840.113549.1.1.${at < 0 ? 5 : 11 + at}`, algorithmParams: new asn1js.Null() })
}

async function rawSign(key: CryptoKey, hash: Hash, data: Uint8Array<ArrayBuffer>): Promise<ArrayBuffer> {
  const made = await crypto.subtle.sign({ name: key.algorithm.name, hash, saltLength: 32 } as AlgorithmIdentifierLike, key, data)
  return key.algorithm.name === 'ECDSA' ? createCMSECDSASignature(made) : made
}
type AlgorithmIdentifierLike = Parameters<typeof crypto.subtle.sign>[0]

/** A signer with a certificate from `issuer`, or from themself. */
export async function makeSigner(name: string, kind: KeyKind = 'P-256', { hash = 'SHA-256' as Hash, issuer = undefined as string | undefined } = {}): Promise<Signer> {
  const pair = (await crypto.subtle.generateKey(algorithmOf(kind, hash), true, ['sign', 'verify'])) as CryptoKeyPair
  const certificate = new Certificate({ version: 2, serialNumber: new asn1js.Integer({ value: 7 }) })
  const named = (value: string) => new AttributeTypeAndValue({ type: '2.5.4.3', value: new asn1js.Utf8String({ value }) })
  certificate.subject.typesAndValues.push(named(name))
  certificate.issuer.typesAndValues.push(named(issuer ?? name))
  certificate.notBefore.value = new Date('2026-01-01')
  certificate.notAfter.value = new Date('2036-01-01')
  await certificate.subjectPublicKeyInfo.importKey(pair.publicKey)
  certificate.signature = signatureAlgorithmOf(pair.privateKey, hash)
  certificate.signatureAlgorithm = signatureAlgorithmOf(pair.privateKey, hash)
  const tbs = certificate.encodeTBS().toBER()
  certificate.tbsView = new Uint8Array(tbs)
  certificate.signatureValue = new asn1js.BitString({ valueHex: await rawSign(pair.privateKey, hash, new Uint8Array(tbs)) })
  return { certificate: new Uint8Array(certificate.toSchema().toBER()), privateKey: pair.privateKey }
}

export interface CmsOptions {
  hash?: Hash
  /** Leaves out the attribute that names the certificate. */
  unnamed?: boolean
  /** Names this certificate in place of the signer's. */
  names?: Uint8Array
  /** Leaves out every signed attribute. */
  bare?: boolean
  /** Puts the digest in twice. */
  twice?: boolean
}

export async function makeCms(covered: Uint8Array, { certificate, privateKey }: Signer, { hash = 'SHA-256', unnamed, names, bare, twice }: CmsOptions = {}) {
  const leaf = Certificate.fromBER(Uint8Array.from(certificate))
  const digest = await crypto.subtle.digest(hash, Uint8Array.from(covered))
  const named = await crypto.subtle.digest('SHA-256', Uint8Array.from(names ?? certificate))
  const inside = (value: asn1js.AsnType) => new asn1js.Sequence({ value: [value] })
  const attributes = [
    new Attribute({ type: '1.2.840.113549.1.9.3', values: [new asn1js.ObjectIdentifier({ value: DATA })] }),
    ...Array.from({ length: twice ? 2 : 1 }, () => new Attribute({ type: '1.2.840.113549.1.9.4', values: [new asn1js.OctetString({ valueHex: digest })] })),
    ...(unnamed ? [] : [new Attribute({ type: '1.2.840.113549.1.9.16.2.47', values: [inside(inside(inside(new asn1js.OctetString({ valueHex: named }))))] })]),
  ]
  const signedAttrs = bare ? undefined : new SignedAndUnsignedAttributes({ type: 0, attributes })
  const signedBytes = signedAttrs ? new Uint8Array(signedAttrs.toSchema().toBER()) : Uint8Array.from(covered)
  if (signedAttrs) signedBytes[0] = 0x31
  const digestAlgorithm = new AlgorithmIdentifier({ algorithmId: OIDS[hash] })
  const data = new SignedData({
    version: 1,
    digestAlgorithms: [digestAlgorithm],
    encapContentInfo: new EncapsulatedContentInfo({ eContentType: DATA }),
    certificates: [leaf],
    signerInfos: [
      new SignerInfo({
        version: 1,
        sid: new IssuerAndSerialNumber({ issuer: leaf.issuer, serialNumber: leaf.serialNumber }),
        digestAlgorithm,
        ...(signedAttrs && { signedAttrs }),
        signatureAlgorithm: signatureAlgorithmOf(privateKey, hash),
        signature: new asn1js.OctetString({ valueHex: await rawSign(privateKey, hash, signedBytes) }),
      }),
    ],
  })
  return new Uint8Array(new ContentInfo({ contentType: ContentInfo.SIGNED_DATA, content: data.toSchema() }).toSchema().toBER())
}

export const chars = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1')
export const bytesOf = (text: string) => new Uint8Array(Buffer.from(text, 'latin1'))

const ROOM = 6000
const HOLE = '**********'

/** The body of a signature dictionary, to be filled in by `seal`. */
export const signatureDict = (extra = '', subFilter = 'adbe.pkcs7.detached') =>
  `<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /${subFilter} /ByteRange [0 ${HOLE} ${HOLE} ${HOLE}] /Contents <${'0'.repeat(ROOM)}> /M (D:20261201093000+05'30') ${extra} >>`

export interface UpdateOptions {
  /** The index: a table, a stream, or a stream with every object but signatures packed in an object stream. */
  index?: 'table' | 'stream' | 'packed'
  /** More for the trailer. */
  trailer?: string
  /** /Prev, when it isn't the last index. */
  prev?: number | string
  /** More entries for the table, as text. */
  entries?: string
}

/** A PDF, or one more state of one: its objects as text, by number, then its index. */
export function update(before: string, objects: Record<number, string>, { index = 'table', trailer = '', prev, entries = '' }: UpdateOptions = {}): string {
  let out = before || '%PDF-1.7\n%\xe2\xe3\xcf\xd3\n'
  const lastIndex = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(before)?.[1]
  const [size, chain] = [100, prev ?? lastIndex]
  const ends = `/Size ${size} /Root 1 0 R ${chain === undefined ? '' : `/Prev ${chain} `}${trailer}`
  const numbers = Object.keys(objects).map(Number)
  const packed = index === 'packed' ? numbers.filter((num) => !objects[num].includes('/ByteRange') && !objects[num].includes('stream')) : []
  const at = new Map<number, number>()
  const put = (num: number, body: string) => {
    at.set(num, out.length)
    out += `${num} 0 obj\n${body}\nendobj\n`
  }
  for (const num of numbers) if (!packed.includes(num)) put(num, objects[num])
  if (index === 'table') {
    const start = out.length
    const rows = numbers.map((num) => `${num} 1\n${String(at.get(num)).padStart(10, '0')} 00000 n \n`)
    out += `xref\n${before ? '' : '0 1\n0000000000 65535 f \n'}${rows.join('')}${entries}trailer\n<< ${ends} >>\nstartxref\n${start}\n%%EOF\n`
    return out
  }
  const flate = (content: string, dict: string) => {
    const data = chars(deflateSync(bytesOf(content)))
    return `<< ${dict} /Filter /FlateDecode /Length ${data.length} >>\nstream\n${data}\nendstream`
  }
  const packedIn = 90 + (before.match(/\/ObjStm/g)?.length ?? 0)
  if (packed.length) {
    let offset = 0
    const header = packed.map((num) => {
      const place = `${num} ${offset}`
      offset += objects[num].length + 1
      return place
    })
    const first = `${header.join(' ')} `
    put(packedIn, flate(first + packed.map((num) => objects[num]).join(' '), `/Type /ObjStm /N ${packed.length} /First ${first.length}`))
  }
  const start = out.length
  const self = 80 + (before.match(/\/XRef /g)?.length ?? 0)
  at.set(self, start)
  const all = [...at.keys(), ...packed].sort((a, b) => a - b)
  // Each row takes the one above from itself, as most tools write them.
  let above = [0, 0, 0, 0, 0, 0]
  const rows = all.map((num) => {
    const place = at.get(num)
    const [kind, a, b] = place === undefined ? [2, packedIn, packed.indexOf(num)] : [1, place, 0]
    const row = [kind, a >> 24, (a >> 16) & 255, (a >> 8) & 255, a & 255, b]
    const filtered = row.map((byte, i) => (byte - above[i]) & 255)
    above = row
    return String.fromCharCode(2, ...filtered)
  })
  const dict = `/Type /XRef /W [1 4 1] /Index [${all.map((num) => `${num} 1`).join(' ')}] /DecodeParms << /Predictor 12 /Columns 6 >> ${ends}`
  return `${out}${self} 0 obj\n${flate(rows.join(''), dict)}\nendobj\nstartxref\n${start}\n%%EOF\n`
}

/** Fills in the one signature still open, over the whole file as it is. */
export async function seal(pdf: string, signer: Signer, options?: CmsOptions): Promise<string> {
  const range = `[0 ${HOLE} ${HOLE} ${HOLE}]`
  const start = pdf.indexOf(`<${'0'.repeat(ROOM)}>`)
  const end = start + ROOM + 2
  if (start < 0 || !pdf.includes(range)) throw new Error('Nothing to seal')
  const ready = pdf.replace(range, `[0 ${start} ${end} ${pdf.length - end}]`.padEnd(range.length))
  const cms = Buffer.from(await makeCms(bytesOf(ready.slice(0, start) + ready.slice(end)), signer, options)).toString('hex')
  if (cms.length > ROOM) throw new Error('No room')
  return `${ready.slice(0, start + 1)}${cms.padEnd(ROOM, '0')}${ready.slice(end - 1)}`
}

export const page = (text: string, extra = '') => ({
  2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  3: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F 5 0 R >> >> ${extra} >>`,
  4: content(text),
  5: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
})
export function content(text: string) {
  const drawn = `BT /F 18 Tf 20 100 Td (${text}) Tj ET`
  return `<< /Length ${drawn.length} >>\nstream\n${drawn}\nendstream`
}
export const catalog = (fields: string, extra = '') => `<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [${fields}] /SigFlags 3 >> ${extra} >>`
export const field = (name: string, value: number) =>
  `<< /Type /Annot /Subtype /Widget /FT /Sig /T (${name}) /V ${value} 0 R /Rect [0 0 0 0] /F 132 /P 3 0 R >>`

/** One page with one signature: objects 1 to 7, the signature being 7. */
export const signedObjects = (text = 'Pay 100', dict = signatureDict()): Record<number, string> => ({
  1: catalog('6 0 R'),
  ...page(text, '/Annots [6 0 R]'),
  6: field('Signature1', 7),
  7: dict,
})
