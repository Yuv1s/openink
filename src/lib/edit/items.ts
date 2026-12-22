import { overlap, type Rect, type Rotation } from './geometry'
import type { DateFormat } from './text'

/** What the signature picker makes (S3). */
export type SignatureKind = 'signature' | 'initials'

/** What a person fills in about themselves, once. */
export type ProfileField = 'name' | 'email' | 'company' | 'title'

/** What an item is and what it shows. `ink` is its colour. */
export type Content =
  | { type: SignatureKind; props: { pictureId: string; ink: string; /** signatures only */ idLine?: boolean } }
  | { type: 'date'; props: { /** yyyy-MM-dd */ day: string; format: DateFormat; ink: string } }
  | { type: ProfileField; props: { text: string; ink: string } }

export type ItemType = Content['type']

/** Where an item is. Its rectangle is in the unrotated page's points, whatever way the page is shown (D10). */
export interface Place extends Rect {
  pageId: string
  /** How far what it shows is turned, clockwise, on the unrotated page. */
  rotation: Rotation
}

/** Something placed on a page. */
export type Item = Place & Content & { id: string; /** It can't be changed or deleted until it is unlocked. */ locked?: boolean }

export const NAMES: Record<ItemType, string> = {
  signature: 'Signature',
  initials: 'Initials',
  date: 'Date',
  name: 'Name',
  email: 'Email',
  company: 'Company',
  title: 'Title',
}

/** One item added (no `before`), removed (no `after`) or changed, at its place in the items, which is also their order. */
export interface Patch {
  at: number
  before?: Item
  after?: Item
}

/** What one undo takes back. */
export type Step = Patch[]

export const MOST_STEPS = 100

export const applyStep = (items: readonly Item[], step: Step): Item[] =>
  step.reduce((now, { at, before, after }) => now.toSpliced(at, before ? 1 : 0, ...(after ? [after] : [])), [...items])

/**
 * Puts an item in front of the next one on its page that it overlaps, or behind it (-1), so that it shows. Undefined
 * where there is none. Only what an item shows itself counts, not the line under a signature.
 */
export function passNext(items: readonly Item[], id: string, by: 1 | -1): Step | undefined {
  const at = items.findIndex((item) => item.id === id)
  const item = items[at]
  for (let to = at + by; item && items[to]; to += by) {
    if (items[to].pageId === item.pageId && overlap(items[to], item)) return [{ at, before: item }, { at: to, after: item }]
  }
  return undefined
}

export const invertStep = (step: Step): Step =>
  step.toReversed().map(({ at, before, after }) => ({ at, before: after, after: before }))

/** The pages with nothing on them, as "2, 5–7". */
export function emptyPages(items: readonly Pick<Item, 'pageId'>[], pages: readonly { pageId: string }[]) {
  const used = new Set(items.map(({ pageId }) => pageId))
  const runs: [from: number, to: number][] = []
  pages.forEach(({ pageId }, index) => {
    if (used.has(pageId)) return
    const last = runs.at(-1)
    if (last?.[1] === index) last[1]++
    else runs.push([index + 1, index + 1])
  })
  return runs.map(([from, to]) => (from === to ? `${from}` : `${from}–${to}`)).join(', ')
}
