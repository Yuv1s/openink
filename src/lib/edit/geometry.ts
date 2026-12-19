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

/** Where something goes that reads upright in this rectangle of the page as shown. */
// shortcut: everything placed reads upright, as OpenInk can't turn a page yet; keep an item's own turn once it can.
export const upright = (rect: Rect, paper: Paper) => ({ ...fromShown(rect, paper), rotation: turn(-paper.rotation) })

const clamp = (value: number, most: number) => Math.min(Math.max(value, 0), most)

/** The rectangle moved, and shrunk if it must be, to lie wholly on the page as shown. */
export function keepOn({ width, height }: Size, { x, y, w, h }: Rect): Rect {
  const fit = Math.min(1, width / w, height / h)
  const [fitW, fitH] = [w * fit, h * fit]
  return { x: clamp(x, width - fitW), y: clamp(y, height - fitH), w: fitW, h: fitH }
}

/** A rectangle of a page as shown, in the column's CSS pixels. */
export function toColumn({ x, y, w, h }: Rect, { box, width }: ShownPage): Box {
  const scale = box.width / width
  return { left: box.left + x * scale, top: box.top + y * scale, width: w * scale, height: h * scale }
}

/**
 * Where something `size` points big goes when its middle is let go at `middle` in the column: the page it is on, or
 * the nearest one, and its place on that page as shown.
 */
export function dropAt(pages: readonly ShownPage[], middle: Point, size: Size): { page: ShownPage; rect: Rect } {
  const distance = ({ box }: ShownPage) => Math.max(box.top - middle.top, middle.top - box.top - box.height)
  const page = pages.reduce((nearest, page) => (distance(page) < distance(nearest) ? page : nearest))
  const scale = page.box.width / page.width
  const rect = {
    x: (middle.left - page.box.left) / scale - size.width / 2,
    y: (middle.top - page.box.top) / scale - size.height / 2,
    w: size.width,
    h: size.height,
  }
  return { page, rect: keepOn(page, rect) }
}
