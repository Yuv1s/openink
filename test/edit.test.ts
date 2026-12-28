import { describe, expect, it } from 'vitest'
import { drawOn, MOST_POINTS } from '../src/lib/edit/drawing'
import { around, dropAt, fromShown, keepOn, LEAST, lineUnder, overlap, pageAt, pointOn, resize, scaled, toColumn, toShown, turn, type Corner, type Rotation, type ShownPage } from '../src/lib/edit/geometry'
import { baselinesOf, snap, snapBy } from '../src/lib/edit/guides'
import { applyPatches, emptyPages, fillStep, invertPatches, lineArt, MOST_STEPS, passNext, type Item, type Patch, type Step } from '../src/lib/edit/items'
import { align, copyBeside, dropBy, nudge, onEveryPage, onSheets, type Sheet } from '../src/lib/edit/together'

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
    const small = scaled(page, from, 0.01)
    expect(scaled(page, small, 0.5).h).toBeCloseTo(LEAST) // and no further
    const flat = { x: 100, y: 100, w: 200, h: 2 } // a line drawn across, thin from the start
    expect(scaled(page, flat, 0.5, { thin: true })).toEqual({ x: 150, y: 100.5, w: 100, h: 1 })
    expect(scaled(page, flat, 0.01, { thin: true }).w).toBeCloseTo(24)
    expect(resize(page, flat, [1, 1], { x: -100, y: 0 }, { thin: true }).w).toBeCloseTo(100, 0)
    const text = { x: 100, y: 100, w: 150, h: 7.5 } // 6 points, the smallest there is
    expect(scaled(page, text, 0.5)).toEqual(text)
    expect(resize(page, text, [1, 1], { x: -100, y: 0 })).toEqual(text)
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

describe('drawing on a page', () => {
  const line = [100, 100, 150, 140, 200, 100]

  it('finds the page under a point, and keeps the point on it', () => {
    const page: ShownPage = { index: 0, width: 600, height: 800, rotation: 0, box: { top: 20, left: 10, width: 1200, height: 1600 } }
    expect(pageAt([page], { top: 25, left: 15 })).toBe(page)
    expect(pageAt([page], { top: 15, left: 15 })).toBeUndefined()
    expect(pointOn(page, { top: 220, left: 110 })).toEqual({ x: 50, y: 100 })
    expect(pointOn(page, { top: -50, left: 9000 }, 1)).toEqual({ x: 599, y: 1 })
  })

  it('makes an item round the line, with half the pen beside it', () => {
    for (const rotation of [0, 90, 180, 270] as const) {
      const { place, drawing } = drawOn(shown(rotation), line)!
      expect(toShown(place, shown(rotation))).toEqual({ x: 99, y: 99, w: 102, h: 42 })
      expect(drawing).toEqual({ strokes: [[1, 1, 51, 41, 101, 1]], w: 102, h: 42 })
    }
  })

  it('adds a line to a drawing, also one that was moved and resized', () => {
    const paper = shown(90)
    const { place, drawing } = drawOn(paper, line)!
    // Twice as large, from the same corner.
    const larger = { ...place, ...fromShown({ x: 99, y: 99, w: 204, h: 84 }, paper) }
    const item: Item = { ...larger, id: 'a', pageId: 'p', type: 'drawing', props: { ...drawing, ink: '#000' } }
    const both = drawOn(paper, [50, 60, 60, 60], item)!
    expect(both.drawing.strokes).toEqual([
      [52, 42, 152, 122, 252, 42],
      [1, 1, 11, 1],
    ])
    expect(toShown(both.place, paper)).toEqual({ x: 49, y: 59, w: 253, h: 123 })
  })

  it('starts another where one has all it can hold', () => {
    const { place, drawing } = drawOn(shown(0), Array.from({ length: MOST_POINTS * 2 }, (_, n) => n % 500))!
    const full: Item = { ...place, id: 'a', pageId: 'p', type: 'drawing', props: { ...drawing, ink: '#000' } }
    expect(drawOn(shown(0), line, full)).toBeUndefined()
  })

  it('shows a dot, which has only one point', () => {
    const { drawing } = drawOn(shown(0), [100, 100])!
    expect(lineArt({ type: 'drawing', props: { ...drawing, ink: '#000' } })).toEqual({ path: 'M1 1l.01 0', w: 2, h: 2, width: 2 })
  })
})

describe('steps', () => {
  const item = (id: string, x = 0): Item => {
    return { id, type: 'signature', pageId: 'p', x, y: 0, w: 1, h: 1, rotation: 0, props: { pictureId: 's', ink: '#000' } }
  }
  const items = [item('a'), item('b'), item('c')]

  it('add, change and remove, and are taken back in order', () => {
    const steps: [Patch<Item>[], string][] = [
      [[{ at: 3, after: item('d') }], 'a0 b0 c0 d0'],
      [[{ at: 1, before: items[1], after: item('b', 5) }], 'a0 b5 c0'],
      [[{ at: 1, before: items[1] }], 'a0 c0'],
      // Two at once: each place is as the one before it left things.
      [[{ at: 0, before: items[0] }, { at: 1, before: items[2] }], 'b0'],
      // The first one brought to the front.
      [[{ at: 0, before: items[0] }, { at: 2, after: items[0] }], 'b0 c0 a0'],
    ]
    for (const [step, after] of steps) {
      const now = applyPatches(items, step)
      expect(now.map(({ id, x }) => id + x).join(' ')).toBe(after)
      expect(applyPatches(now, invertPatches(step))).toEqual(items)
    }
    expect(items).toHaveLength(3) // the old list is left as it was
  })

  it('take in what is typed in one field as one, until something else is done', () => {
    const type = (steps: readonly Step[], field: string, values: (string | undefined)[], held = true) =>
      values.slice(1).reduce<readonly Step[]>((now, after, index) => fillStep(now, { field, before: values[index], after }, held && index > 0), steps)
    const placed: Step = [{ at: 0, after: items[0] }]
    const once = type([placed], 'name', [undefined, 'Z', 'Zo', 'Zoe'])
    expect(once).toEqual([placed, { field: 'name', before: undefined, after: 'Zoe' }])
    // Typed again later, in another field, and after something else.
    const more = type(type(once, 'name', ['Zoe', 'Zoé']), 'date', [undefined, '1', '12'])
    expect(more.slice(2)).toEqual([{ field: 'name', before: 'Zoe', after: 'Zoé' }, { field: 'date', before: undefined, after: '12' }])
    expect(fillStep([...more, placed], { field: 'date', before: '12', after: '1' }, true)).toHaveLength(6)
    // Typed and taken out again, nothing was done. Emptied, it was.
    expect(type([placed], 'name', [undefined, 'Z', undefined])).toEqual([placed])
    expect(type([], 'name', [undefined, 'Z', ''])).toEqual([{ field: 'name', before: undefined, after: '' }])
    const full = Array.from({ length: MOST_STEPS }, (): Step => placed)
    expect(type(full, 'name', [undefined, 'Z', 'Zo'])).toEqual([...full.slice(1), { field: 'name', before: undefined, after: 'Zo' }])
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
    const now = applyPatches(items, step)
    expect(applyPatches(now, invertPatches(step))).toEqual(items)
    return now.map(({ id }) => id).join('')
  }

  it('changes past the next one it overlaps, and not where there is none', () => {
    expect(order('a', 1)).toBe('bcade')
    expect(order('e', -1)).toBe('abecd')
    expect(order('c', 1)).toBe('abdec')
    expect(order('c', -1)).toBe('cabde')
    for (const [id, by] of [['a', -1], ['e', 1], ['b', 1], ['b', -1], ['d', -1], ['gone', 1]] as const) expect(order(id, by)).toBeUndefined()
  })

  it('never puts anything over a field for someone else, or that under it', () => {
    const ask: Item = { ...item('f', 0), type: 'ask', props: { personId: 'p1', field: 'text', required: true, ink: '#000000' } }
    expect(passNext([item('a', 0), ask], 'a', 1)).toBeUndefined()
    expect(passNext([item('a', 0), ask], 'f', -1)).toBeUndefined()
    expect(passNext([ask, item('a', 0), { ...ask, id: 'g' }], 'f', 1)).toEqual([{ at: 0, before: ask }, { at: 2, after: ask }])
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

describe('smart guides', () => {
  const page = { width: 600, height: 800 }
  const at = (x: number, y: number) => ({ x, y, w: 100, h: 40 })

  it('snap to the page, its margins and other items, each axis on its own, and only within reach', () => {
    expect(snap(page, at(3, 330), [], [], 5)).toEqual({ x: -3, y: 0, guides: [{ axis: 'x', at: 0 }] })
    expect(snap(page, at(252, 77), [], [], 5)).toMatchObject({ x: -2, y: -5 }) // its middle, and the margin
    expect(snap(page, at(137, 303), [at(140, 200)], [], 5)).toMatchObject({ x: 3, y: 0 })
    expect(snap(page, at(130, 330), [], [], 5)).toEqual({ x: 0, y: 0, guides: [] })
  })

  it('show every line it is then on', () => {
    expect(snap(page, at(73, 330), [at(72, 100)], [], 5).guides).toEqual([
      { axis: 'x', at: 72 },
      { axis: 'x', at: 122 },
      { axis: 'x', at: 172 },
    ])
  })

  it('never push it off the page, or into the room under it', () => {
    expect(snap(page, at(-2, 757), [], [], 5, 12)).toMatchObject({ x: 2, y: 0 })
    expect(snap(page, at(-20, 330), [], [], 5)).toMatchObject({ x: 0 })
  })

  it('put its bottom on a line of text it lies over, and its left on a blank beside it', () => {
    const line = { x: 150, y: 342, w: 200 }
    expect(snap(page, at(200, 300), [], [line], 5)).toMatchObject({ y: 2 })
    expect(snap(page, at(200, 344), [], [line], 5)).toMatchObject({ y: 0 }) // not its top
    expect(snap(page, at(400, 300), [], [line], 5)).toMatchObject({ y: 0 }) // not beside it
    expect(snap(page, at(153, 300), [], [{ ...line, blank: true }], 5)).toMatchObject({ x: -3, y: 2 })
    expect(snap(page, at(153, 500), [], [{ ...line, blank: true }], 5)).toMatchObject({ x: 0 })
  })

  it('read where level text and its underscores stand', () => {
    const flip = (x: number, y: number) => [x, 800 - y]
    const measure = (text: string) => text.length * 5
    const run = (str: string, transform = [12, 0, 0, 12, 100, 500]) => ({ str, transform, width: str.length * 6 })
    expect(baselinesOf([run('Sign: ____ __')], flip, measure)).toEqual([
      { x: 100, y: 300, w: 36, text: 'Sign: ', size: 12 },
      { x: 136, y: 300, w: 24, text: '____', size: 12, blank: true },
      { x: 160, y: 300, w: 18, text: ' __', size: 12 },
    ])
    expect(baselinesOf([run('____')], flip, measure)).toEqual([
      { x: 100, y: 300, w: 24, text: '____', size: 12, blank: true },
    ])
    expect(baselinesOf([run('By ........ and ……… etc...')], flip, measure).map(({ text, blank }) => [text, !!blank])).toEqual([
      ['By ', false],
      ['........', true],
      [' and ', false],
      ['………', true],
      [' etc...', false],
    ])
    // Sideways, upside down, or nothing to see.
    expect(baselinesOf([run('up', [0, 12, -12, 0, 9, 9]), run('over', [-12, 0, 0, -12, 9, 9]), run('  ')], flip, measure)).toEqual([])
  })

  it('stop measuring blanks on a page with no end of them', () => {
    const run = { str: '___ '.repeat(250), transform: [12, 0, 0, 12, 100, 500], width: 400 }
    const lines = baselinesOf(Array(10).fill(run), (x, y) => [x, 800 - y], (text) => text.length)
    expect(lines.filter((line) => line.blank)).toHaveLength(500)
  })

  it('move a drag by CSS pixels, by the group on the page under it', () => {
    const sheet: Sheet = { index: 0, pageId: 'p0', ...shown(0), box: { top: 8, left: 50, width: 300, height: 400 } } // at half size
    const item = (id: string, x: number): Item => {
      return { id, type: 'initials', pageId: 'p0', x, y: 300, w: 100, h: 40, rotation: 0, props: { pictureId: 's', ink: '#000' } }
    }
    const items = [item('a', 100), item('b', 300)]
    const moving = onSheets([items[0]], [sheet])
    const to = snapBy('a', moving, { left: 98, top: 0 }, [sheet], [items[1]], () => [])
    expect(to.by).toEqual({ left: 100, top: 0 }) // onto the other's left
    expect(to.lines.map(({ left, width }) => [left, width])).toContainEqual([200, 1])
    expect(snapBy('gone', moving, { left: 98, top: 0 }, [sheet], [], () => [])).toEqual({ by: { left: 98, top: 0 }, lines: [] })
  })
})

describe('initials on every page', () => {
  const paper = (pageId: string, rotation: Rotation = 0, width = shown(rotation).width, height = shown(rotation).height) => ({ pageId, width, height, rotation })
  const pages = [paper('a'), paper('b'), paper('c', 90), paper('d', 0, 400, 300), paper('e', 0, 60, 30), paper('f', 0, 5, 5)] // f is too small for them
  // Near the bottom right of the first page.
  const one: Item = { id: '1', type: 'initials', pageId: 'a', x: 500, y: 740, w: 60, h: 30, rotation: 0, props: { pictureId: 's', ink: '#000' } }
  const where = (items: Item[]) =>
    onEveryPage(one, pages, items).map((place) => {
      const page = pages.find(({ pageId }) => pageId === place.pageId)!
      const { x, y, w, h } = toShown(place, page)
      return [place.pageId, x, y, w, h, place.rotation]
    })

  it('are as far from the same corner of each as it is shown, and kept on a small one', () => {
    expect(where([one])).toEqual([
      ['b', 500, 740, 60, 30, 0],
      ['c', 700, 540, 60, 30, 270],
      ['d', 300, 240, 60, 30, 0],
      ['e', 0, 0, 60, 30, 0],
    ])
  })

  it('are not put where the page already has them', () => {
    const copies = onEveryPage(one, pages, [one]).map((place, n): Item => ({ ...one, ...place, id: `c${n}` }))
    expect(onEveryPage(one, pages, [one, ...copies])).toEqual([])
    // Another's ink, or a signature of the same picture, doesn't count.
    const other = [{ ...copies[0], props: { pictureId: 't', ink: '#000' } }, { ...copies[1], type: 'signature' }] as Item[]
    expect(where([one, ...other]).map(([id]) => id)).toEqual(['b', 'c', 'd', 'e'])
  })
})

it('lists the pages with nothing on them, with runs of them as one', () => {
  const pages = Array.from({ length: 8 }, (_, index) => ({ pageId: `p${index + 1}` }))
  const on = (...ids: string[]) => emptyPages(ids.map((pageId) => ({ pageId })), pages)
  expect(on('p1', 'p3', 'p4', 'p8')).toBe('pages 2, 5–7')
  expect(on('p2')).toBe('pages 1, 3–8')
  expect(on('p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7')).toBe('page 8')
  expect(on(...pages.map(({ pageId }) => pageId))).toBe('')
})
