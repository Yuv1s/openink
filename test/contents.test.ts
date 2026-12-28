import { expect, test } from 'vitest'
import { mustBeCertificate, mustBeRecords } from '../src/lib/backup/contents'

const png = new Blob(['p'], { type: 'image/png' })
const pdf = new Blob(['%PDF'], { type: 'application/pdf' })
const place = { pageId: 'p1', x: 1, y: 2, w: 30, h: 10, rotation: 0 }
const date = { id: 'i1', ...place, type: 'date', props: { day: '2026-12-24', format: 'd MMM yyyy', ink: '#1a1a1a' } }
const mark = { id: 'i2', ...place, type: 'signature', props: { pictureId: 'pic', ink: '#1a1a1a' } }

const ann = { id: 'p1', name: 'Ann', email: '', ink: '#1d4ed8' }
const asked = { id: 'i3', ...place, type: 'ask', props: { personId: 'p1', field: 'signature', required: true, ink: '#1d4ed8' } }

/** Records as OpenInk keeps them, with one of everything a restore could trip over. */
const good = () => ({
  sources: [{ id: 's1', documentId: 'd1', bytes: pdf, name: 'Lease.pdf', pageCount: 2 }],
  documents: [
    {
      id: 'd1',
      title: 'Lease',
      revision: 3,
      pages: [
        { pageId: 'p1', sourceId: 's1', sourceIndex: 1, rotation: 90 },
        { pageId: 'p2', width: 612, height: 792, rotation: 0 },
      ] as unknown[],
      baseId: 's1' as unknown,
      items: [date, mark, asked] as unknown[],
      people: [ann] as unknown,
      formValues: { 'person.name': 'Jane' } as Record<string, unknown>,
      createdAt: 1,
      updatedAt: 2,
      thumbnail: png as unknown,
    },
  ],
  history: [{ documentId: 'd1', undo: [[{ at: 0, after: date }], { pages: [], items: [{ at: 1, before: mark }] }, { field: 'person.name', after: 'Jane' }, { people: { before: [], after: [ann] }, items: [] }] as unknown[], redo: [] as unknown[] }],
  pictures: [{ id: 'pic', documentId: 'd1', png: png as unknown }],
  signatures: [{ id: 'g', kind: 'signature', source: 'draw', ink: '#1a1a1a', png: png as unknown, width: 10, height: 5, isDefault: true, createdAt: 1 }],
  requests: [{ id: '0123456789abcdef0123456789abcdef', documentId: 'd1', people: [{ name: 'Ann', email: '' }] as unknown[], turns: 1, pdf, digest: 'ab'.repeat(32), here: true, sentAt: 5 as unknown }],
  profile: { name: 'Jane', idLine: false } as unknown,
})
const broken = (change: (records: ReturnType<typeof good>) => void) => {
  const records = good()
  change(records)
  return () => mustBeRecords(records)
}

test('takes records as OpenInk keeps them', () => {
  expect(broken(() => {})).not.toThrow()
  expect(broken((all) => (all.profile = undefined))).not.toThrow()
  expect(broken(({ documents: [template] }) => Object.assign(template, { template: true, people: [{ ...ann, role: 'Client' }] }))).not.toThrow()
})

test.each<[string, Parameters<typeof broken>[0]]>([
  ['a document without pages', ({ documents }) => (documents[0].pages = [])],
  ['more pages than a document may have', ({ documents }) => (documents[0].pages = Array.from({ length: 1001 }, (_, at) => ({ pageId: `p${at}`, width: 1, height: 1, rotation: 0 })))],
  ['a page of a file that is missing', ({ sources }) => (sources[0].id = 'other')],
  ["a page of another document's file", ({ sources }) => (sources[0].documentId = 'd2')],
  ['a page past the end of its file', ({ sources }) => (sources[0].pageCount = 1)],
  ['a page that is of nothing', ({ documents }) => (documents[0].pages = [{ pageId: 'p1', rotation: 0 }])],
  ['a page turned by an odd angle', ({ documents }) => (documents[0].pages = [{ pageId: 'p1', width: 1, height: 1, rotation: 45 }])],
  ['a first file that is missing', ({ documents }) => (documents[0].baseId = 'gone')],
  ['a picture that is missing', ({ pictures }) => (pictures[0].id = 'other')],
  ['a field on a page that is not there', ({ documents }) => ((documents[0].items as { type: string; pageId: string }[]).find(({ type }) => type === 'ask')!.pageId = 'gone')],
  ['a template that is neither yes nor no', ({ documents }) => Object.assign(documents[0], { template: 'yes' })],
  ['a role that is no text', ({ documents }) => (documents[0].people = [{ ...ann, role: {} }])],
  ['a field for nobody', ({ documents }) => (documents[0].people = [])],
  ['a field of an unknown kind', ({ documents }) => (documents[0].items = [{ ...asked, props: { ...asked.props, field: 'constructor' } }])],
  ['a person whose number is none', ({ documents }) => (documents[0].people = [ann, { ...ann, id: '__proto__' }])],
  ['a person whose ink is no color', ({ documents }) => (documents[0].people = [{ ...ann, ink: 'url(//example.com)' }])],
  ['two people with one number', ({ documents }) => (documents[0].people = [ann, ann])],
  ['people to come back to that are no list', ({ history }) => (history[0].undo = [{ people: { before: ann, after: [] }, items: [] }])],
  ['pages to come back to that also say people', ({ history }) => (history[0].undo = [{ pages: [], items: [], people: 'x' }])],
  ['pages to come back to that also say a field', ({ history }) => (history[0].undo = [{ pages: [], items: [], field: 1 }])],
  ['people to come back to that also say a field', ({ history }) => (history[0].undo = [{ people: { before: [], after: [ann] }, items: [], field: undefined }])],
  ['a page to come back to of a file that is missing', ({ history }) => (history[0].undo = [{ pages: [{ at: 0, before: { pageId: 'p3', sourceId: 'gone', sourceIndex: 0, rotation: 0 } }], items: [] }])],
  ['a page to come back to past the end of its file', ({ history }) => (history[0].redo = [{ pages: [{ at: 0, after: { pageId: 'p3', sourceId: 's1', sourceIndex: 2, rotation: 0 } }], items: [] }])],
  ['an item to come back to without its picture', ({ history }) => (history[0].undo = [[{ at: 0, before: { ...mark, props: { ...mark.props, pictureId: 'gone' } } }]])],
  ['an item to come back to with its page, without its picture', ({ history }) => (history[0].redo = [{ pages: [], items: [{ at: 0, after: { ...mark, props: { ...mark.props, pictureId: 'gone' } } }] }])],
  ['a picture that is not a PNG', ({ pictures }) => (pictures[0].png = new Blob(['<svg/>'], { type: 'image/svg+xml' }))],
  ['a thumbnail that is a web page', ({ documents }) => (documents[0].thumbnail = new Blob(['<script>'], { type: 'text/html' }))],
  ['an item of an unknown kind', ({ documents }) => (documents[0].items = [{ ...date, type: 'constructor' }])],
  ['an item without a size', ({ documents }) => (documents[0].items = [{ ...date, w: 0 }])],
  ['an ink that is no color', ({ documents }) => (documents[0].items = [{ ...date, props: { ...date.props, ink: 'url(//example.com)' } }])],
  ['a day that is none', ({ documents }) => (documents[0].items = [{ ...date, props: { ...date.props, day: '2026-13-01' } }])],
  ['a change that is of nothing', ({ history }) => (history[0].undo = [[{ at: 0 }]])],
  ['two of the same document', ({ documents }) => documents.push({ ...documents[0], title: 'Other' })],
  ['two of the same file', ({ sources }) => sources.push({ ...sources[0] })],
  ['two of the same picture', ({ pictures }) => pictures.push({ ...pictures[0] })],
  ['two of the same signature', ({ signatures }) => signatures.push({ ...signatures[0] })],
  ['two histories of a document', ({ history }) => history.push({ ...history[0] })],
  ['a revision that none can come after', ({ documents }) => (documents[0].revision = Number.MAX_SAFE_INTEGER)],
  ['a filled-in field that is no text', ({ documents }) => (documents[0].formValues = { 'person.name': { toString: 1 } })],
  ['a filled-in field that is far too long', ({ documents }) => (documents[0].formValues = { 'person.name': 'a'.repeat(20_001) })],
  ['a field to come back to that is far too long', ({ history }) => (history[0].undo = [{ field: 'person.name', before: 'a'.repeat(20_001) }])],
  ['more filled in than anyone types', ({ documents }) => (documents[0].formValues = Object.fromEntries(Array.from({ length: 101 }, (_, n) => [`f${n}`, 'a'.repeat(10_000)])))],
  ['a field to come back to that is no text', ({ history }) => (history[0].undo = [{ field: 'person.name', before: 1 }])],
  ['a request of a document that is not there', ({ requests }) => (requests[0].documentId = 'gone')],
  ['two requests of one document', ({ requests }) => requests.push({ ...requests[0], id: 'f'.repeat(32) })],
  ['a request that asks nobody', ({ requests }) => (requests[0].people = [])],
  ['a request whose digest is none', ({ requests }) => (requests[0].digest = 'AB')],
  ['a request sent at no time', ({ requests }) => (requests[0].sentAt = 'today')],
  ['a profile that is a list', (all) => (all.profile = [])],
])('refuses %s', (_, change) => {
  expect(broken(change)).toThrow(expect.objectContaining({ reason: 'broken' }))
})

test('refuses what is no certificate as OpenInk keeps it', () => {
  const certificate = new Uint8Array([1])
  expect(() => mustBeCertificate({ kind: 'self', certificate, pkcs8: certificate })).not.toThrow()
  expect(() => mustBeCertificate({ kind: 'self', certificate })).toThrow()
  expect(() => mustBeCertificate({ kind: 'imported', certificate, issuers: [], encryptedKey: { salt: new Uint8Array(8), nonce: new Uint8Array(12), ciphertext: new ArrayBuffer(4) } })).toThrow()
})

test('refuses a certificate, a chain or a key larger than one that can be imported', () => {
  const [small, large, key] = [1, 30 * 1024, 65 * 1024].map((length) => new Uint8Array(length))
  const brought = (issuers: Uint8Array[], ciphertext = new ArrayBuffer(4)) => ({ kind: 'imported', certificate: large, issuers, encryptedKey: { salt: new Uint8Array(16), nonce: new Uint8Array(12), ciphertext } })
  expect(() => mustBeCertificate(brought([small]))).not.toThrow()
  expect(() => mustBeCertificate(brought([large]))).toThrow()
  expect(() => mustBeCertificate(brought([], key.buffer))).toThrow()
  expect(() => mustBeCertificate({ kind: 'self', certificate: small, pkcs8: key })).toThrow()
  expect(() => mustBeCertificate({ kind: 'self', certificate: key, pkcs8: small })).toThrow()
})
