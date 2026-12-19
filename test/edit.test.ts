import { describe, expect, it } from 'vitest'
import { dropAt, fromShown, keepOn, toColumn, toShown, turn, type Rotation, type ShownPage } from '../src/lib/edit/geometry'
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
  })
})

describe('steps', () => {
  const item = (id: string, x = 0): Item => {
    return { id, type: 'signature', pageId: 'p', x, y: 0, w: 1, h: 1, rotation: 0, props: { pictureId: 's' } }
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
