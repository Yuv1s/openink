import { need, Ref, type StrictPdf } from '../sign/strict'
import type { FieldKind, Manifest, RequestField } from './layer'

// What a request says of itself, as JSON in one exact form. A file's is read here and nowhere else, and everything in it
// comes from outside (BUILDPLAN §11).

export const MOST_PEOPLE = 10
export const MOST_FIELDS = 100 // for one person
export const MOST_NAME = 200 // characters, of a name, a title or an address
const MOST_BYTES = 256 * 1024
export const MOST_TEXT = 2000 // characters, of a text field
export const MOST_PIXELS = 4_000_000 // of one picture
export const MOST_PIXELS_IN_ALL = 16_000_000 // of a turn's pictures: a hundred big ones pack into almost nothing
export const LEAST_SIDE = 0.1 // of the page's own units, which can be large
const FURTHEST = 100_000 // of those units, past any page
const KINDS = new Set<FieldKind>(['signature', 'initials', 'date', 'name', 'text', 'checkbox'])

// What doesn't show or turns the direction of text can make it read as another. Kinds that a later Unicode adds to are
// left out, as one browser would then refuse what another wrote; `readable` marks those where text is shown.
const UNSEEN = /[\p{Cc}\p{Cs}\p{Bidi_C}\u2028\u2029]/gu
/** Text as it may go into a request. */
export const cleaned = (text: string, lines = false) => text.replace(UNSEEN, (char) => (lines && char === '\n' ? char : ''))
export const isClean = (text: unknown, most = MOST_NAME, lines = false): text is string =>
  typeof text === 'string' && text.length <= most && cleaned(text, lines) === text

/** Whether two fields have some of the page in common. Touching is fine. */
export const overlaps = (a: RequestField, b: RequestField) =>
  a.page === b.page && a.rect[0] < b.rect[2] && b.rect[0] < a.rect[2] && a.rect[1] < b.rect[3] && b.rect[1] < a.rect[3]

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const whoOf = (value: unknown) => {
  need(isObject(value) && isClean(value.name) && value.name.trim() && isClean(value.email))
  return { name: value.name, email: value.email }
}

/** Only what a request has, each checked, in the one order. Throws at anything that isn't as OpenInk makes it. */
function checked(value: unknown): Manifest {
  need(isObject(value) && value.version === 1)
  const { id, title, createdAt, people, fields } = value
  need(typeof id === 'string' && /^[0-9a-f]{32}$/.test(id) && isClean(title) && title.trim())
  need(typeof createdAt === 'string' && /^\d{4}-/.test(createdAt) && Date.parse(createdAt) && new Date(createdAt).toISOString() === createdAt)
  need(Array.isArray(people) && people.length > 0 && people.length <= MOST_PEOPLE)
  need(Array.isArray(fields) && fields.length <= MOST_PEOPLE * MOST_FIELDS)
  const manifest: Manifest = {
    version: 1,
    id,
    title,
    createdAt,
    sender: whoOf(value.sender),
    people: people.map((person: unknown) => {
      need(isObject(person) && typeof person.id === 'string' && /^p\d{1,4}$/.test(person.id))
      return { id: person.id, ...whoOf(person) }
    }),
    fields: fields.map((field: unknown): RequestField => {
      need(isObject(field))
      const { id, personId, type, page, rect, rotation, required } = field
      need(typeof id === 'string' && /^f\d{1,6}$/.test(id) && typeof personId === 'string' && KINDS.has(type as FieldKind))
      need(Number.isInteger(page) && (page as number) >= 0)
      need(Array.isArray(rect) && rect.length === 4)
      need(rect.every((side) => typeof side === 'number' && Math.abs(side) <= FURTHEST && Math.round(side * 1000) / 1000 === side))
      const [x0, y0, x1, y1] = rect as RequestField['rect']
      need(x1 - x0 >= LEAST_SIDE && y1 - y0 >= LEAST_SIDE)
      need(rotation === 0 || rotation === 90 || rotation === 180 || rotation === 270)
      need(required === true || (required === false && (type === 'text' || type === 'checkbox')))
      return { id, personId, type: type as FieldKind, page: page as number, rect: [x0, y0, x1, y1], rotation, required }
    }),
  }
  const ids = new Set(manifest.people.map((person) => person.id))
  need(ids.size === people.length && new Set(manifest.fields.map((field) => field.id)).size === fields.length)
  need(manifest.fields.every(({ personId }) => ids.has(personId)))
  for (const one of ids) need(manifest.fields.filter(({ personId }) => personId === one).length <= MOST_FIELDS)
  manifest.fields.forEach((field, at) => need(!manifest.fields.slice(0, at).some((other) => overlaps(field, other))))
  return manifest
}

/** The one way in which a request is written. */
export function writeManifest(manifest: Manifest): Uint8Array {
  const bytes = new TextEncoder().encode(JSON.stringify(checked(manifest)))
  need(bytes.length <= MOST_BYTES)
  return bytes
}

/**
 * Reads a request from a file. It counts only if writing it gives the same bytes, so a key that is unknown or there twice,
 * another order, a space or another way to write a number or a letter are all refused.
 */
export function readManifest(bytes: Uint8Array): Manifest {
  need(bytes.length <= MOST_BYTES)
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes))
  } catch {
    need(false)
  }
  const manifest = checked(value)
  const again = writeManifest(manifest)
  need(again.length === bytes.length && again.every((byte, at) => byte === bytes[at]))
  return manifest
}

/** The request that a file holds, if it says that it is one. Throws when it says so but what it holds isn't as OpenInk makes it. */
export async function manifestIn(pdf: StrictPdf): Promise<Manifest | undefined> {
  const catalog = await pdf.dict(pdf.trailer.get('Root'))
  const held = catalog?.get('OpenInkRequest')
  if (held === undefined) return undefined
  const { value, stream } = await pdf.find(held)
  need(held instanceof Ref && stream && value instanceof Map && value.size === 1) // its length, and no filter
  return readManifest(stream)
}
