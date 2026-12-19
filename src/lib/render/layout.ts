/** A width and height, in PDF points or CSS pixels depending on where it is used. */
export interface Size {
  width: number
  height: number
}

/** Where a page sits in the scrolled column, in CSS pixels. */
export interface Box extends Size {
  top: number
  left: number
}

export interface Layout {
  boxes: Box[]
  /** The size of the whole column, gaps included: wider than the view when zoomed in. */
  width: number
  height: number
}

/** A point in CSS pixels, from the top left of the column or of the view. */
export interface Point {
  top: number
  left: number
}

/** The most pixels one page canvas may hold, and the longest side (D25): a hostile page size can't exhaust memory. */
export const MAX_CANVAS_PIXELS = 2 ** 24
export const MAX_CANVAS_SIDE = 2 ** 14

/**
 * Lays the pages out in one column, `gap` apart and around, in a view `width` CSS pixels wide. Fitting the width
 * gives the first page at most `maxFit` CSS pixels per point; the rest share its scale, a page wider than the first
 * shrinking to fit. `zoom` multiplies all of that, and a column wider than the view centres its pages.
 */
export function layoutPages(pages: readonly Size[], width: number, gap: number, zoom = 1, maxFit = Infinity): Layout {
  const room = Math.max(width - 2 * gap, 1)
  const fit = Math.min(room / pages[0].width, maxFit)
  const widths = pages.map((page) => Math.min(page.width * fit, room) * zoom)
  const columnWidth = Math.max(width, Math.max(...widths) + 2 * gap)
  let top = gap
  const boxes = pages.map((page, index) => {
    const boxWidth = widths[index]
    const box = { top, left: (columnWidth - boxWidth) / 2, width: boxWidth, height: (boxWidth * page.height) / page.width }
    top += box.height + gap
    return box
  })
  return { boxes, width: columnWidth, height: top }
}

/** The first and last page (0-based) that show between `top` and `bottom`. */
export function visiblePages({ boxes }: Layout, top: number, bottom: number): [number, number] {
  // Called on every scroll event, so the first page is found by bisection, not a walk from page 1.
  let first = 0
  let high = boxes.length - 1
  while (first < high) {
    const middle = (first + high) >> 1
    if (boxes[middle].top + boxes[middle].height <= top) first = middle + 1
    else high = middle
  }
  let last = first
  while (last + 1 < boxes.length && boxes[last + 1].top < bottom) last++
  return [first, last]
}

/** The pages kept drawn: the visible ones and `margin` either side (D25). */
export function windowAround([first, last]: [number, number], pageCount: number, margin = 2): [number, number] {
  return [Math.max(0, first - margin), Math.min(pageCount - 1, last + margin)]
}

/**
 * The scroll position that keeps the same point of the document under the point `at` of the view after the pages
 * move: the reader's place on a resize, the point being zoomed at on a zoom.
 */
export function anchoredScroll(before: Layout, after: Layout, scroll: Point, at: Point = { top: 0, left: 0 }): Point {
  const top = scroll.top + at.top
  const left = scroll.left + at.left
  const [page] = visiblePages(before, top, top)
  const was = before.boxes[page]
  const now = after.boxes[page]
  return {
    top: now.top + ((top - was.top) * now.height) / was.height - at.top,
    left: now.left + ((left - was.left) * now.width) / was.width - at.left,
  }
}

/** Canvas pixels per CSS pixel for a page box: the device pixel ratio, lowered when the canvas would be too big. */
export function canvasScale({ width, height }: Size, devicePixelRatio: number): number {
  return Math.min(
    devicePixelRatio,
    Math.sqrt(MAX_CANVAS_PIXELS / (width * height)),
    MAX_CANVAS_SIDE / width,
    MAX_CANVAS_SIDE / height,
  )
}
