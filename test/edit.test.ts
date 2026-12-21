import { describe, expect, it } from 'vitest'
import { around, dropAt, fromShown, keepOn, LEAST, lineUnder, overlap, resize, scaled, toColumn, toShown, turn, type Corner, type Rotation, type ShownPage } from '../src/lib/edit/geometry'
import { applyStep, invertStep, passNext, type Item, type Step } from '../src/lib/edit/items'
import { align, copyBeside, dropBy, nudge, onSheets, type Sheet } from '../src/lib/edit/together'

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

describe('the order on a page', () => {
  const item = (id: string, x: number, pageId = 'p'): Item => {
    return { id, type: 'initials', pageId, x, y: 0, w: 10, h: 10, rotation: 0, props: { pictureId: 's', ink: '#000' } }
  }
  // a, c and e overlap each other. b is beside them, and d is on another page.
  const items = [item('a', 0), item('b', 50), item('c', 5), item('d', 0, 'q'), item('e', 8)]
  const order = (id: string, by: 1 | -1) => {
    const step = passNext(items, id, by)
    if (!step) return undefined
    const now = applyStep(items, step)
    expect(applyStep(now, invertStep(step))).toEqual(items)
    return now.map(({ id }) => id).join('')
  }

  it('changes past the next one it overlaps, and not where there is none', () => {
    expect(order('a', 1)).toBe('bcade')
    expect(order('e', -1)).toBe('abecd')
    expect(order('c', 1)).toBe('abdec')
    expect(order('c', -1)).toBe('cabde')
    for (const [id, by] of [['a', -1], ['e', 1], ['b', 1], ['b', -1], ['d', -1], ['gone', 1]] as const) expect(order(id, by)).toBeUndefined()
  })

  it('counts more than an edge as an overlap', () => {
    expect(overlap(rect, { ...rect, x: 110 })).toBe(false)
    expect(overlap(rect, { ...rect, x: 109, y: 59 })).toBe(true)
  })
})

describe('several at once', () => {
  const sheet = (index: number, top: number, rotation: Rotation = 0): Sheet => {
    const { width, height } = shown(rotation)
    return { index, pageId: `p${index}`, width, height, rotation, box: { top, left: 50, width: width / 2, height: height / 2 } }
  }
  const sheets = [sheet(0, 8), sheet(1, 416), sheet(2, 824, 90)]
  // Placed where it is shown, as a person does, whichever way its page is turned.
  const item = (id: string, x: number, y: number, { on = 0, w = 100, idLine = false } = {}): Item => ({
    ...fromShown({ x, y, w, h: 40 }, sheets[on]),
    ...{ id, type: 'signature', pageId: `p${on}`, rotation: turn(-sheets[on].rotation), props: { pictureId: 's', ink: '#000', idLine } },
  })
  const where = (items: Item[], places: ReturnType<typeof copyBeside> | undefined) =>
    places && Object.fromEntries(onSheets(items.map((item) => ({ ...item, ...places[item.id] }) as Item), sheets).map(({ item, page, rect }) => [item.id, [page.index, rect.x, rect.y]]))

  it('are let go as one, on the page under their middle, and stop at its edge together', () => {
    const items = [item('a', 100, 100), item('b', 300, 200)]
    const drop = (left: number, top: number) => where(items, dropBy(onSheets(items, sheets), { left, top }, sheets))
    expect(drop(10, 5)).toEqual({ a: [0, 120, 110], b: [0, 320, 210] })
    expect(drop(0, 408)).toEqual({ a: [1, 100, 100], b: [1, 300, 200] })
    expect(drop(-500, 0)).toEqual({ a: [0, 0, 100], b: [0, 200, 200] })
    expect(drop(0, 5000)).toEqual({ a: [2, 100, 460], b: [2, 300, 560] }) // which is turned
  })

  it('each go with what is on their own page', () => {
    const items = [item('a', 100, 100), item('b', 300, 200, { on: 1 })]
    expect(where(items, dropBy(onSheets(items, sheets), { left: 0, top: 408 }, sheets))).toEqual({ a: [1, 100, 100], b: [2, 300, 200] })
  })

  it('are for one item what they were before there could be more', () => {
    const one = item('a', 100, 700, { idLine: true })
    const middle = { left: 50 + 75 + 13, top: 8 + 360 + 29 }
    const { page, rect } = dropAt(sheets, middle, { width: 100, height: 40 }, 12)
    expect(where([one], dropBy(onSheets([one], sheets), { left: 13, top: 29 }, sheets))).toEqual({ a: [page.index, rect.x, rect.y] })
    expect(rect.y).toBe(748)
  })

  it('are nudged until none of them can move, with the room under the lowest', () => {
    const items = [item('a', 0, 700, { idLine: true }), item('b', 300, 690)]
    const by = (x: number, y: number) => where(items, nudge(onSheets(items, sheets), x, y))
    expect(by(1, 0)).toEqual({ a: [0, 1, 700], b: [0, 301, 690] })
    expect(by(-1, 0)).toBeUndefined()
    expect(by(0, 100)).toEqual({ a: [0, 0, 748], b: [0, 300, 738] })
  })

  it('are copied beside themselves, the other way where the page ends', () => {
    const copy = (one: Item) => where([one], copyBeside(onSheets([one], sheets)))
    expect(copy(item('a', 100, 100))).toEqual({ a: [0, 110, 110] })
    expect(copy(item('a', 495, 745))).toEqual({ a: [0, 485, 755] })
    expect(copy(item('a', 100, 745, { idLine: true }))).toEqual({ a: [0, 110, 735] })
  })

  it('line up with each other, also across pages', () => {
    const items = [item('a', 100, 100), item('b', 300, 200, { w: 50 }), item('c', 40, 300, { on: 2 })]
    const to = (side: Parameters<typeof align>[1]) => where(items, align(onSheets(items, sheets), side))
    expect(to('left')).toEqual({ a: [0, 40, 100], b: [0, 40, 200], c: [2, 40, 300] })
    expect(to('right')).toEqual({ a: [0, 250, 100], b: [0, 300, 200], c: [2, 250, 300] })
    expect(to('centre')).toEqual({ a: [0, 145, 100], b: [0, 170, 200], c: [2, 145, 300] })
    expect(to('top')).toEqual({ a: [0, 100, 100], b: [0, 300, 100], c: [2, 40, 100] })
  })
})
