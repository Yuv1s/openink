import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { deflateSync } from 'node:zlib'
import { beforeAll, describe, expect, it } from 'vitest'
import { readable } from '../src/lib/outside'
import { timeIn, verifyPdf, type Checked } from '../src/lib/sign/verify'
import { bytesOf, catalog, content, field, makeSigner, page, seal, signatureDict, signedObjects, update, type CmsOptions, type Signer } from './helpers/forge'
import { outDir, pdfsigLines, runPdfTool } from './helpers/pdftools'

mkdirSync(outDir, { recursive: true })

let jane: Signer
let omar: Signer
let signed: string
beforeAll(async () => {
  jane = await makeSigner('Jane Doe')
  omar = await makeSigner('Omar')
  signed = await seal(update('', signedObjects()), jane)
})

const statuses = ({ signatures, problem }: Checked) =>
  problem ?? signatures.map(({ status, later, why }) => [status, later ?? why].filter(Boolean).join(', '))

/** What pdfsig says of each signature in a file, which is left in test/out. */
function pdfsigOf(name: string, pdf: string) {
  const file = path.join(outDir, `verify-${name.replace(/\W+/g, '-')}.pdf`)
  writeFileSync(file, bytesOf(pdf))
  const lines = pdfsigLines(file)
  const all = lines.filter((line) => /otal document signed/.test(line)).map((line) => line.startsWith('Total'))
  const said = lines.filter((line) => line.startsWith('Signature Validation:')).map((line) => line.replace(/^Signature Validation: (Signature is )?|\.$/g, ''))
  return said.map((status, i) => (all[i] ? status : `${status}, in part`))
}

const once = (text: string, from: string | RegExp, to: string) => {
  if (text.split(from).length !== 2) throw new Error(`Not there once: ${from}`)
  return text.replace(from, () => to)
}
const unsigned = { 1: '<< /Type /Catalog /Pages 2 0 R >>', ...page('Pay 100') }
const second = { 1: catalog('6 0 R 8 0 R'), 8: field('Signature2', 9), 9: signatureDict() }
const startOf = (pdf: string) => Number(/startxref\n(\d+)\n%%EOF\n$/.exec(pdf)![1])
const withRange = (pdf: string, change: (range: number[]) => number[]) => {
  const range = /\/ByteRange \[(\d+) (\d+) (\d+) (\d+)\] */.exec(pdf)!
  return once(pdf, range[0], `/ByteRange [${change(range.slice(1).map(Number)).join(' ')}]`.padEnd(range[0].length))
}
const sealed = async (objects: Record<number, string>, options?: Parameters<typeof update>[2]) => seal(update('', objects, options), jane)
/** A file whose newest index is a table that leaves the rest to an index stream, as Word writes. */
const hybrid = (entries = '') => {
  const pdf = update('', signedObjects(), { index: 'packed' })
  const body = pdf.slice(0, pdf.lastIndexOf('startxref'))
  return `${body}xref\n0 1\n0000000000 65535 f \n${entries}trailer\n<< /Size 100 /Root 1 0 R /XRefStm ${startOf(pdf)} >>\nstartxref\n${body.length}\n%%EOF\n`
}

/**
 * Signed with a second index hidden before the signature, which a new end then switches to. The hidden index has the
 * signature on its list, or takes it off and leads elsewhere.
 */
const switched = async (hides: 'keeps' | 'to the signed' | 'to the first' | 'to nothing' | 'to another') => {
  const first = update('', unsigned)
  const { 7: _, ...objects } = signedObjects('Pay 900')
  let before = hides === 'to nothing' ? first.slice(0, first.lastIndexOf('startxref')) : first
  if (hides === 'to another') before += `xref\n0 0\ntrailer\n<< /Size 100 /Root 1 0 R /Prev ${startOf(first)} >>\n`
  const hidden = update(
    before,
    hides === 'keeps' ? objects : { ...objects, 1: catalog('') },
    {
      keeps: { prev: startOf(first), entries: '7 1\n@@@@@@@@@@ 00000 n \n' },
      'to the signed': { prev: '@@@@@@@@@@' },
      'to the first': { prev: startOf(first) },
      'to nothing': {},
      'to another': { prev: first.length },
    }[hides],
  )
  const pdf = update(hidden.slice(0, hidden.lastIndexOf('startxref')), signedObjects(), { prev: startOf(first) })
  const place = hides === 'keeps' ? pdf.lastIndexOf('7 0 obj') : startOf(pdf)
  const filled = pdf.includes('@@@@@@@@@@') ? once(pdf, '@@@@@@@@@@', String(place).padStart(10, '0')) : pdf
  return `${await seal(filled, jane)}startxref\n${startOf(hidden)}\n%%EOF\n`
}

/** Each file, then what OpenInk and pdfsig say of it. */
const corpus: Record<string, [() => Promise<string> | string, openink: string | string[], pdfsig: string[]]> = {
  // Good files, as different tools write them.
  'a table': [() => signed, ['valid'], ['Valid']],
  'an index stream': [() => sealed(signedObjects(), { index: 'stream' }), ['valid'], ['Valid']],
  'packed objects': [() => sealed(signedObjects(), { index: 'packed' }), ['valid'], ['Valid']],
  'a table and a stream': [() => seal(hybrid(), jane), ['valid'], ['Valid']],
  'signed in an update': [() => seal(update(update('', unsigned), signedObjects()), jane), ['valid'], ['Valid']],
  'fifty updates': [
    () => {
      let pdf = update('', unsigned)
      for (let i = 0; i < 50; i++) pdf = update(pdf, { 4: content(`Pay ${i}`) })
      return seal(update(pdf, signedObjects()), jane)
    },
    ['valid'],
    ['Valid'],
  ],
  'a script that runs on opening': [
    () => sealed({ ...signedObjects(), 1: catalog('6 0 R', '/OpenAction << /S /JavaScript /JS (app.alert\\(1\\)) >>') }),
    ['valid'],
    ['Valid'],
  ],

  'made for fast viewing, then signed': [
    () => {
      const [plain, fast] = ['plain', 'fast'].map((name) => path.join(outDir, `verify-${name}-viewing.pdf`))
      writeFileSync(plain, bytesOf(update('', unsigned)))
      runPdfTool('qpdf', ['--linearize', plain, fast])
      return seal(update(readFileSync(fast, 'latin1'), signedObjects()), jane)
    },
    ['valid'],
    ['Valid'],
  ],
  'a signature kept by the field above': [
    () => sealed({ ...signedObjects(), 1: catalog('8 0 R'), 8: '<< /T (Above) /V 7 0 R /Kids [6 0 R] >>', 6: field('Signature1', 7).replace('/V 7 0 R', '/Parent 8 0 R') }),
    ['valid'],
    [], // it doesn't look above, as the format says to
  ],
  'a signature value over many lines': [
    async () => {
      // Shorter by a digit, so that the last one is on its own. The room is all zeros there.
      const [start, end] = [signed.indexOf('/Contents <') + 11, signed.indexOf('> /M')]
      const digits = signed.slice(start, end)
      const kept = digits.slice(0, digits.length - 101)
      const wrapped = kept.slice(0, 100 * 40).replace(/.{40}/g, '$&\n') + kept.slice(100 * 40)
      return `${signed.slice(0, start)}${wrapped}${'\n'}${signed.slice(end)}`
    },
    ['valid'],
    ['Valid, in part'], // it counts digits, not bytes
  ],

  // Altered after signing.
  'altered text': [() => once(signed, 'Pay 100', 'Pay 900'), ['changed'], ['Digest Mismatch']],
  'an unsigned tail': [() => `${signed}% more\n`, ['changed, unsigned'], ['Valid, in part']],
  'an unsigned update': [() => update(signed, { 4: content('Pay 900') }), ['changed, unsigned'], ['Valid, in part']],
  'an update that hides the signature': [() => update(signed, { 1: catalog('') }), ['changed, removed'], ['Valid, in part']],
  'an update that breaks the form': [() => update(signed, { 1: catalog('').replace('[]', '3') }), ['changed, removed'], ['Valid, in part']],
  'signed over a broken form': [() => seal(update(update('', { ...unsigned, 1: catalog('').replace('[]', '3') }), signedObjects()), jane), ['valid'], ['Valid']],
  'a shadow page put in place': [
    async () => update(await sealed({ ...signedObjects(), 10: content('Pay 900') }), { 3: page('', '/Annots [6 0 R]')[3].replace('4 0 R', '10 0 R') }),
    ['changed, unsigned'],
    ['Valid, in part'],
  ],
  'a shadow layer taken off': [
    async () => update(await sealed({ ...signedObjects(), 3: page('', '/Annots [6 0 R 10 0 R]')[3], 10: '<< /Type /Annot /Subtype /Square /Rect [0 0 300 200] /IC [1 1 1] >>' }), { 10: 'null' }),
    ['changed, unsigned'],
    ['Valid, in part'],
  ],

  // Signed again.
  'a second signature': [async () => seal(update(signed, second), omar), ['changed, signed', 'valid'], ['Valid, in part', 'Valid']],
  'a second signature and an update': [
    async () => update(await seal(update(signed, second), omar), { 4: content('Pay 900') }),
    ['changed, unsigned', 'changed, unsigned'],
    ['Valid, in part', 'Valid, in part'],
  ],
  'an update between two signatures': [
    () => seal(update(update(signed, { 4: content('Pay 900') }), second), omar),
    ['changed, unsigned', 'valid'],
    ['Valid, in part', 'Valid'],
  ],
  'a second signature that fails': [
    () => seal(update(signed, second), { ...omar, privateKey: jane.privateKey }),
    ['changed, unsigned', 'invalid'],
    ['Valid, in part', 'Invalid'],
  ],

  // Changed by a new end alone, to an index that was hidden in what was signed.
  'a hidden index switched to': [() => switched('keeps'), ['changed, unsigned'], ['Valid, in part']],
  'a hidden index switched to, then signed again': [async () => seal(update(await switched('keeps'), second), omar), ['changed, unsigned', 'valid'], ['Valid, in part', 'Valid']],
  ...Object.fromEntries(
    (['to the signed', 'to the first', 'to nothing', 'to another'] as const).flatMap((hides) => [
      [`a hidden index that leads ${hides}`, [() => switched(hides), ['changed, removed'], ['Valid, in part']]],
      [`a hidden index that leads ${hides}, then signed`, [async () => seal(update(await switched(hides), { ...second, 1: catalog('8 0 R') }), omar), ['valid', 'changed, removed'], ['Valid', 'Valid, in part']]],
    ]),
  ),
  'a new index that skips the signed one': [
    () => {
      const first = update('', unsigned)
      return seal(update(first, signedObjects()), jane).then((pdf) => update(pdf, { 4: content('Pay 900') }, { prev: startOf(first) }))
    },
    ['changed, removed'],
    [],
  ],

  // A signature that isn't its signer's.
  'an altered signature': [
    () => {
      const at = signed.search(/0{100,}> \/M/) - 1 // the last digit of its value
      return `${signed.slice(0, at)}${signed[at] === '1' ? '2' : '1'}${signed.slice(at + 1)}`
    },
    ['invalid'],
    ['Invalid'],
  ],
  'someone elses key, and altered': [
    async () => once(await seal(update('', signedObjects()), { ...jane, privateKey: omar.privateKey }), 'Pay 100', 'Pay 900'),
    ['changed'],
    ['Digest Mismatch'],
  ],
  'someone elses key': [() => seal(update('', signedObjects()), { ...jane, privateKey: omar.privateKey }), ['invalid'], ['Invalid']],

  // Broken or crafted.
  'broken CMS': [() => once(signed, '/Contents <308', '/Contents <318'), ['unknown'], ['Unknown Validation Failure, in part']],
  'no signature value': [() => signed.replace(/\/Contents <[\da-f]+>/, (all) => '/Contents <>'.padEnd(all.length)), ['unknown'], ['Unknown Validation Failure, in part']],
  'a file of zeros for a signature': [() => signed.replace(/\/Contents <[\da-f]+>/, (all) => all.replace(/[\da-f](?=[\da-f]*>)/g, '0')), ['unknown'], ['Unknown Validation Failure, in part']],
  'something after the signature value': [() => once(signed, '0> /M', '1> /M'), ['unknown'], ['Valid, in part']],
  'a gap wider than the signature': [() => withRange(signed, ([a, b, c, d]) => [a, b, c + 8, d - 8]), ['unknown'], ['Digest Mismatch, in part']],
  'a range that starts late': [() => withRange(signed, ([, b, c, d]) => [1, b - 1, c, d]), ['unknown'], ['Digest Mismatch']],
  'a range past the end': [() => withRange(signed, ([a, b, c, d]) => [a, b, c, d + 1]), ['unknown'], ['Signature has not yet been verified, in part']],
  'a range short of the end': [() => withRange(signed, ([a, b, c, d]) => [a, b, c, d - 9]), ['unknown'], ['Digest Mismatch, in part']],
  'no range': [() => once(signed, '/ByteRange', '/ByteRangd'), ['unknown'], ['Signature has not yet been verified, in part']],
  'a range named twice': [() => sealed(signedObjects(undefined, signatureDict('/ByteRange [0 1 2 3]'))), 'unclear', ['Digest Mismatch, in part']],
  'a signature moved elsewhere': [
    // The old attack: its bytes stay where they were, and a new object claims them.
    () => update(signed, { 7: /<< \/Type \/Sig .*>>/.exec(signed)![0], 4: content('Pay 900') }),
    ['unknown', 'changed, removed'],
    ['Valid, in part'],
  ],
  'an object listed twice': [() => seal(update('', signedObjects(), { entries: '4 1\n0000000015 00000 n \n' }), jane), 'unclear', ['Valid']],
  'two indexes that disagree': [() => seal(hybrid('4 1\n0000000102 00000 n \n'), jane), 'unclear', ['Valid']],
  'an object inside another': [
    () => {
      const pdf = update('', { ...signedObjects(), 6: field('Signature1', 7).replace('>>', '/X (\n11 0 obj null endobj\n) >>') }, { entries: '11 1\n@@@@@@@@@@ 00000 n \n' })
      return seal(once(pdf, '@@@@@@@@@@', String(pdf.indexOf('11 0 obj')).padStart(10, '0')), jane)
    },
    'unclear',
    ['Valid'],
  ],
  'an index that names itself': [
    () => {
      const pdf = update('', signedObjects(), { prev: '@@@@@@' })
      return seal(once(pdf, '@@@@@@', String(startOf(pdf)).padStart(6, '0')), jane)
    },
    'unclear',
    ['Valid'],
  ],
  'a last index past the end': [() => seal(update('', signedObjects(), { prev: 9999999 }), jane), 'unclear', ['Valid']],
  'a last index that is none': [() => seal(update('', signedObjects(), { prev: 12 }), jane), 'unclear', ['Valid']],
  'more updates than any file has': [
    () => {
      let pdf = update('', signedObjects())
      for (let i = 0; i < 1001; i++) pdf = update(pdf, { 20: 'null' })
      return seal(pdf, jane)
    },
    'unclear',
    ['Valid'],
  ],
  'something before the file': [() => `junk\n${signed}`, 'unclear', ['Digest Mismatch, in part']],
  'an end that points nowhere': [() => `${signed}startxref\n5\n%%EOF\n`, 'unclear', ['Valid, in part']],
  'a field in two places': [() => sealed({ ...signedObjects(), 1: catalog('6 0 R 6 0 R') }), 'unclear', ['Valid']],
  'fields that never end': [() => sealed({ ...signedObjects(), 1: catalog('<< /Kids 10 0 R >>'), 10: '[<< /Kids 10 0 R >>]' }), 'unclear', ['Valid']],
  'a locked file': [() => seal(update('', signedObjects(), { trailer: '/Encrypt << /Filter /Standard >>' }), jane), 'locked', ['Valid']],
  'no signature at all': [() => update('', unsigned), [], []],
  'an unsigned signature field': [() => update('', { ...signedObjects(undefined, 'null'), 6: field('Signature1', 7).replace('/V 7 0 R', '') }), [], []],

  // A signature that the document's form doesn't hold: it can't be checked, and it can't be said that there is none.
  'a signature no field holds': [() => sealed({ ...signedObjects(), 6: field('Signature1', 7).replace('/V 7 0 R', '') }), 'unclear', []],
  'a signature whose field is on no list': [() => sealed({ ...signedObjects(), 1: catalog('') }), 'unclear', ['Valid']],
  'a signature whose field does not say what it is': [() => sealed({ ...signedObjects(), 6: field('Signature1', 7).replace('/FT /Sig', '') }), 'unclear', []],
  'a signature on no list, its range spelled another way': [
    async () => (await sealed({ ...signedObjects(), 1: catalog('') })).replace('/ByteRange [', '/Byte#52ange ['),
    'unclear',
    ['Digest Mismatch, in part'],
  ],
  'one that only lets a reader do more': [() => sealed({ ...unsigned, 1: '<< /Type /Catalog /Pages 2 0 R /Perms << /UR3 7 0 R >> >>', 7: signatureDict() }), 'unclear', []],

  // What OpenInk doesn't check, or no longer trusts.
  'an old kind of signature': [() => sealed(signedObjects(undefined, signatureDict('', 'adbe.pkcs7.sha1'))), ['unknown, weak'], ['Valid']],
  'a time stamp': [() => sealed(signedObjects(undefined, signatureDict('', 'ETSI.RFC3161'))), ['unknown, unsupported'], ['Signature has not yet been verified']],
}

describe('the adversarial corpus (D8)', { timeout: 300_000 }, () => {
  it.each(Object.keys(corpus))('%s', async (name) => {
    const [make, openink, pdfsig] = corpus[name]
    const pdf = await make()
    const [ours, theirs] = [statuses(await verifyPdf(bytesOf(pdf))), pdfsigOf(name, pdf)]
    if (process.env.SHOW) console.log(JSON.stringify([name, ours, theirs]))
    expect({ ours, theirs }).toEqual({ ours: openink, theirs: pdfsig })
  })
})

describe('kinds of signature', { timeout: 300_000 }, () => {
  const cades = signedObjects(undefined, signatureDict('', 'ETSI.CAdES.detached'))
  const kinds: Record<string, [() => Promise<Signer>, CmsOptions, openink: string[], pdfsig: string[], Record<number, string>?]> = {
    'RSA': [() => makeSigner('R', 'rsa-2048'), {}, ['valid'], ['Valid']],
    'RSA with SHA-512': [() => makeSigner('R', 'rsa-2048', { hash: 'SHA-512' }), { hash: 'SHA-512' }, ['valid'], ['Valid']],
    'RSA-PSS': [() => makeSigner('R', 'pss-2048'), {}, ['valid'], ['Valid']],
    'P-384': [() => makeSigner('E', 'P-384'), { hash: 'SHA-384' }, ['valid'], ['Valid']],
    'P-521': [() => makeSigner('E', 'P-521'), { hash: 'SHA-512' }, ['valid'], ['Valid']],
    'CAdES': [async () => jane, {}, ['valid'], ['Valid'], cades],
    'CAdES that names no certificate': [async () => jane, { unnamed: true }, ['unknown, unsupported'], ['Valid'], cades],
    'the older kind, which need not name one': [async () => jane, { unnamed: true }, ['valid'], ['Valid']],
    'a short RSA key': [() => makeSigner('R', 'rsa-1024'), {}, ['unknown, weak'], ['Valid']],
    'SHA-1': [() => makeSigner('R', 'rsa-2048', { hash: 'SHA-1' }), { hash: 'SHA-1' }, ['unknown, weak'], ['Valid']],
    'no signed attributes': [async () => jane, { bare: true }, ['unknown, unsupported'], ['Valid']],
    'two digests': [async () => jane, { twice: true }, ['unknown'], ['Unknown Validation Failure']],
  }
  it.each(Object.keys(kinds))('%s', async (name) => {
    const [signer, options, openink, pdfsig, objects = signedObjects()] = kinds[name]
    const pdf = await seal(update('', objects), await signer(), options)
    const [ours, theirs] = [statuses(await verifyPdf(bytesOf(pdf))), pdfsigOf(`kind ${name}`, pdf)]
    if (process.env.SHOW) console.log(JSON.stringify([name, ours, theirs]))
    expect({ ours, theirs }).toEqual({ ours: openink, theirs: pdfsig })
  })

  it("can't be checked when a CAdES one names no certificate, altered or not", async () => {
    const pdf = await seal(update('', cades), jane, { unnamed: true })
    expect(statuses(await verifyPdf(bytesOf(once(pdf, 'Pay 100', 'Pay 900'))))).toEqual(['unknown, unsupported'])
  })

  it('is invalid when it names another certificate', async () => {
    const pdf = await seal(update('', cades), jane, { names: omar.certificate })
    expect(statuses(await verifyPdf(bytesOf(pdf)))).toEqual(['invalid'])
  })
})

it('says who signed, when, where and which part, in the words of the file only', async () => {
  const bidi = await makeSigner('Jane\u202e Doe', 'P-256', { issuer: 'Some Bank' })
  const dict = signatureDict(`/Name (Somebody Else) /Location (Pune) /OpenInkSessionID <${'0f'.repeat(16)}>`)
  const pdf = update(await seal(update('', signedObjects(undefined, dict)), bidi), { 4: content('x') })
  const { signatures } = await verifyPdf(bytesOf(pdf))
  expect(signatures).toEqual([
    {
      status: 'changed',
      later: 'unsigned',
      covers: { state: 1, of: 2 },
      signer: { name: 'Jane\ufffd Doe', email: '', issuer: 'Some Bank' },
      time: Date.UTC(2026, 11, 1, 4, 0, 0),
      location: 'Pune',
      sessionId: new Uint8Array(16).fill(15),
    },
  ])
  expect((await verifyPdf(bytesOf(signed))).signatures[0].signer).toEqual({ name: 'Jane Doe', email: '', issuer: undefined })
})

it('says when the time it gives is outside of the dates of the certificate', async () => {
  const at = async (M: string) => {
    const dict = signatureDict().replace(/\/M \(.*?\)/, `/M (${M})`)
    const { signatures } = await verifyPdf(bytesOf(await sealed(signedObjects(undefined, dict))))
    expect(signatures).toMatchObject([{ status: 'valid' }])
    return signatures[0].outdated
  }
  expect(await at('D:20251231235959Z')).toBe(true)
  expect(await at('D:20260101000000Z')).toBeUndefined()
  expect(await at('D:20360101000001Z')).toBe(true)
})

it('names nobody until their key is known to have signed, and gives no time or place for what was changed', async () => {
  const forged = await seal(update('', signedObjects(undefined, signatureDict('/Location (Pune)'))), { ...jane, privateKey: omar.privateKey })
  for (const [pdf, status] of [[forged, 'invalid'], [once(forged, 'Pay 100', 'Pay 900'), 'changed']]) {
    expect((await verifyPdf(bytesOf(pdf))).signatures).toEqual([{ status, covers: { state: 1, of: 1 } }])
  }
  const [altered] = (await verifyPdf(bytesOf(once(signed, 'Pay 100', 'Pay 900')))).signatures
  expect(altered).toEqual({ status: 'changed', covers: { state: 1, of: 1 }, signer: { name: 'Jane Doe', email: '', issuer: undefined } })
})

it('marks what does not show, and leaves what a letter needs', () => {
  for (const hidden of ['\u3164', '\u115f', '\uffa0', '\u2800', '\u2028', '\u202e', '\u200b', '\u034f']) expect(readable(`A${hidden}B`)).toBe('A\ufffdB')
  for (const name of ['\u2764\ufe0f', '\u845b\u{e0100}', '\u0915\u094d\u200d\u0937', 'Zo\u00eb']) expect(readable(name)).toBe(name)
  const start = 'a'.repeat(200)
  for (const length of [256, 512, 513, 1_000_000]) expect(readable('a'.repeat(length))).toBe(`${start}… (${length} characters)`)
  expect(readable('a'.repeat(255))).toHaveLength(255)
})

it('does not take packed objects that share their bytes', async () => {
  const root = '<< /Type /Catalog /Pages 3 0 R >>'
  const withSecondAt = (at: number) => {
    const header = `1 0 2 ${String(at).padStart(2, '0')} `
    const body = `${header}${root} null`
    const start = '%PDF-1.7\n'.length
    const packed = `%PDF-1.7\n9 0 obj\n<< /Type /ObjStm /N 2 /First ${header.length} /Length ${body.length} >>\nstream\n${body}\nendstream\nendobj\n`
    const rows = String.fromCharCode(1, start, 0, 2, 9, 0, 2, 9, 1)
    return `${packed}10 0 obj\n<< /Type /XRef /Size 20 /Root 1 0 R /W [1 1 1] /Index [9 1 1 2] /Length ${rows.length} >>\nstream\n${rows}\nendstream\nendobj\nstartxref\n${packed.length}\n%%EOF\n`
  }
  expect(statuses(await verifyPdf(bytesOf(withSecondAt(root.length + 1))))).toEqual([])
  expect(statuses(await verifyPdf(bytesOf(withSecondAt(0))))).toBe('unclear')
})

it('does not say that there is no signature when one is packed away', async () => {
  const withPacked = (dict: string) => {
    const root = '<< /Type /Catalog /Pages 2 0 R /Perms << /DocMDP 7 0 R >> >>'
    const header = `1 0 7 ${root.length + 1} `
    const body = deflateSync(`${header}${root} ${dict}`).toString('latin1')
    const packed = `%PDF-1.7\n9 0 obj\n<< /Type /ObjStm /N 2 /First ${header.length} /Filter /FlateDecode /Length ${body.length} >>\nstream\n${body}\nendstream\nendobj\n`
    const rows = String.fromCharCode(2, 9, 0, 2, 9, 1, 1, 9, 0)
    return `${packed}10 0 obj\n<< /Type /XRef /Size 20 /Root 1 0 R /W [1 1 1] /Index [1 1 7 1 9 1] /Length ${rows.length} >>\nstream\n${rows}\nendstream\nendobj\nstartxref\n${packed.length}\n%%EOF\n`
  }
  expect(statuses(await verifyPdf(bytesOf(withPacked('<< /Type /Font >>'))))).toEqual([])
  const dict = '<< /Type /Sig /ByteRange [0 1 2 3] >>'
  expect(withPacked(dict)).not.toContain('ByteRange')
  expect(statuses(await verifyPdf(bytesOf(withPacked(dict))))).toBe('unclear')
})

it('tells a locked file from a broken one', async () => {
  expect(statuses(await verifyPdf(new Uint8Array(readFileSync('test/fixtures/encrypted/aes-256.pdf'))))).toBe('locked')
  expect(statuses(await verifyPdf(new Uint8Array(0)))).toBe('unclear')
})

it('never calls an altered file valid (fuzz)', { timeout: 600_000 }, async () => {
  let seed = 20261222
  const random = (below: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor((seed / 2 ** 32) * below)
  }
  const files = [
    signed,
    await sealed(signedObjects(), { index: 'packed' }),
    await seal(hybrid(), jane),
    await seal(update(signed, second), omar),
  ]
  const others = [...files, update(signed, { 4: content('Pay 900') })]
  const changes: ((pdf: string) => string)[] = [
    (pdf) => {
      const at = random(pdf.length)
      return pdf.slice(0, at) + String.fromCharCode(pdf.charCodeAt(at) ^ (1 << random(8))) + pdf.slice(at + 1)
    },
    (pdf) => {
      // In what is not the signature's value, where a change is easier to miss.
      const parts = pdf.split(/(<[\da-f]{6000}>)/)
      const part = random((parts.length + 1) / 2) * 2
      const at = random(parts[part].length)
      parts[part] = parts[part].slice(0, at) + String.fromCharCode(random(256)) + parts[part].slice(at + 1)
      return parts.join('')
    },
    (pdf) => pdf.slice(0, random(pdf.length)),
    (pdf) => {
      const [from, length] = [random(pdf.length), random(40) + 1]
      return pdf.slice(0, from) + pdf.slice(from + length)
    },
    (pdf) => {
      const other = others[random(others.length)]
      const [at, from] = [random(pdf.length), random(other.length)]
      return pdf.slice(0, at) + other.slice(from, from + random(300)) + pdf.slice(at)
    },
    (pdf) => {
      const other = others[random(others.length)]
      return pdf + other.slice(random(other.length))
    },
    (pdf) => update(pdf, { [random(12) + 1]: ['null', '<< >>', content('Pay 900'), signatureDict()][random(4)] }),
  ]
  const said = new Map<string, number>()
  const stillValid = new Map<string, string>()
  const outside = (pdf: string) => pdf.replace(/<[\da-f\0\t\n\f\r ]{6000}>/gi, '<>')
  for (let i = 0; i < 6000; i++) {
    const original = files[random(files.length)]
    const altered = changes[i % changes.length](original)
    if (altered === original) continue
    const { signatures, problem } = await verifyPdf(bytesOf(altered))
    for (const status of problem ? [problem] : signatures.map((one) => one.status)) said.set(status, (said.get(status) ?? 0) + 1)
    if (!signatures.some(({ status }) => status === 'valid')) continue
    // All that can change is how the signature's value is written.
    expect(outside(altered)).toBe(outside(original))
    const [now, before] = [signatures, (await verifyPdf(bytesOf(original))).signatures]
    now.forEach((one, at) => one.status === 'valid' && expect(one).toEqual(before[at]))
    stillValid.set(altered, `fuzz ${i}`)
  }
  if (process.env.SHOW) console.log(JSON.stringify([...said]), stillValid.size)
  for (const status of ['changed', 'invalid', 'unknown', 'unclear']) expect(said.get(status), status).toBeGreaterThan(0)
  for (const [pdf, name] of [...stillValid].slice(0, 20)) {
    // It says in part where spaces were put in the value, as it counts digits.
    expect(pdfsigOf(name, pdf).some((status) => status.startsWith('Valid')), name).toBe(true)
  }
})

it('reads a PDF date with its time zone, and no other', () => {
  expect(timeIn("D:20261201093000+05'30'")).toBe(Date.UTC(2026, 11, 1, 4, 0, 0))
  expect(timeIn('D:20261201093000Z')).toBe(Date.UTC(2026, 11, 1, 9, 30, 0))
  for (const date of ['D:20261201093000', 'D:20261301093000Z', 'D:20260230093000Z', 'D:20261201240000Z', '2026-12-01', '']) expect(timeIn(date)).toBeUndefined()
})
