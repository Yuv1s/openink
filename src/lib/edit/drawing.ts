import { toShown, upright, type Paper, type Rect } from './geometry'
import { PEN, type Drawing, type Item, type Place } from './items'

export const MOST_POINTS = 10_000 // of one drawing, which is saved whole with each line

const round = (value: number) => Math.round(value * 100) / 100

/**
 * A line drawn on a page as shown, as an item's place and drawing: added to those of `item`, or a new one's. Undefined
 * where `item` has no room for more.
 */
export function drawOn(page: Paper, line: readonly number[], item?: Item): { place: Omit<Place, 'pageId'>; drawing: Drawing } | undefined {
  const strokes = [line]
  if (item?.type === 'drawing') {
    const { x, y, w, h } = toShown(item, page)
    const { props } = item
    strokes.unshift(...props.strokes.map((stroke) => stroke.map((value, n) => (n % 2 ? y + (value * h) / props.h : x + (value * w) / props.w))))
  }
  if (strokes.reduce((sum, { length }) => sum + length / 2, 0) > MOST_POINTS && item) return undefined
  const side = (from: 0 | 1) => {
    const all = strokes.flatMap((stroke) => stroke.filter((_, n) => n % 2 === from))
    const least = all.reduce((a, b) => Math.min(a, b)) - PEN / 2
    return [least, all.reduce((a, b) => Math.max(a, b)) + PEN / 2 - least]
  }
  const [[x, w], [y, h]] = [side(0), side(1)]
  const rect: Rect = { x, y, w, h }
  return {
    place: upright(rect, page),
    drawing: { strokes: strokes.map((stroke) => stroke.map((value, n) => round(value - (n % 2 ? y : x)))), w: round(w), h: round(h) },
  }
}
