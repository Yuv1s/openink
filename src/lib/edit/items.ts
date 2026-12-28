import { overlap, type Rect, type Rotation } from './geometry'
import type { FieldKind, Person } from '../request/layer'
import type { PageRecord } from '../store'
import type { DateFormat, FontName } from './text'

/** What the signature picker makes (S3). */
export type SignatureKind = 'signature' | 'initials'

/** What a person fills in about themselves, once. */
export type ProfileField = 'name' | 'email' | 'company' | 'title'

export type MarkType = 'check' | 'cross'

/** A plain rectangle: white over what is there, or a colour that what is there shows through. */
export type CoverType = 'whiteout' | 'highlight'

/** What an item is and what it shows. `ink` is its colour. */
export type Content =
  | { type: SignatureKind; props: { pictureId: string; ink: string; /** signatures only */ idLine?: boolean } }
  | { type: 'date'; props: { /** yyyy-MM-dd */ day: string; format: DateFormat; ink: string } }
  | { type: ProfileField; props: { text: string; ink: string } }
  | { type: 'text'; props: { /** Its lines are only broken where a person broke them. */ text: string; ink: string; font?: FontName } }
  | { type: MarkType; props: { ink: string } }
  | { type: CoverType; props: { ink: string } }
  | { type: 'image'; props: { /** in its own colours */ pictureId: string } }
  | { type: 'drawing'; props: Drawing & { ink: string } }
  | { type: 'ask'; props: Asked }

/** A field for somebody else to fill in, in that person's colour. */
export interface Asked {
  personId: string
  field: FieldKind
  required: boolean
  ink: string
}

/** Somebody who is asked to sign, and the colour their fields are shown in here. */
export interface Asking extends Person {
  ink: string
  /** Who they are in the template it was made from. */
  role?: string
}

/** Lines drawn by hand, upright, on a box of `w` by `h` points that is stretched to the item's. */
export interface Drawing {
  /** The points of each line: x, y, x, y… */
  strokes: readonly (readonly number[])[]
  w: number
  h: number
}

export type ItemType = Content['type']
/** What the person places for themselves. */
export type OwnType = Exclude<ItemType, 'ask'>

/** What says what a person typed. */
export type Written = Extract<Content, { props: { text: string } }>
export const isWritten = (content: Content): content is Written => 'text' in content.props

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
  text: 'Text',
  check: 'Checkmark',
  cross: 'Cross',
  whiteout: 'Whiteout',
  highlight: 'Highlight',
  image: 'Image',
  drawing: 'Drawing',
  ask: 'Field',
}

const MARKS = { check: 'M3 13l6 6L21 5', cross: 'M4 4l16 16M20 4L4 20' }
export const PEN = 2 // points

/** What is drawn as a line, on a box of `w` by `h`, for the editor and the finished page alike. */
export function lineArt({ type, props }: Content): { path: string; w: number; h: number; width: number } | undefined {
  if (type === 'check' || type === 'cross') return { path: MARKS[type], w: 24, h: 24, width: 3 }
  return type === 'drawing' ? { path: props.strokes.map(smooth).join(''), w: props.w, h: props.h, width: PEN } : undefined
}

/** A line through the middles between its points, which the points themselves bend. */
function smooth(points: readonly number[]) {
  let path = `M${points[0]} ${points[1]}`
  for (let n = 2; n + 3 < points.length; n += 2) {
    const [x, y] = [points[n], points[n + 1]]
    path += `Q${x} ${y} ${(x + points[n + 2]) / 2} ${(y + points[n + 3]) / 2}`
  }
  // A dot is a line too short to see, as one of no length isn't drawn at all.
  return path + (points.length > 2 ? `L${points.at(-2)} ${points.at(-1)}` : 'l.01 0')
}

export const isCover = (content: Content): content is Extract<Content, { type: CoverType }> => content.type === 'whiteout' || content.type === 'highlight'

/** Whether it is a box that takes any shape. */
export const isBox = (content: Content) => isCover(content) || content.type === 'ask'

/** What each field for somebody else is called. */
export const FIELD_NAMES: Record<FieldKind, string> = {
  signature: 'Signature',
  initials: 'Initials',
  date: 'Date',
  name: 'Name',
  text: 'Text',
  checkbox: 'Checkbox',
}

/** What is written in a field for somebody else. */
export const askSays = ({ field, required }: Pick<Asked, 'field' | 'required'>, who?: string) => `${who ? `${who} · ` : ''}${FIELD_NAMES[field]}${required ? '' : ' (optional)'}`

/** What an item is called: a field for somebody else by what it asks for. */
export const nameOf = (content: Content) => (content.type === 'ask' ? `${FIELD_NAMES[content.props.field]} field` : NAMES[content.type])

/** What whiteout is not (D15). */
export const COVERS = "Covers what's underneath. It doesn't delete it."

export const HIGHLIGHTS = [
  { name: 'Yellow', color: '#ffe95c' },
  { name: 'Green', color: '#b5f2a4' },
  { name: 'Pink', color: '#ffc2dd' },
]

/** Its colour, unless it has its own. */
export const inkOf = ({ props }: Content) => ('ink' in props ? props.ink : undefined)

/** One item added (no `before`), removed (no `after`) or changed, at its place in the items, which is also their order. */
export interface Patch<T> {
  at: number
  before?: T
  after?: T
}

/** What one undo takes back. */
export type Step = Patch<Item>[] | PageStep | FieldStep | PeopleStep

/** A field of the PDF's own form filled in, by its whole name. Without a value it is as the file has it. */
export interface FieldStep {
  field: string
  before?: string
  after?: string
}

/** A change of who is asked to sign, and of the fields of those who no longer are. */
export interface PeopleStep {
  people: { before: readonly Asking[]; after: readonly Asking[] }
  items: Patch<Item>[]
}

/** A change of the pages, and of what was on them. */
export interface PageStep {
  pages: Patch<PageRecord>[]
  items: Patch<Item>[]
}

export const MOST_STEPS = 100

export const applyPatches = <T>(list: readonly T[], patches: readonly Patch<T>[]): T[] =>
  patches.reduce((now, { at, before, after }) => now.toSpliced(at, before ? 1 : 0, ...(after ? [after] : [])), [...list])

/**
 * These steps with a field filled in after them. While `held`, as a text being typed is, it all goes in the step it
 * began with, which is gone again where that leaves nothing changed.
 */
export function fillStep(steps: readonly Step[], step: FieldStep, held: boolean): Step[] {
  const last = steps.at(-1)
  const began = held && last && 'field' in last && last.field === step.field && last.after === step.before ? last : undefined
  const whole = began ? { ...step, before: began.before } : step
  return [...(began ? steps.slice(0, -1) : steps), ...(whole.before === whole.after ? [] : [whole])].slice(-MOST_STEPS)
}

/**
 * Puts an item in front of the next one on its page that it overlaps, or behind it (-1), so that it shows. Undefined
 * where there is none. Only what an item shows itself counts, not the line under a signature. Fields for others are over
 * all else, so those and the rest never pass each other.
 */
export function passNext(items: readonly Item[], id: string, by: 1 | -1): Patch<Item>[] | undefined {
  const at = items.findIndex((item) => item.id === id)
  const item = items[at]
  for (let to = at + by; item && items[to]; to += by) {
    if (items[to].pageId === item.pageId && (items[to].type === 'ask') === (item.type === 'ask') && overlap(items[to], item)) return [{ at, before: item }, { at: to, after: item }]
  }
  return undefined
}

export const invertPatches = <T>(patches: readonly Patch<T>[]): Patch<T>[] =>
  patches.toReversed().map(({ at, before, after }) => ({ at, before: after, after: before }))

/** Pages (from 1, in order) as "page 2" or "pages 2, 5–7". */
export function namePages(numbers: Iterable<number>) {
  const runs: [from: number, to: number][] = []
  for (const number of new Set(numbers)) {
    const last = runs.at(-1)
    if (last?.[1] === number - 1) last[1]++
    else runs.push([number, number])
  }
  const names = runs.map(([from, to]) => (from === to ? `${from}` : `${from}–${to}`)).join(', ')
  return names && `${/[,–]/.test(names) ? 'pages' : 'page'} ${names}`
}

/** The pages with nothing on them. */
export function emptyPages(items: readonly Pick<Item, 'pageId'>[], pages: readonly { pageId: string }[]) {
  const used = new Set(items.map(({ pageId }) => pageId))
  return namePages(pages.flatMap(({ pageId }, index) => (used.has(pageId) ? [] : [index + 1])))
}
