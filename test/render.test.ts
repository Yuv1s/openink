import { describe, expect, it } from 'vitest'
import {
  anchoredScroll,
  canvasScale,
  layoutPages,
  MAX_CANVAS_PIXELS,
  MAX_CANVAS_SIDE,
  visiblePages,
  windowAround,
} from '../src/lib/render/layout'

const letter = { width: 612, height: 792 }
const landscape = { width: 792, height: 612 }

describe('layoutPages', () => {
  it('fits the first page to the width and stacks the pages with a gap between and around them', () => {
    const { boxes, height } = layoutPages([letter, letter, letter], 628, 8)
    expect(boxes.map((box) => box.width)).toEqual([612, 612, 612])
    expect(boxes.map((box) => box.top)).toEqual([8, 808, 1608])
    expect(boxes[0]).toMatchObject({ left: 8, height: 792 })
    expect(height).toBe(2408)
  })

  it('keeps the first page’s zoom for smaller pages and shrinks wider ones to fit, centred', () => {
    const half = { width: 306, height: 396 }
    const { boxes } = layoutPages([letter, half, landscape], 628, 8)
    expect(boxes[1]).toMatchObject({ width: 306, height: 396, left: 161 })
    expect(boxes[2]).toMatchObject({ width: 612, height: (612 * 612) / 792, left: 8 })
  })

  it('stops fitting the width at the most it may scale, and centres the page', () => {
    const { boxes, width } = layoutPages([letter], 1600, 8, 1, 96 / 72)
    expect(boxes[0]).toMatchObject({ width: 816, height: 1056, left: 392 })
    expect(width).toBe(1600)
  })

  it('zooms every page and widens the column past the view, the pages centred in it', () => {
    const { boxes, width, height } = layoutPages([letter, { width: 306, height: 396 }], 628, 8, 2)
    expect(boxes.map((box) => box.width)).toEqual([1224, 612])
    expect(width).toBe(1240)
    expect(boxes.map((box) => box.left)).toEqual([8, 314])
    expect(height).toBe(8 + 1584 + 8 + 792 + 8)
  })
})

describe('visiblePages', () => {
  const layout = layoutPages(Array.from({ length: 300 }, () => letter), 628, 8) // pages every 800 px from 8

  it('finds the pages between two scroll positions', () => {
    expect(visiblePages(layout, 0, 700)).toEqual([0, 0])
    expect(visiblePages(layout, 700, 1700)).toEqual([0, 2])
    expect(visiblePages(layout, 8 + 800 * 150, 8 + 800 * 150 + 500)).toEqual([150, 150])
  })

  it('skips a page whose bottom edge is just above the view, and the gap after it', () => {
    expect(visiblePages(layout, 800, 1200)).toEqual([1, 1]) // page 0 ends at 800
    expect(visiblePages(layout, 803, 1200)).toEqual([1, 1]) // in the gap before page 1
  })

  it('stays on the last page past the end', () => {
    expect(visiblePages(layout, layout.height + 100, layout.height + 900)).toEqual([299, 299])
  })
})

describe('windowAround', () => {
  it('adds two pages either side, within the document', () => {
    expect(windowAround([10, 11], 300)).toEqual([8, 13])
    expect(windowAround([0, 1], 300)).toEqual([0, 3])
    expect(windowAround([298, 299], 300)).toEqual([296, 299])
    expect(windowAround([0, 0], 1)).toEqual([0, 0])
  })
})

describe('anchoredScroll', () => {
  it('moves the view by what the pages above it grew', () => {
    const before = layoutPages([letter, letter, letter, letter], 628, 8)
    const after = layoutPages([letter, { width: 612, height: 1584 }, letter, letter], 628, 8)
    const top = before.boxes[2].top + 100
    expect(anchoredScroll(before, after, { top, left: 0 })).toEqual({ top: after.boxes[2].top + 100, left: 0 })
  })

  it('keeps the same point of the page at the top when the width changes', () => {
    const before = layoutPages([letter, letter, letter], 628, 8)
    const after = layoutPages([letter, letter, letter], 314, 8)
    const top = before.boxes[1].top + before.boxes[1].height / 4
    expect(anchoredScroll(before, after, { top, left: 0 }).top).toBeCloseTo(after.boxes[1].top + after.boxes[1].height / 4)
  })

  it('keeps the point being zoomed at under the same point of the view', () => {
    const before = layoutPages([letter, letter, letter], 628, 8)
    const after = layoutPages([letter, letter, letter], 628, 8, 2)
    const scroll = { top: 900, left: 0 }
    const at = { top: 200, left: 300 }
    const { boxes } = before
    // The document point under `at`, as a fraction of page 2.
    const y = (scroll.top + at.top - boxes[1].top) / boxes[1].height
    const x = (scroll.left + at.left - boxes[1].left) / boxes[1].width
    const moved = anchoredScroll(before, after, scroll, at)
    const page = after.boxes[1]
    expect(moved.top + at.top).toBeCloseTo(page.top + y * page.height)
    expect(moved.left + at.left).toBeCloseTo(page.left + x * page.width)
  })
})

describe('canvasScale', () => {
  it('uses the device pixel ratio for an ordinary page', () => {
    expect(canvasScale({ width: 396, height: 512 }, 2.625)).toBe(2.625)
  })

  it('lowers it so a canvas stays under the pixel and side limits', () => {
    const big = { width: 3000, height: 4000 }
    const scale = canvasScale(big, 3)
    expect(big.width * scale * big.height * scale).toBeCloseTo(MAX_CANVAS_PIXELS)

    const tall = { width: 400, height: 400_000 } // a hostile page size
    expect(tall.height * canvasScale(tall, 3)).toBeCloseTo(MAX_CANVAS_SIDE)
  })
})
