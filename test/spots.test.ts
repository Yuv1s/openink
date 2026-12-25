import { readFileSync } from 'node:fs'
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { describe, expect, it } from 'vitest'
import { baselinesOf, type Baseline, type TextRun } from '../src/lib/edit/guides'
import type { Content, Item } from '../src/lib/edit/items'
import { boxesOf } from '../src/lib/edit/rules'
import { askedBy, fitIn, mayAsk, openSpots, spotsOf, type PageSpot, type Spot } from '../src/lib/edit/spots'

const folder = 'test/fixtures/contracts'
type Answer = { page: number; type: Spot['type']; x: number; y: number; w: number; h: number }
const answers: Record<string, Answer[]> = JSON.parse(readFileSync(`${folder}/answers.json`, 'utf8'))

async function read(name: string) {
  const task = getDocument({ data: new Uint8Array(readFileSync(`${folder}/${name}`)), verbosity: 0 })
  const doc = await task.promise
  const spots: (Spot & { page: number })[] = []
  for (let page = 0; page < doc.numPages; page++) {
    const one = await doc.getPage(page + 1)
    const viewport = one.getViewport({ scale: 1 })
    const toShown = (x: number, y: number) => viewport.convertToViewportPoint(x, y)
    const runs = (await one.getTextContent()).items.filter((item): item is typeof item & TextRun => 'str' in item)
    const lines = baselinesOf(runs, toShown, (text) => text.length)
    const found = spotsOf(lines, viewport, boxesOf(await one.getOperatorList(), OPS, toShown))
    if (found.length) expect(mayAsk(lines)).toBe(true) // or the app wouldn't look
    spots.push(...found.map((spot) => ({ ...spot, page })))
  }
  await task.destroy()
  return spots
}

// The same thing is asked for, beside each other, and the line to write on is at the bottom of both.
const meets = ({ page, type, rect }: Spot & { page: number }, answer: Answer) =>
  page === answer.page &&
  type === answer.type &&
  rect.x < answer.x + answer.w &&
  answer.x < rect.x + rect.w &&
  rect.y + rect.h > answer.y - 6 &&
  rect.y + rect.h < answer.y + answer.h + 8

// What it leaves out on purpose (D66), with the page from 0: two start dates, and a blank that starts the next line.
const MISSED: Record<string, string[]> = {
  '13-gym-membership.pdf': ['date 0'],
  '14-consulting-blanks.pdf': ['date 0', 'company 1'],
}

describe('suggested spots', () => {
  // BUILDPLAN §10 asks for 8 of 10 contracts. The places are those marked in each one's source.
  it.each(Object.keys(answers))('finds the signature lines of %s, and nothing that is not asked for', async (name) => {
    const spots = await read(name)
    const missed = answers[name].filter((answer) => !spots.some((spot) => meets(spot, answer)))
    expect(spots.filter((spot) => !answers[name].some((answer) => meets(spot, answer)))).toEqual([])
    expect(missed.map(({ type, page }) => `${type} ${page}`)).toEqual(MISSED[name] ?? [])
  })

  it('knows what a label asks for', () => {
    expect(['Signature:', 'By:', 'Signature date', 'Print name', 'Company Name:', 'E-mail address', 'Job title', 'Initials here'].map((text) => askedBy(text))).toEqual([
      'signature', 'signature', 'date', 'name', 'company', 'email', 'title', 'initials',
    ])
    expect(['Signature of this agreement binds both of the parties', 'Update', 'Titles', 'Project name', 'Start date'].map((text) => askedBy(text, true))).toEqual(
      Array(5).fill(undefined),
    )
  })

  const page = { width: 612, height: 792 }
  const line = (text: string, x: number, y: number, w = text.length * 6, blank?: true): Baseline => ({ x, y, w, text, size: 12, ...(blank && { blank }) })

  it('stand on a blank, a drawn line or in an empty cell, but not where something is written', () => {
    expect(spotsOf([line('Name: ', 72, 300), line('____', 110, 300, 150, true)], page)).toEqual([{ type: 'name', rect: { x: 110, y: 284, w: 150, h: 16 } }])
    const under = [line('Signature', 72, 300)]
    expect(spotsOf(under, page, [{ x: 72, y: 288, w: 200, h: 0.75 }])).toEqual([{ type: 'signature', rect: { x: 72, y: 244, w: 200, h: 44 } }])
    const table = [
      { x: 72, y: 280, w: 100, h: 30 },
      { x: 172, y: 280, w: 200, h: 30 },
    ]
    expect(spotsOf([line('Date', 80, 300)], page, table)).toMatchObject([{ type: 'date', rect: { x: 176, w: 192 } }])
    expect(spotsOf([line('Date', 80, 300), line('5 May 2026', 180, 300)], page, table)).toEqual([])
  })

  it('refuses a page with too much text to weigh, rather than finding nothing on it', () => {
    const lines = Array.from({ length: 5001 }, (_, n) => line('Name:', 72, n))
    expect(() => mayAsk(lines)).toThrow()
    expect(() => spotsOf(lines, page)).toThrow()
    const runs = Array.from({ length: 501 }, (_, n): TextRun => ({ str: 'Name: ____', transform: [12, 0, 0, 12, 72, n], width: 60 }))
    expect(() => mayAsk(baselinesOf(runs, (x, y) => [x, y], (text) => text.length))).toThrow() // the last blank is still in its line
    const path = [OPS.stroke, [new Float32Array([0, 0, 0, 1, 50, 0])], null]
    const drawn = (count: number) => boxesOf({ fnArray: Array(count).fill(OPS.constructPath), argsArray: Array(count).fill(path) }, OPS, (x, y) => [x, y])
    expect(drawn(5000)).toHaveLength(5000)
    expect(() => drawn(5001)).toThrow()
    expect(() => boxesOf({ fnArray: Array(1_000_001).fill(OPS.save), argsArray: [] }, OPS, (x, y) => [x, y])).toThrow()
  })

  it('gives up in a moment on a page made to take forever', () => {
    const began = performance.now()
    expect(askedBy('a' + '*'.repeat(500_000) + 'x')).toBeUndefined()
    const labels = Array.from({ length: 2500 }, (_, n) => line('Date', 72, 300 + n / 1000, 24))
    const blanks = Array.from({ length: 2500 }, (_, n) => line('____', 100 + n / 100, 300, 60, true))
    expect(() => spotsOf([...labels, ...blanks], page)).toThrow()
    const boxes = Array.from({ length: 5000 }, (_, n) => ({ x: n / 100, y: n / 10, w: 200, h: 30 }))
    expect(() => spotsOf(labels, page, boxes)).toThrow()
    expect(performance.now() - began).toBeLessThan(6000)
  })

  it('follow what a page draws through its own turns, forms and clips', () => {
    const path = (...points: number[]) => [OPS.stroke, [new Float32Array(points)], null]
    const list = {
      fnArray: [OPS.save, OPS.transform, OPS.constructPath, OPS.restore, OPS.paintFormXObjectBegin, OPS.constructPath, OPS.paintFormXObjectEnd, OPS.constructPath, OPS.constructPath, OPS.constructPath],
      argsArray: [
        null,
        [2, 0, 0, 2, 10, 20],
        path(0, 0, 0, 1, 50, 0),
        null,
        [[1, 0, 0, 1, 5, 5], null],
        path(0, 0, 0, 1, 10, 0),
        [],
        path(0, 0, 0, 1, 10, 10, 0, 30, 0, 1, 40, 0), // two parts
        [OPS.endPath, [new Float32Array([0, 0, 0, 1, 9, 9])], null], // a clip
        [OPS.stroke, [new Float32Array([0, NaN, 0, 1, 9, 9])], null],
      ],
    }
    expect(boxesOf(list, OPS, (x, y) => [x, 100 - y])).toEqual([
      { x: 10, y: 80, w: 100, h: 0 },
      { x: 5, y: 95, w: 10, h: 0 },
      { x: 0, y: 90, w: 10, h: 10 },
      { x: 30, y: 100, w: 10, h: 0 },
    ])
  })

  it('see a line of any number of points', () => {
    const points = Array.from({ length: 200_000 }, (_, n) => [n ? 1 : 0, n / 1000, 5]).flat()
    const list = { fnArray: [OPS.constructPath], argsArray: [[OPS.stroke, [new Float32Array(points)], null]] }
    expect(boxesOf(list, OPS, (x, y) => [x, y])).toEqual([{ x: 0, y: 5, w: expect.closeTo(200, 1), h: 0 }])
  })

  const spot = (rect: Spot['rect'], rotation: PageSpot['paper']['rotation'] = 0): PageSpot => {
    return { id: 's', type: 'signature', rect, pageId: 'a', page: 1, paper: { width: 600, height: 800, rotation } }
  }
  const item = (x: number, y: number, w: number, h: number, pageId = 'a'): Item => ({ id: 'i', type: 'check', props: { ink: '#000' }, pageId, x, y, w, h, rotation: 0 })

  it('are open until something is in them, also on a turned page', () => {
    const one = spot({ x: 100, y: 300, w: 200, h: 30 })
    const isOpen = (spot: PageSpot, item: Item) => openSpots([spot], [item]).length === 1
    expect(isOpen(one, item(110, 310, 40, 20))).toBe(false)
    expect(isOpen(one, item(110, 310, 40, 20, 'b'))).toBe(true)
    expect(isOpen(one, item(90, 200, 300, 200))).toBe(false) // all over it
    expect(isOpen(one, item(100, 325, 100, 60))).toBe(true) // reaches into it from the line below
    expect(isOpen(one, { ...item(90, 200, 300, 200), type: 'highlight', props: { ink: '#ff0' } })).toBe(true) // to fill in, not filled in
    const turned = spot({ x: 100, y: 300, w: 200, h: 30 }, 90) // which is x 300, y 300 to 500 on the page itself
    expect(isOpen(turned, item(305, 390, 20, 20))).toBe(false)
    expect(isOpen(turned, item(110, 310, 40, 20))).toBe(true)
  })

  it('are filled on their line, with the ID line only where there is room for it', () => {
    const signature: Content = { type: 'signature', props: { pictureId: 'p', ink: '#000', idLine: true } }
    const roomy = fitIn(spot({ x: 100, y: 256, w: 200, h: 44 }), signature, { width: 160, height: 64 })
    expect(roomy.rect).toEqual({ x: 100, y: 256, w: 80, h: 32 }) // and 12 points under it for the ID line
    expect(roomy.content).toBe(signature)
    const cramped = fitIn(spot({ x: 100, y: 276, w: 200, h: 24 }), signature, { width: 160, height: 64 })
    expect(cramped.rect).toEqual({ x: 100, y: 276, w: 60, h: 24 })
    expect(cramped.content.props).toMatchObject({ idLine: false })
    const name: Content = { type: 'name', props: { text: 'Zoe', ink: '#000' } }
    expect(fitIn(spot({ x: 100, y: 284, w: 200, h: 16 }), name, { width: 40, height: 14 }).rect).toEqual({ x: 100, y: 286, w: 40, h: 14 }) // no larger
    expect(fitIn(spot({ x: 100, y: 284, w: 50, h: 16 }), name, { width: 400, height: 14 }).rect).toEqual({ x: 100, y: 293, w: 200, h: 7 }) // still readable
  })
})
