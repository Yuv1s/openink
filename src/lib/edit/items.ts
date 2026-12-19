import type { Rect, Rotation } from './geometry'

/** What the signature picker makes (S3). */
export type SignatureKind = 'signature' | 'initials'

/** Something placed on a page. Its rectangle is in the unrotated page's points, whatever way the page is shown (D10). */
export interface Item extends Rect {
  id: string
  type: SignatureKind
  pageId: string
  /** How far what it shows is turned, clockwise, on the unrotated page. */
  rotation: Rotation
  props: { pictureId: string }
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
