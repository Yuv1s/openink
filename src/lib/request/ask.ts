import { placeOf, turn } from '../edit/geometry'
import type { Asked, Item } from '../edit/items'
import type { PageBox } from '../export/write'
import type { OpenLink } from '../store'
import type { FieldKind, Manifest, Person, RequestField } from './layer'
import { cleaned, LEAST_SIDE, MOST_FIELDS, MOST_NAME, MOST_PEOPLE, overlaps } from './manifest'

// What a person prepares in the editor, made into a request (BUILDPLAN §11).

/** Fields that may be left empty by whoever they are for. */
export const mayBeOptional = (field: FieldKind) => field === 'text' || field === 'checkbox'

// One for each person, dark enough for their name in it to be read on white.
export const PERSON_INKS = ['#1d4ed8', '#be185d', '#15803d', '#b45309', '#7e22ce', '#0e7490', '#b91c1c', '#4d7c0f', '#4338ca', '#57534e']
/** The first colour that none of these people has. */
export const inkFor = (people: readonly { ink: string }[]) => PERSON_INKS.find((ink) => !people.some((person) => person.ink === ink)) ?? PERSON_INKS[0]

/** Whether they are one person, by their email if both have one. */
export const isSame = (a: Omit<Person, 'id'>, b: Omit<Person, 'id'>) => {
  const [one, other] = [a, b].map(({ name, email }) => ({ name: name.trim().toLowerCase(), email: email.trim().toLowerCase() }))
  return one.email && other.email ? one.email === other.email : !!one.name && one.name === other.name
}

/**
 * Whether what was signed here, with `done` turns then, goes back through this link. Only through one that can be the
 * sender's, so made before anybody signed or right after they did. That doesn't prove it is: anybody with that copy can
 * have made it.
 */
export const goesBack = ({ owner, first }: OpenLink, { people, sender }: Manifest, done: number) =>
  done > 0 && !owner && (!first || isSame(people[first - 1], sender)) && !isSame(people[done - 1], sender)

/** Why a request can't be sent yet, as far as the person can do something about it. */
export type AskProblem =
  | { why: 'nobody' | 'too-many-people' | 'no-title' | 'no-sender' }
  | { why: 'no-name' | 'no-fields' | 'too-many-fields'; person: Person }
  | { why: 'overlap'; /** The items. */ ids: [string, string] }
  | { why: 'astray'; /** The item, for nobody on the list or not wholly on a page. Only a tampered backup makes one. */ ids: [string] }

type AskItem = Extract<Item, { type: 'ask' }>
const isAsk = (item: Item): item is AskItem => item.type === 'ask'
const round = (value: number) => Math.round(value * 1000) / 1000
/** Whether it is wholly on what is shown of the page, but for the rounding, and large enough to be a field. */
const isOn = ([x0, y0, x1, y1]: RequestField['rect'], { view: [left, bottom, right, top] }: PageBox) =>
  x1 - x0 >= LEAST_SIDE && y1 - y0 >= LEAST_SIDE && x0 >= left - 0.001 && y0 >= bottom - 0.001 && x1 <= right + 0.001 && y1 <= top + 0.001
const said = (text: string) => cleaned(text.trim().slice(0, MOST_NAME)).trim()

interface Preparing {
  title: string
  sender: Omit<Person, 'id'>
  /** In the order in which they sign. */
  people: readonly Person[]
  items: readonly Item[]
  /** In order, with the pages' own ids. */
  pages: readonly { pageId: string; box: PageBox }[]
}

/** The request that this makes, new each time, or what is in its way. */
export function askFor({ title, sender, people, items, pages }: Preparing): Manifest | AskProblem {
  if (!people.length) return { why: 'nobody' }
  if (people.length > MOST_PEOPLE) return { why: 'too-many-people' }
  if (!said(title)) return { why: 'no-title' }
  if (!said(sender.name)) return { why: 'no-sender' }
  const asked = items.filter(isAsk)
  for (const person of people) {
    if (!said(person.name)) return { why: 'no-name', person }
    const count = asked.filter(({ props }) => props.personId === person.id).length
    if (!count) return { why: 'no-fields', person }
    if (count > MOST_FIELDS) return { why: 'too-many-fields', person }
  }
  const fields: RequestField[] = []
  for (const [at, item] of asked.entries()) {
    const page = pages.findIndex(({ pageId }) => pageId === item.pageId)
    const { personId, field, required }: Asked = item.props
    const rect = page >= 0 && (placeOf(item, pages[page].box).map(round) as RequestField['rect'])
    if (!rect || !isOn(rect, pages[page].box) || !people.some(({ id }) => id === personId)) return { why: 'astray', ids: [item.id] }
    fields.push({
      id: `f${at + 1}`,
      personId,
      type: field,
      page,
      rect,
      rotation: turn(-item.rotation),
      required: required || !mayBeOptional(field),
    })
  }
  for (const [at, field] of fields.entries()) {
    const under = fields.findIndex((other, n) => n < at && overlaps(field, other))
    if (under >= 0) return { why: 'overlap', ids: [asked[under].id, asked[at].id] }
  }
  return {
    version: 1,
    id: Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join(''),
    title: said(title),
    createdAt: new Date().toISOString(),
    sender: { name: said(sender.name), email: said(sender.email) },
    people: people.map(({ id, name, email }) => ({ id, name: said(name), email: said(email) })),
    fields,
  }
}
