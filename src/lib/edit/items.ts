import type { Rect, Rotation } from './geometry'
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
export type Item = Place & Content & { id: string }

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

export const invertStep = (step: Step): Step =>
  step.toReversed().map(({ at, before, after }) => ({ at, before: after, after: before }))
