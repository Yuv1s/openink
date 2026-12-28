import type { Box, Point, Size } from '../render/layout'

// Every change between the three spaces an item lives in (D10): the page as its PDF has it (unrotated, in points of
// 1/72 inch, from the top left of the CropBox), the page as it is shown (turned), and CSS pixels in the column.

/** Clockwise, in degrees. */
export type Rotation = 0 | 90 | 180 | 270

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

/** A page as it is shown: its size once turned, in points, and how far it is turned. */
export interface Paper extends Size {
  rotation: Rotation
}

/** A page on screen: where it is in the column, in CSS pixels. */
export interface ShownPage extends Paper {
  index: number // 0-based
  box: Box
}

export const turn = (degrees: number) => (((degrees % 360) + 360) % 360) as Rotation

/** Where a rectangle of the unrotated page is on the page as shown. */
export function toShown({ x, y, w, h }: Rect, { width, height, rotation }: Paper): Rect {
  if (rotation === 90) return { x: width - y - h, y: x, w: h, h: w }
  if (rotation === 180) return { x: width - x - w, y: height - y - h, w, h }
  if (rotation === 270) return { x: y, y: height - x - w, w: h, h: w }
  return { x, y, w, h }
}

/** The way back from toShown. */
export function fromShown({ x, y, w, h }: Rect, { width, height, rotation }: Paper): Rect {
  if (rotation === 90) return { x: y, y: width - x - w, w: h, h: w }
  if (rotation === 180) return { x: width - x - w, y: height - y - h, w, h }
  if (rotation === 270) return { x: height - y - h, y: x, w: h, h: w }
  return { x, y, w, h }
}

/** The same place in the page's own units, up from its origin: left, bottom, right, top. `view` is its visible box in those. */
export function placeOf({ x, y, w, h }: Rect, { view: [left, , , top], userUnit }: { view: readonly number[]; userUnit: number }): [number, number, number, number] {
  const [x0, y1] = [left + x / userUnit, top - y / userUnit]
  return [x0, y1 - h / userUnit, x0 + w / userUnit, y1]
}

/** The way back from placeOf. */
export function rectOf([x0, y0, x1, y1]: readonly number[], { view: [left, , , top], userUnit }: { view: readonly number[]; userUnit: number }): Rect {
  return { x: (x0 - left) * userUnit, y: (top - y1) * userUnit, w: (x1 - x0) * userUnit, h: (y1 - y0) * userUnit }
}

/** Where something goes that reads upright in this rectangle of the page as shown. */
// shortcut: everything placed reads upright, as OpenInk can't turn a page yet; keep an item's own turn once it can.
export const upright = (rect: Rect, paper: Paper) => ({ ...fromShown(rect, paper), rotation: turn(-paper.rotation) })

const clamp = (value: number, most: number) => Math.min(Math.max(value, 0), most)

// How far down a page something may reach that needs `below` points under it. A page too low for both keeps half.
const floor = ({ height }: Size, below: number) => Math.max(height - below, height / 2)

/** The rectangle moved, and shrunk if it must be, to lie wholly on the page as shown, with `below` points left under it. */
export function keepOn(page: Size, { x, y, w, h }: Rect, below = 0): Rect {
  const bottom = floor(page, below)
  const fit = Math.min(1, page.width / w, bottom / h)
  const [fitW, fitH] = [w * fit, h * fit]
  return { x: clamp(x, page.width - fitW), y: clamp(y, bottom - fitH), w: fitW, h: fitH }
}

/** Where a point of the column is on a page as shown, or the nearest point of that page, `edge` points inside it. */
export function pointOn({ box, width, height }: ShownPage, { top, left }: Point, edge = 0) {
  const scale = box.width / width
  const within = (value: number, most: number) => Math.min(Math.max(value, edge), most - edge)
  return { x: within((left - box.left) / scale, width), y: within((top - box.top) / scale, height) }
}

export const pageAt = (pages: readonly ShownPage[], { top, left }: Point) =>
  pages.find(({ box }) => left >= box.left && left <= box.left + box.width && top >= box.top && top <= box.top + box.height)

/** The shortest a side can be made, in points: less is hard to see, and to take hold of again. */
export const LEAST = 8

const LEAST_LENGTH = 24 // of something thinner than that, as a line drawn across is

interface Limits {
  /** How many points to leave under it. */
  below?: number
  /** It may be thinner than LEAST, as a line drawn across is: then its length is what has a limit. */
  thin?: boolean
}

/** How far something can be scaled down in shape. */
const leastScale = ({ w, h }: Pick<Rect, 'w' | 'h'>, thin: boolean) => {
  const [short, long] = [Math.min(w, h), Math.max(w, h)]
  return Math.min(1, thin && short < LEAST - 0.01 ? LEAST_LENGTH / long : LEAST / short)
}

/** Which corner: left or right, top or bottom. */
export type Corner = readonly [x: -1 | 1, y: -1 | 1]

/**
 * The rectangle with a corner dragged `by` points and the opposite one held, within the page as shown. It keeps its
 * shape unless it is `free`.
 */
export function resize(page: Size, rect: Rect, [right, down]: Corner, by: { x: number; y: number }, { free = false, below = 0, thin = false }: Limits & { free?: boolean } = {}): Rect {
  const { x, y, w, h } = rect
  const most = { w: right > 0 ? page.width - x : x + w, h: down > 0 ? floor(page, below) - y : y + h }
  const wanted = { w: w + right * by.x, h: h + down * by.y }
  const within = (value: number, least: number, most: number) => Math.max(Math.min(value, most), least)
  // Along its diagonal, so it follows the pointer whichever way that goes.
  const scale = within(
    (wanted.w * w + wanted.h * h) / (w * w + h * h),
    leastScale(rect, thin),
    Math.min(most.w / w, most.h / h),
  )
  const to = free
    ? { w: within(wanted.w, Math.min(w, LEAST), most.w), h: within(wanted.h, Math.min(h, LEAST), most.h) }
    : { w: w * scale, h: h * scale }
  return { x: right > 0 ? x : x + w - to.w, y: down > 0 ? y : y + h - to.h, ...to }
}

/** The rectangle made larger or smaller about its middle, and kept on the page as shown. */
export function scaled(page: Size, { x, y, w, h }: Rect, by: number, { below = 0, thin = false }: Limits = {}): Rect {
  const scale = Math.max(by, leastScale({ w, h }, thin))
  const to = { x: x - (w * (scale - 1)) / 2, y: y - (h * (scale - 1)) / 2, w: w * scale, h: h * scale }
  return keepOn(page, to, below)
}

/** Where a line of text goes that hangs under a rectangle: from its left, or as far left as the page makes it. */
export function lineUnder({ x, y, h }: Rect, width: number, height: number, page: Size): Rect {
  const w = Math.min(width, page.width)
  return { x: clamp(x, page.width - w), y: y + h, w, h: height }
}

/** The smallest rectangle round both. */
export function around(a: Rect, b: Rect): Rect {
  const [x, y] = [Math.min(a.x, b.x), Math.min(a.y, b.y)]
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y }
}

/** Whether they share more than an edge. */
export const overlap = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

/** A rectangle of a page as shown, in the column's CSS pixels. */
export function toColumn({ x, y, w, h }: Rect, { box, width }: ShownPage): Box {
  const scale = box.width / width
  return { left: box.left + x * scale, top: box.top + y * scale, width: w * scale, height: h * scale }
}

/**
 * Where something `size` points big goes when its middle is let go at `middle` in the column: the page it is on, or
 * the nearest one, and its place on that page as shown, with `below` points left under it.
 */
export function dropAt<Page extends ShownPage>(pages: readonly Page[], middle: Point, size: Size, below = 0): { page: Page; rect: Rect } {
  const distance = ({ box }: Page) => Math.max(box.top - middle.top, middle.top - box.top - box.height)
  const page = pages.reduce((nearest, page) => (distance(page) < distance(nearest) ? page : nearest))
  const scale = page.box.width / page.width
  const rect = {
    x: (middle.left - page.box.left) / scale - size.width / 2,
    y: (middle.top - page.box.top) / scale - size.height / 2,
    w: size.width,
    h: size.height,
  }
  return { page, rect: keepOn(page, rect, below) }
}
