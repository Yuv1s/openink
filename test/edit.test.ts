import { describe, expect, it } from 'vitest'
import { around, dropAt, fromShown, keepOn, LEAST, lineUnder, resize, scaled, toColumn, toShown, turn, type Corner, type Rotation, type ShownPage } from '../src/lib/edit/geometry'
import { applyStep, invertStep, type Item, type Step } from '../src/lib/edit/items'

const rect = { x: 10, y: 20, w: 100, h: 40 }
// A 600 by 800 page, as it is shown at each turn.
const shown = (rotation: Rotation) => ({ width: rotation % 180 ? 800 : 600, height: rotation % 180 ? 600 : 800, rotation })

describe('a rectangle on a turned page', () => {
  it('shows where the page was turned to', () => {
    expect(toShown(rect, shown(0))).toEqual(rect)
    // Near the top left: a quarter turn clockwise takes it to the top right, then bottom right, then bottom left.
    expect(toShown(rect, shown(90))).toEqual({ x: 740, y: 10, w: 40, h: 100 })
    expect(toShown(rect, shown(180))).toEqual({ x: 490, y: 740, w: 100, h: 40 })
    expect(toShown(rect, shown(270))).toEqual({ x: 20, y: 490, w: 40, h: 100 })
  })

  it('comes back to where it was', () => {
    for (const rotation of [0, 90, 180, 270] as const) {
      expect(fromShown(toShown(rect, shown(rotation)), shown(rotation))).toEqual(rect)
    }
  })

  it('turns in whole circles', () => {
    expect([turn(-90), turn(360), turn(450)]).toEqual([270, 0, 90])
  })
})

describe('keeping an item on its page', () => {
  const page = { width: 600, height: 800 }

  it('moves it in from every edge, and leaves it alone inside', () => {
    expect(keepOn(page, rect)).toEqual(rect)
    expect(keepOn(page, { ...rect, x: -5, y: -5 })).toEqual({ ...rect, x: 0, y: 0 })
    expect(keepOn(page, { ...rect, x: 590, y: 790 })).toEqual({ ...rect, x: 500, y: 760 })
  })

  it('shrinks it to a page it is too big for, in proportion', () => {
    expect(keepOn({ width: 50, height: 800 }, rect)).toEqual({ x: 0, y: 20, w: 50, h: 20 })
  })

  it('leaves room for what hangs under it', () => {
    expect(keepOn(page, { ...rect, y: 790 }, 12)).toEqual({ ...rect, y: 748 })
    expect(keepOn(page, { ...rect, y: 748 }, 12)).toEqual({ ...rect, y: 748 })
    // A page lower than that room still shows something.
    const tiny = keepOn({ width: 600, height: 10 }, rect, 12)
    expect(tiny.h).toBeGreaterThan(0)
    expect(tiny.y + tiny.h).toBeLessThanOrEqual(10)
  })
})

describe('resizing by a corner', () => {
  const page = { width: 600, height: 800 }
  const from = { x: 200, y: 300, w: 100, h: 40 }
  const opposite = ([x, y]: Corner, r: typeof from) => [x > 0 ? r.x : r.x + r.w, y > 0 ? r.y : r.y + r.h]
  const CORNERS: Corner[] = [[-1, -1], [1, -1], [-1, 1], [1, 1]]

  it('holds the opposite corner, and the shape', () => {
    for (const corner of CORNERS) {
      const to = resize(page, from, corner, { x: 50 * corner[0], y: 20 * corner[1] })
      expect([to.w, to.h].map((side) => Math.round(side * 1000) / 1000)).toEqual([150, 60])
      expect(opposite(corner, to)).toEqual(opposite(corner, from))
      // Along one side only, it still keeps its shape.
      const wider = resize(page, from, corner, { x: 50 * corner[0], y: 0 })
      expect(wider.w / wider.h).toBeCloseTo(2.5)
      expect(wider.w).toBeGreaterThan(100)
    }
  })

  it('takes any shape when that is asked for', () => {
    expect(resize(page, from, [1, 1], { x: 50, y: -10 }, { free: true })).toEqual({ x: 200, y: 300, w: 150, h: 30 })
    expect(resize(page, from, [-1, -1], { x: 50, y: -10 }, { free: true })).toEqual({ x: 250, y: 290, w: 50, h: 50 })
  })

  it('stops at the edges of the page, and above what hangs under it', () => {
    for (const free of [false, true]) {
      for (const corner of CORNERS) {
        const to = resize(page, from, corner, { x: 5000 * corner[0], y: 5000 * corner[1] }, { free, below: 12 })
        expect(Math.min(to.x, to.y)).toBeGreaterThanOrEqual(-1e-9)
        expect(to.x + to.w).toBeLessThanOrEqual(600 + 1e-9)
        expect(to.y + to.h).toBeLessThanOrEqual(788 + 1e-9)
        expect(opposite(corner, to)[0]).toBeCloseTo(opposite(corner, from)[0])
        expect(opposite(corner, to)[1]).toBeCloseTo(opposite(corner, from)[1])
        if (!free) expect(to.w / to.h).toBeCloseTo(2.5)
      }
    }
  })

  it('never turns it inside out, or makes it too small to take hold of again', () => {
    for (const free of [false, true]) {
      const to = resize(page, from, [1, 1], { x: -5000, y: -5000 }, { free })
      expect(Math.min(to.w, to.h)).toBeCloseTo(LEAST)
    }
    // One that is already smaller may stay as it is, but not shrink.
    const small = { x: 0, y: 0, w: 20, h: 4 }
    expect(resize(page, small, [1, 1], { x: -10, y: -10 })).toEqual(small)
  })

  it('grows and shrinks in steps about its middle, and moves in from an edge', () => {
    expect(scaled(page, from, 1.5)).toEqual({ x: 175, y: 290, w: 150, h: 60 })
    expect(scaled(page, { ...from, x: 0 }, 1.5)).toEqual({ x: 0, y: 290, w: 150, h: 60 })
    expect(scaled(page, from, 0.01).h).toBeCloseTo(LEAST)
    expect(scaled(page, { x: 0, y: 0, w: 600, h: 240 }, 1.5)).toEqual({ x: 0, y: 0, w: 600, h: 240 })
  })
})

describe('the line under a signature', () => {
  const page = { width: 600, height: 800 }

  it('starts where the signature does, and moves in where the page ends', () => {
    expect(lineUnder(rect, 160, 12, page)).toEqual({ x: 10, y: 60, w: 160, h: 12 })
    expect(lineUnder({ ...rect, x: 500 }, 160, 12, page)).toEqual({ x: 440, y: 60, w: 160, h: 12 })
    expect(lineUnder(rect, 900, 12, page)).toEqual({ x: 0, y: 60, w: 600, h: 12 })
  })

  it('is framed together with it', () => {
    expect(around(rect, { x: 5, y: 60, w: 160, h: 12 })).toEqual({ x: 5, y: 20, w: 160, h: 52 })
  })
})

describe('letting something go in the column', () => {
  const page = (index: number, top: number): ShownPage => {
    return { index, box: { top, left: 50, width: 300, height: 400 }, ...shown(0) } // at half size
  }
  const pages = [page(0, 8), page(1, 416)]
  const size = { width: 100, height: 40 }

  it('puts its middle there, on the page under it', () => {
    const { page, rect } = dropAt(pages, { top: 416 + 200, left: 50 + 150 }, size)
    expect(page.index).toBe(1)
    expect(rect).toEqual({ x: 250, y: 380, w: 100, h: 40 })
    expect(toColumn(rect, page)).toEqual({ left: 175, top: 606, width: 50, height: 20 })
  })

  it('takes the nearest page from the gap, or from past the ends', () => {
    expect(dropAt(pages, { top: 409, left: 200 }, size)).toMatchObject({ page: { index: 0 }, rect: { y: 760 } })
    expect(dropAt(pages, { top: 415, left: 200 }, size)).toMatchObject({ page: { index: 1 }, rect: { y: 0 } })
    expect(dropAt(pages, { top: 5000, left: 0 }, size)).toMatchObject({ page: { index: 1 }, rect: { x: 0, y: 760 } })
    expect(dropAt(pages, { top: 5000, left: 0 }, size, 12)).toMatchObject({ page: { index: 1 }, rect: { x: 0, y: 748 } })
  })
})

describe('steps', () => {
  const item = (id: string, x = 0): Item => {
    return { id, type: 'signature', pageId: 'p', x, y: 0, w: 1, h: 1, rotation: 0, props: { pictureId: 's', ink: '#000' } }
  }
  const items = [item('a'), item('b'), item('c')]

  it('add, change and remove, and are taken back in order', () => {
    const steps: [Step, string][] = [
      [[{ at: 3, after: item('d') }], 'a0 b0 c0 d0'],
      [[{ at: 1, before: items[1], after: item('b', 5) }], 'a0 b5 c0'],
      [[{ at: 1, before: items[1] }], 'a0 c0'],
      // Two at once: each place is as the one before it left things.
      [[{ at: 0, before: items[0] }, { at: 1, before: items[2] }], 'b0'],
      // The first one brought to the front.
      [[{ at: 0, before: items[0] }, { at: 2, after: items[0] }], 'b0 c0 a0'],
    ]
    for (const [step, after] of steps) {
      const now = applyStep(items, step)
      expect(now.map(({ id, x }) => id + x).join(' ')).toBe(after)
      expect(applyStep(now, invertStep(step))).toEqual(items)
    }
    expect(items).toHaveLength(3) // the old list is left as it was
  })
})
