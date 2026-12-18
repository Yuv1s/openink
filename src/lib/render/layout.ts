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
  /** The height of the whole column, gaps included. */
  height: number
}

/** The most pixels one page canvas may hold, and the longest side (D25): a hostile page size can't exhaust memory. */
export const MAX_CANVAS_PIXELS = 2 ** 24
export const MAX_CANVAS_SIDE = 2 ** 14

/**
 * Lays the pages out in one column `width` CSS pixels wide, `gap` apart and around. The first page fits the
 * width and the rest share its zoom; a page wider than the first is shrunk to fit.
 */
export function layoutPages(pages: readonly Size[], width: number, gap: number): Layout {
  const room = Math.max(width - 2 * gap, 1)
  const zoom = room / pages[0].width
  let top = gap
  const boxes = pages.map((page) => {
    const boxWidth = Math.min(page.width * zoom, room)
    const box = { top, left: (width - boxWidth) / 2, width: boxWidth, height: (boxWidth * page.height) / page.width }
    top += box.height + gap
    return box
  })
  return { boxes, height: top }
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

/** The scroll position that keeps the same point of the top visible page in view after the pages move. */
export function anchoredScrollTop(before: Layout, after: Layout, scrollTop: number): number {
  const [page] = visiblePages(before, scrollTop, scrollTop)
  const was = before.boxes[page]
  const now = after.boxes[page]
  return now.top + ((scrollTop - was.top) * now.height) / was.height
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
