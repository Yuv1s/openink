import { DATE_FORMATS } from '../edit/text'
import { MOST_LETTERS, MOST_WRITTEN } from '../edit/form'
import { MOST_PAGES } from '../edit/pages'
import type { Step } from '../edit/items'
import { MOST_PEOPLE } from '../request/manifest'
import type { DocumentRecord, Everything, Profile, SourceRecord } from '../store'
import { MAX_CHAIN_BYTES } from '../sign/problem'
import { BackupError } from './file'

// What a backup holds is checked before it takes the place of anything. Someone can be handed a backup and its passphrase,
// so it is no more than a file from outside: a record of the wrong shape would leave a document, or OpenInk, that can't open.

type Check = (value: unknown) => boolean

const text: Check = (value) => typeof value === 'string'
// More than a form takes, as a backup that is refused is lost: an input method can go over the most while it writes.
const filled: Check = (value) => typeof value === 'string' && value.length <= MOST_LETTERS * 2
const id: Check = (value) => typeof value === 'string' && value.length > 0 && value.length <= 100
const number: Check = (value) => typeof value === 'number' && Number.isFinite(value)
const size: Check = (value) => number(value) && (value as number) > 0
const count: Check = (value) => Number.isSafeInteger(value) && (value as number) >= 0
// One more can always be told from it.
const revision: Check = (value) => count(value) && (value as number) <= 2 ** 50
const yes: Check = (value) => typeof value === 'boolean'
const color: Check = (value) => typeof value === 'string' && /^#[0-9a-f]{6}$/.test(value)
const day: Check = (value) => typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(value)
const oneOf = (...all: readonly unknown[]): Check => (value) => all.includes(value)
const maybe = (check: Check): Check => (value) => value === undefined || check(value)
const either = (...checks: Check[]): Check => (value) => checks.some((check) => check(value))
const both = (...checks: Check[]): Check => (value) => checks.every((check) => check(value))
const list = (check: Check, most = Infinity): Check => (value) => Array.isArray(value) && value.length <= most && value.every(check)
const file = (type: string): Check => (value) => value instanceof Blob && value.type === type
const bytes = (length?: number): Check => (value) => value instanceof Uint8Array && value.length > 0 && (length === undefined || value.length === length)
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype
const shape = (fields: Record<string, Check>): Check => (value) => record(value) && Object.entries(fields).every(([name, check]) => check(value[name]))

const turned = oneOf(0, 90, 180, 270)
const page = both(shape({ pageId: id, rotation: turned }), either(shape({ sourceId: id, sourceIndex: count }), shape({ width: size, height: size })))

const PROPS: Record<string, Check> = {
  signature: shape({ pictureId: id, ink: color, idLine: maybe(yes) }),
  initials: shape({ pictureId: id, ink: color }),
  date: shape({ day, format: oneOf(...DATE_FORMATS), ink: color }),
  text: shape({ text, ink: color, font: maybe(text) }),
  image: shape({ pictureId: id }),
  ask: shape({ personId: (value) => personId(value), field: oneOf('signature', 'initials', 'date', 'name', 'text', 'checkbox'), required: yes, ink: color }),
  drawing: shape({ strokes: list((line) => list(number)(line) && (line as number[]).length >= 2 && (line as number[]).length % 2 === 0), w: size, h: size, ink: color }),
  ...Object.fromEntries(['name', 'email', 'company', 'title'].map((type) => [type, shape({ text, ink: color })])),
  ...Object.fromEntries(['check', 'cross', 'whiteout', 'highlight'].map((type) => [type, shape({ ink: color })])),
}
const item = both(
  shape({ id, pageId: id, x: number, y: number, w: size, h: size, rotation: turned, locked: maybe(yes) }),
  (value) => record(value) && typeof value.type === 'string' && Object.hasOwn(PROPS, value.type) && PROPS[value.type](value.props),
)

const personId: Check = (value) => typeof value === 'string' && /^p\d{1,4}$/.test(value)
const people = both(
  list(shape({ id: personId, name: text, email: text, ink: color, role: maybe(text) }), MOST_PEOPLE),
  (value) => new Set((value as { id: string }[]).map(({ id }) => id)).size === (value as unknown[]).length,
)

const patches = (check: Check) => list(both(shape({ at: count, before: maybe(check), after: maybe(check) }), (patch) => record(patch) && !!(patch.before ?? patch.after)))
/** One kind of step, which the editor tells from the others by the name that only it has. */
const stepOf = (kind: 'pages' | 'field' | 'people', fields: Record<string, Check>) =>
  both(shape(fields), (value) => ['pages', 'field', 'people'].every((name) => name === kind || !Object.hasOwn(value as object, name)))
const step = either(
  patches(item),
  stepOf('pages', { pages: patches(page), items: patches(item) }),
  stepOf('field', { field: text, before: maybe(filled), after: maybe(filled) }),
  stepOf('people', { people: shape({ before: people, after: people }), items: patches(item) }),
)

const signed = shape({
  revision,
  sessionId: bytes(16),
  pdf: maybe(file('application/pdf')),
  removed: list(text),
  signer: text,
  location: text,
  flatten: yes,
  keepFiles: yes,
  fingerprint: maybe(text),
  createdAt: number,
})

const everything = shape({
  sources: list(shape({ id, documentId: id, bytes: file('application/pdf'), name: text, pageCount: count })),
  documents: list(
    shape({
      id,
      title: text,
      revision,
      pages: both(list(page, MOST_PAGES), (pages) => (pages as unknown[]).length > 0),
      baseId: maybe(id),
      items: list(item),
      formValues: (value) => record(value) && Object.values(value).every(filled) && Object.values(value).join('').length <= MOST_WRITTEN * 5,
      people: maybe(people),
      template: maybe(yes),
      createdAt: number,
      updatedAt: number,
      thumbnail: maybe(file('image/png')),
      signed: maybe(signed),
    }),
  ),
  history: list(shape({ documentId: id, undo: list(step), redo: list(step) })),
  pictures: list(shape({ id, documentId: id, png: file('image/png') })),
  signatures: list(
    shape({
      id,
      kind: oneOf('signature', 'initials'),
      source: oneOf('draw', 'type', 'upload'),
      ink: color,
      png: file('image/png'),
      width: size,
      height: size,
      isDefault: yes,
      createdAt: number,
    }),
  ),
  requests: list(
    shape({
      id: (value) => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value),
      documentId: id,
      people: both(list(shape({ name: text, email: text }), MOST_PEOPLE), (people) => (people as unknown[]).length > 0),
      turns: count,
      pdf: file('application/pdf'),
      digest: (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value),
      here: yes,
      sentAt: maybe(number),
    }),
  ),
  profile: maybe(
    shape({
      ...(Object.fromEntries(['name', 'email', 'company', 'title', 'initials'].map((field) => [field, maybe(text)])) as Record<'name', Check>),
      dateFormat: maybe(oneOf(...DATE_FORMATS)),
      ink: maybe(color),
      idLine: maybe(yes),
      flatten: maybe(yes),
      snap: maybe(yes),
    } satisfies Partial<Record<keyof Profile, Check>>),
  ),
})

const sides = <T,>({ before, after }: { before?: T; after?: T }) => [before, after].filter((side) => side !== undefined)

/** Whether every file and picture that a document shows is there, or would show after an undo or a redo. */
function isWhole({ id, pages, items, people, baseId }: DocumentRecord, steps: readonly Step[], sources: Map<string, SourceRecord>, pictures: Set<string>) {
  const fileOf = (sourceId: string) => {
    const source = sources.get(sourceId)
    return source?.documentId === id ? source : undefined
  }
  return (
    (baseId === undefined || !!fileOf(baseId)) &&
    items.every((item) => item.type !== 'ask' || (!!people?.some(({ id }) => id === item.props.personId) && pages.some(({ pageId }) => pageId === item.pageId))) &&
    [...pages, ...steps.flatMap((step) => ('pages' in step ? step.pages.flatMap(sides) : []))].every((page) => !('sourceId' in page) || page.sourceIndex < (fileOf(page.sourceId)?.pageCount ?? 0)) &&
    [...items, ...steps.flatMap((step) => ('field' in step ? [] : ('items' in step ? step.items : step).flatMap(sides)))].every(({ props }) => !('pictureId' in props) || pictures.has(`${id} ${props.pictureId}`))
  )
}

/** What a certificate goes into a backup as. One that OpenInk made has its key in the open: the file itself is what's locked. */
export type PortableCertificate =
  | { kind: 'self'; certificate: Uint8Array<ArrayBuffer>; pkcs8: Uint8Array<ArrayBuffer> }
  | {
      kind: 'imported'
      certificate: Uint8Array<ArrayBuffer>
      issuers: Uint8Array<ArrayBuffer>[]
      /** Still under its own passphrase. */
      encryptedKey: { salt: Uint8Array<ArrayBuffer>; nonce: Uint8Array<ArrayBuffer>; ciphertext: ArrayBuffer }
    }

const MOST_KEY_BYTES = 64 * 1024 // the largest that import.ts takes, RSA of 8,192 bits, is under 5 kB
const within = (value: { byteLength: number }) => value.byteLength <= MOST_KEY_BYTES

const certificate = either(
  shape({ kind: oneOf('self'), certificate: bytes(), pkcs8: both(bytes(), (value) => within(value as Uint8Array)) }),
  shape({
    kind: oneOf('imported'),
    certificate: bytes(),
    issuers: list(bytes(), 100),
    encryptedKey: shape({ salt: bytes(16), nonce: bytes(12), ciphertext: (value) => value instanceof ArrayBuffer && within(value) }),
  }),
)

export type Records = Omit<Everything, 'certificate'>

/** Whether no two would be kept under the same key, where the last would take the place of the others unseen. */
const eachOnce = <T,>(records: readonly T[], keyOf: (record: T) => string) => new Set(records.map(keyOf)).size === records.length

/** Throws BackupError unless these are records as OpenInk keeps them. */
export function mustBeRecords(value: unknown): asserts value is Records {
  if (everything(value)) {
    const { sources, documents, pictures, history, signatures, requests } = value as Records
    const idOf = ({ id }: { id: string }) => id
    const pictureOf = ({ id, documentId }: { id: string; documentId: string }) => `${documentId} ${id}`
    const files = new Map(sources.map((source) => [source.id, source]))
    const shown = new Set(pictures.map(pictureOf))
    const steps = new Map(history.map(({ documentId, undo, redo }) => [documentId, [...undo, ...redo]]))
    const once = [sources, documents, signatures, requests].every((all) => eachOnce<{ id: string }>(all, idOf)) && eachOnce(pictures, pictureOf) && [history, requests].every((all) => eachOnce<{ documentId: string }>(all, ({ documentId }) => documentId))
    const known = new Set(documents.map(idOf))
    if (once && requests.every(({ documentId }) => known.has(documentId)) && documents.every((document) => isWhole(document, steps.get(document.id) ?? [], files, shown))) return
  }
  throw new BackupError('broken')
}

export function mustBeCertificate(value: unknown): asserts value is PortableCertificate {
  if (certificate(value)) {
    const all = value as PortableCertificate
    const chain = [all.certificate, ...(all.kind === 'imported' ? all.issuers : [])]
    if (chain.reduce((size, { length }) => size + length, 0) <= MAX_CHAIN_BYTES) return
  }
  throw new BackupError('broken')
}
