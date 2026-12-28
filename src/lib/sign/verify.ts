import { PDFHexString, PDFString } from '@cantoo/pdf-lib'
import * as asn1js from 'asn1js'
import {
  Certificate,
  ContentInfo,
  createECDSASignatureFromCMS,
  GeneralName,
  IssuerAndSerialNumber,
  RSASSAPSSParams,
  SignedData,
  type RelativeDistinguishedNames,
  type SignerInfo,
} from 'pkijs'
import { readable } from '../outside'
import { charsOf, isCount, isName, namedIndexes, need, Ref, StrictPdf, Text, Unclear, type Dict, type Value } from './strict'

export type Status = 'valid' | 'changed' | 'invalid' | 'unknown'

/** What is known of one signature (D8, D9, D29). All text is from outside. */
export interface CheckedSignature {
  status: Status
  /** Why it couldn't be checked, where that can be said. */
  why?: 'unsupported' | 'weak'
  /**
   * What came after a signature that checks out: only more signatures that do too, something nobody signed, or a
   * change that took this signature off the document's list.
   */
  later?: 'signed' | 'unsigned' | 'removed'
  /** Which state of the file it covers, out of how many. */
  covers?: { state: number; of: number }
  /** As its certificate says, which nobody checked. Only there when that certificate's key made the signature. */
  signer?: { name: string; email: string; /** Absent when they made it themselves. */ issuer?: string }
  /** As the signer says, in milliseconds. Like the place and the ID, only there when what they signed is unchanged. */
  time?: number
  /** Whether that time is outside of the certificate's own dates. */
  outdated?: true
  location?: string
  sessionId?: Uint8Array
}

export interface Checked {
  signatures: CheckedSignature[]
  /** Why the whole file couldn't be checked. */
  problem?: Unclear['reason']
  /** It says that it asks people to sign, however that is written. */
  asks?: true
}

/** It is put together well, but uses something OpenInk doesn't check, or that is no longer safe. */
class Unsupported extends Error {
  readonly why: NonNullable<CheckedSignature['why']>

  constructor(why: Unsupported['why'] = 'unsupported') {
    super(`Can't check: ${why}`)
    this.why = why
  }
}

function supported(sure: unknown): asserts sure {
  if (!sure) throw new Unsupported()
}

const MAX_SIGNATURES = 100
const MAX_FIELDS = 100_000

/**
 * Finds a PDF's digital signatures and checks each one. Only what is understood in full is ever called valid or
 * changed; anything else is unknown. Nothing leaves the device, so nobody's identity is checked (D9).
 */
export async function verifyPdf(bytes: Uint8Array): Promise<Checked> {
  const found: (Placed & { removed: boolean })[] = []
  let updates: number[]
  let asks: true | undefined
  try {
    updates = []
    // An update can take a signature off the list, and whoever checks the file should still hear of it.
    const pdf = await StrictPdf.open(bytes)
    for (const state of pdf.states()) {
      const removed = updates.length > 0
      updates.push(state.sections[0].offset)
      if ((await state.dict(state.trailer.get('Root')))?.has('OpenInkRequest')) asks = true
      for (const placed of await placedSignatures(state)) {
        if (!removed || !found.some(({ at }) => at?.start === placed.at?.start)) found.push({ ...placed, removed })
      }
      need(found.length <= MAX_SIGNATURES)
    }
    // A new index can also skip the save that was signed. The end of that save is still in the file, and names its index.
    for (const index of namedIndexes(bytes)) {
      if (updates.includes(index)) continue
      // One that can't be read was never a save of this file, such as the end of a PDF attached to it.
      const skipped = await StrictPdf.open(bytes, index).then(placedSignatures).catch(() => [])
      for (const placed of skipped) if (!found.some(({ at }) => at?.start === placed.at?.start)) found.push({ ...placed, removed: true })
      need(found.length <= MAX_SIGNATURES)
    }
    // Another reader may show one that isn't on the document's list, so it can't be said that there is none.
    need(found.length || !(await pdf.hasRange()))
  } catch (error) {
    return { signatures: [], problem: error instanceof Unclear ? error.reason : 'unclear', asks }
  }
  const checks: { signature: CheckedSignature; end?: number; kept?: boolean; removed?: boolean }[] = []
  for (const placed of found) {
    const signature: CheckedSignature = { status: 'unknown' }
    try {
      const { covered, cms, end, index } = await rangeOf(bytes, placed)
      signature.status = await checkCms(cms, covered, placed.dict, signature)
      if (signature.status === 'valid') Object.assign(signature, said(placed.dict))
      // The state it covers must be one that the file was built on. An index hidden in it could have taken its place.
      const kept = updates.find((at) => at < end) === index
      checks.push({ signature, end, kept, removed: placed.removed })
    } catch (error) {
      if (error instanceof Unsupported) signature.why = error.why
      checks.push({ signature })
    }
  }

  const ends = checks.flatMap(({ signature, end, kept }) => (signature.status === 'valid' && kept ? [end!] : [])).sort((a, b) => a - b)
  for (const { signature, end, kept, removed } of checks) {
    if (end === undefined) continue
    if (kept) signature.covers = { state: updates.filter((at) => at < end).length, of: updates.length }
    if (signature.status !== 'valid' || end === bytes.length) continue
    signature.status = 'changed'
    if (removed) {
      signature.later = 'removed'
      continue
    }
    const after = ends.filter((other) => other > end)
    const between = [end, ...after].map((from, i) => updates.filter((at) => at >= from && at < (after[i] ?? Infinity)).length)
    // One update for each later signature, and none after the last, which covers the file to its end.
    signature.later = kept && after.at(-1) === bytes.length && between.every((count, i) => count === (i < after.length ? 1 : 0)) ? 'signed' : 'unsigned'
  }
  return { signatures: checks.map(({ signature }) => signature), asks }
}

interface Placed {
  dict: Dict
  /** Absent when it is packed in a stream, where no range of the file can be its own. */
  at?: { start: number; end: number }
}

/** The signatures that the document's form holds, in its order. */
async function placedSignatures(pdf: StrictPdf): Promise<Placed[]> {
  const root = await pdf.dict(pdf.trailer.get('Root'))
  need(root)
  // Some files have a form that isn't one, or a list that isn't one. No reader finds a field there.
  const form = await pdf.dict(root.get('AcroForm'))
  const listed = (await pdf.find(form?.get('Fields'))).value
  if (!Array.isArray(listed)) return []

  const placed: Placed[] = []
  const seen = new Set<number>()
  let visits = 0
  const toVisit = listed.map((field) => ({ field, type: null as Value, held: null as Value })).reverse()
  while (toVisit.length) {
    need(++visits <= MAX_FIELDS)
    const { field, ...inherited } = toVisit.pop()!
    if (field instanceof Ref) {
      need(!seen.has(field.num)) // in two places, it could be read as two fields
      seen.add(field.num)
    }
    const { value: dict } = await pdf.find(field)
    if (dict === null) continue // readers skip a field that isn't there
    need(dict instanceof Map)
    const type = (await pdf.find(dict.get('FT') ?? inherited.type)).value
    const held = dict.get('V') ?? inherited.held
    const signature = isName(type, 'Sig') ? await pdf.find(held) : undefined
    if (signature && signature.value !== null) {
      need(signature.value instanceof Map && !signature.stream && placed.length < MAX_SIGNATURES)
      const { at } = signature
      if (!at || !placed.some((other) => other.at?.start === at.start)) placed.push({ dict: signature.value, at })
      continue
    }
    const kids = (await pdf.find(dict.get('Kids'))).value
    if (kids === null) continue
    need(Array.isArray(kids) && toVisit.length + kids.length <= MAX_FIELDS)
    for (const kid of kids.toReversed()) toVisit.push({ field: kid, type, held })
  }
  return placed
}

/** What a signature covers: all of one state of the file, except itself. */
async function rangeOf(bytes: Uint8Array, { dict, at, removed }: Placed & { removed: boolean }) {
  const [range, contents] = [dict.get('ByteRange'), dict.get('Contents')]
  need(at && contents instanceof Text && contents.hex && Array.isArray(range) && range.length === 4 && range.every(isCount))
  const [zero, start, from, length] = range as number[]
  const end = from + length
  need(zero === 0 && start === contents.start && from === contents.end && at.end <= end && end <= bytes.length)

  // It ends where a state of the file does, and that state has this signature in it.
  const state = bytes.subarray(0, end)
  const index = /startxref[\r\n ]+(\d+)[\r\n ]+%%EOF(\r\n|\r|\n)?$/.exec(charsOf(state.subarray(-64)))?.[1]
  need(index)
  if (end === bytes.length) need(!removed)
  else {
    const then = await placedSignatures(await StrictPdf.open(state))
    need(then.some((placed) => placed.at?.start === at.start))
  }

  const digits = contents.raw.replace(/[\0\t\n\f\r ]/g, '')
  need(/^[\da-f]+$/i.test(digits))
  // A last digit on its own has a 0 after it, as the format says.
  const cms = Uint8Array.from({ length: Math.ceil(digits.length / 2) }, (_, i) => parseInt(digits.slice(i * 2, i * 2 + 2).padEnd(2, '0'), 16))
  const covered = new Uint8Array(start + length)
  covered.set(bytes.subarray(0, start))
  covered.set(bytes.subarray(from, end), start)
  return { covered, cms, end, index: Number(index) }
}

const HASHES = new Map([
  ['2.16.840.1.101.3.4.2.1', 'SHA-256'],
  ['2.16.840.1.101.3.4.2.2', 'SHA-384'],
  ['2.16.840.1.101.3.4.2.3', 'SHA-512'],
])
export const WEAK = ['1.3.14.3.2.26', '1.2.840.113549.2.5', '1.2.840.113549.1.1.5', '1.2.840.113549.1.1.4', '1.2.840.10045.4.1'] // SHA-1 and MD5
const RSA = new Map([
  ['1.2.840.113549.1.1.11', 'SHA-256'],
  ['1.2.840.113549.1.1.12', 'SHA-384'],
  ['1.2.840.113549.1.1.13', 'SHA-512'],
])
const ECDSA = new Map([
  ['1.2.840.10045.4.3.2', 'SHA-256'],
  ['1.2.840.10045.4.3.3', 'SHA-384'],
  ['1.2.840.10045.4.3.4', 'SHA-512'],
])
const CURVES = new Map([
  ['1.2.840.10045.3.1.7', { namedCurve: 'P-256', size: 32 }],
  ['1.3.132.0.34', { namedCurve: 'P-384', size: 48 }],
  ['1.3.132.0.35', { namedCurve: 'P-521', size: 66 }],
])
const RSA_KEY = '1.2.840.113549.1.1.1'
const RSA_PSS = '1.2.840.113549.1.1.10'
const EC_KEY = '1.2.840.10045.2.1'
const MIN_RSA_BITS = 2048
const DATA = '1.2.840.113549.1.7.1'

function hashNamed(oid: string): string {
  if (WEAK.includes(oid)) throw new Unsupported('weak')
  const hash = HASHES.get(oid)
  supported(hash)
  return hash
}

export const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i])
const digestOf = async (hash: string, bytes: Uint8Array) => new Uint8Array(await crypto.subtle.digest(hash, Uint8Array.from(bytes)))

/** Checks a detached CMS signature over what is covered, and adds who made it, by its certificate. */
async function checkCms(cms: Uint8Array, covered: Uint8Array, dict: Dict, signature: CheckedSignature): Promise<Status> {
  const cades = isName(dict.get('SubFilter'), 'ETSI.CAdES.detached')
  if (isName(dict.get('SubFilter'), 'adbe.pkcs7.sha1') || isName(dict.get('SubFilter'), 'adbe.x509.rsa_sha1')) throw new Unsupported('weak')
  supported(cades || isName(dict.get('SubFilter'), 'adbe.pkcs7.detached'))

  const { result, offset } = asn1js.fromBER(cms)
  need(offset > 0 && cms.subarray(offset).every((byte) => byte === 0)) // only the room it didn't need follows it
  // The reader lets a wrong length pass. What it read must be all that was written.
  need(sameBytes(new Uint8Array(result.toBER()), cms.subarray(0, offset)))
  const info = new ContentInfo({ schema: result })
  need(info.contentType === ContentInfo.SIGNED_DATA)
  const data = new SignedData({ schema: info.content })
  need(data.encapContentInfo.eContentType === DATA && !data.encapContentInfo.eContent && data.signerInfos.length === 1)
  const [signer] = data.signerInfos
  need(data.digestAlgorithms.some(({ algorithmId }) => algorithmId === signer.digestAlgorithm.algorithmId))
  const { certificate, der } = signersOwn(data, info.content as asn1js.Constructed, signer)

  // Without signed attributes nothing tells a changed file from a broken signature.
  supported(signer.signedAttrs)
  const attribute = (type: string) => {
    const held = signer.signedAttrs!.attributes.filter((one) => one.type === type)
    need(held.length <= 1 && held.every(({ values }) => values.length === 1))
    return held[0]?.values[0] as asn1js.AsnType | undefined
  }
  const [contentType, digest, named] = ['1.2.840.113549.1.9.3', '1.2.840.113549.1.9.4', '1.2.840.113549.1.9.16.2.47'].map(attribute)
  need(contentType instanceof asn1js.ObjectIdentifier && contentType.valueBlock.toString() === DATA)
  need(digest instanceof asn1js.OctetString)
  const hash = hashNamed(signer.digestAlgorithm.algorithmId)
  const { key, algorithm, value } = await keyOf(certificate, signer, hash)

  // The certificate itself isn't covered, so without its hash another one with the same key could take its place.
  supported(named || !cades)
  const theirs = (!named || (await names(named, der))) && (await crypto.subtle.verify(algorithm, key, value, signer.signedAttrs.encodedValue))
  // Anyone can put someone else's certificate in a file, so it names nobody until its key is known to have signed.
  if (theirs) signature.signer = signerOf(certificate)
  if (!sameBytes(digest.valueBlock.valueHexView, await digestOf(hash, covered))) return 'changed'
  if (!theirs) return 'invalid'
  const { time } = said(dict)
  if (time !== undefined && (time < certificate.notBefore.value.getTime() || time > certificate.notAfter.value.getTime())) signature.outdated = true
  return 'valid'
}

/** The one certificate that a signature says is its signer's, and its bytes as they came. */
function signersOwn(data: SignedData, content: asn1js.Constructed, { sid }: SignerInfo) {
  supported(sid instanceof IssuerAndSerialNumber)
  const blocks = (content.valueBlock.value as asn1js.Constructed[]).find(({ idBlock }) => idBlock.tagClass === 3 && idBlock.tagNumber === 0)
  const own = (data.certificates ?? []).flatMap((certificate, i) =>
    certificate instanceof Certificate && certificate.issuer.isEqual(sid.issuer) && certificate.serialNumber.isEqual(sid.serialNumber)
      ? [{ certificate, der: blocks!.valueBlock.value[i].valueBeforeDecodeView }]
      : [],
  )
  need(own.length === 1)
  return own[0]
}

/** Whether a signing-certificate-v2 attribute (RFC 5035) names this certificate, first of all. */
async function names(attribute: asn1js.AsnType, der: Uint8Array): Promise<boolean> {
  const parts = (block: unknown): asn1js.AsnType[] => {
    need(block instanceof asn1js.Sequence)
    return block.valueBlock.value
  }
  const id = parts(parts(parts(attribute)[0])[0])
  const algorithm = id[0] instanceof asn1js.Sequence ? id.shift() : undefined
  const oid = algorithm && parts(algorithm)[0]
  need(!oid || oid instanceof asn1js.ObjectIdentifier)
  need(id[0] instanceof asn1js.OctetString)
  const hash = oid ? hashNamed(oid.valueBlock.toString()) : 'SHA-256'
  return sameBytes(id[0].valueBlock.valueHexView, await digestOf(hash, der))
}

/** The signer's public key, ready to check with, and the signature as WebCrypto takes it. */
async function keyOf({ subjectPublicKeyInfo }: Certificate, { signatureAlgorithm, signature }: SignerInfo, digestHash: string) {
  const spki = subjectPublicKeyInfo.toSchema().toBER()
  const kind = subjectPublicKeyInfo.algorithm.algorithmId
  const { algorithmId: oid, algorithmParams } = signatureAlgorithm
  const value = Uint8Array.from(signature.valueBlock.valueHexView)
  if (WEAK.includes(oid)) throw new Unsupported('weak')

  if (kind === EC_KEY) {
    const [hash, params] = [ECDSA.get(oid), subjectPublicKeyInfo.algorithm.algorithmParams as unknown]
    const curve = params instanceof asn1js.ObjectIdentifier && CURVES.get(params.valueBlock.toString())
    supported(hash && curve)
    const { result, offset } = asn1js.fromBER(value)
    need(offset === value.length)
    const raw = createECDSASignatureFromCMS(result, curve.size)
    const key = await crypto.subtle.importKey('spki', spki, { name: 'ECDSA', namedCurve: curve.namedCurve }, false, ['verify'])
    return { key, algorithm: { name: 'ECDSA', hash }, value: new Uint8Array(raw) }
  }

  supported(kind === RSA_KEY)
  let name = 'RSASSA-PKCS1-v1_5'
  let hash = oid === RSA_KEY ? digestHash : RSA.get(oid)
  let saltLength = 0
  if (oid === RSA_PSS) {
    const pss = new RSASSAPSSParams({ schema: algorithmParams })
    name = 'RSA-PSS'
    hash = hashNamed(pss.hashAlgorithm.algorithmId) // SHA-1 when it names none
    saltLength = pss.saltLength
    const mask = pss.maskGenAlgorithm.algorithmParams as unknown
    const maskHash = mask instanceof asn1js.Sequence && mask.valueBlock.value[0]
    supported(maskHash instanceof asn1js.ObjectIdentifier && hashNamed(maskHash.valueBlock.toString()) === hash)
  }
  supported(hash)
  const key = await crypto.subtle.importKey('spki', spki, { name, hash }, false, ['verify'])
  if ((key.algorithm as RsaHashedKeyAlgorithm).modulusLength < MIN_RSA_BITS) throw new Unsupported('weak')
  return { key, algorithm: { name, saltLength }, value }
}

const [COMMON_NAME, ORGANIZATION, EMAIL] = ['2.5.4.3', '2.5.4.10', '1.2.840.113549.1.9.1']

const partOf = ({ typesAndValues }: RelativeDistinguishedNames, type: string) =>
  readable(typesAndValues.filter((part) => part.type === type).map(({ value }) => String((value as asn1js.Utf8String).valueBlock.value)).join(', '))

export function signerOf(certificate: Certificate): NonNullable<CheckedSignature['signer']> {
  const { subject, issuer, extensions } = certificate
  const nameOf = (names: RelativeDistinguishedNames) => partOf(names, COMMON_NAME) || partOf(names, ORGANIZATION)
  const others = (extensions?.find(({ extnID }) => extnID === '2.5.29.17')?.parsedValue as { altNames?: GeneralName[] } | undefined)?.altNames
  const email = others?.find(({ type }) => type === 1)?.value as unknown
  return {
    name: nameOf(subject),
    email: (typeof email === 'string' && readable(email)) || partOf(subject, EMAIL),
    issuer: subject.isEqual(issuer) ? undefined : nameOf(issuer),
  }
}

/** What the signature says of itself: covered by it, but nobody else's word. */
function said(dict: Dict): Partial<CheckedSignature> {
  const text = (key: string) => {
    const held = dict.get(key)
    if (!(held instanceof Text)) return ''
    try {
      return (held.hex ? PDFHexString : PDFString).of(held.raw).decodeText()
    } catch {
      return ''
    }
  }
  const id = dict.get('OpenInkSessionID')
  return {
    time: timeIn(text('M')),
    location: readable(text('Location')) || undefined,
    sessionId: id instanceof Text && id.hex && /^[\da-f]{32}$/i.test(id.raw) ? Uint8Array.from({ length: 16 }, (_, i) => parseInt(id.raw.slice(i * 2, i * 2 + 2), 16)) : undefined,
  }
}

/** The moment a PDF date names. One without a time zone names none. */
export function timeIn(date: string): number | undefined {
  const parts = /^D:(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(?:Z(?:00'?00'?)?|([+-])(\d\d)'?(\d\d)'?)$/.exec(date)
  if (!parts) return undefined
  const [, year, month, day, hour, minute, second, sign, hours = '00', minutes = '00'] = parts
  if (Number(hour) > 23 || Number(day) > new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate()) return undefined // or it rolls over
  const time = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}${sign ?? '+'}${hours}:${minutes}`)
  return Number.isNaN(time) ? undefined : time
}
