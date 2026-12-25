import type { Rect } from './geometry'

// Lines and boxes that a page draws, for the suggested spots (D66).

/** pdf.js's codes for what a page draws. */
export interface Codes {
  save: number
  restore: number
  transform: number
  constructPath: number
  endPath: number
  paintFormXObjectBegin: number
  paintFormXObjectEnd: number
}

type Matrix = readonly number[]
const times = ([a, b, c, d, e, f]: Matrix, [g, h, i, j, k, l]: Matrix): Matrix => {
  return [a * g + c * h, b * g + d * h, a * i + c * j, b * i + d * j, a * k + c * l + e, b * k + d * l + f]
}
const isMatrix = (value: unknown): value is Matrix => Array.isArray(value) && value.length === 6 && value.every(Number.isFinite)

const MOST_BOXES = 5000 // of a page, as each is weighed against its labels
const MOST_STEPS = 1_000_000 // of a page's drawing: a detailed map has some hundred thousand
const POINTS = [2, 2, 6, 4, 0] // how many numbers follow each of pdf.js's path codes: move, line, curve, curve, close

/** The box around each part of what a page draws with lines, on the page as shown. `toShown` takes a point of the PDF there. Throws when there are too many. */
export function boxesOf({ fnArray, argsArray }: { fnArray: readonly number[]; argsArray: readonly unknown[] }, codes: Codes, toShown: (x: number, y: number) => number[]) {
  const boxes: Rect[] = []
  let now: Matrix = [1, 0, 0, 1, 0, 0]
  const before: Matrix[] = []
  let steps = 0
  const step = () => {
    if (++steps > MOST_STEPS) throw new RangeError('too much is drawn')
  }
  const add = (points: number[][]) => {
    const at = points.map(([x, y]) => toShown(now[0] * x + now[2] * y + now[4], now[1] * x + now[3] * y + now[5]))
    const [xs, ys] = [at.map(([x]) => x), at.map(([, y]) => y)]
    const [least, most] = [Math.min, Math.max].map((of) => (all: number[]) => all.reduce((a, b) => of(a, b))) // a part may have more points than a call takes
    const [x, y] = [least(xs), least(ys)]
    const box = { x, y, w: most(xs) - x, h: most(ys) - y }
    if (!Object.values(box).every(Number.isFinite)) return
    if (boxes.length === MOST_BOXES) throw new RangeError('too many lines')
    boxes.push(box)
  }
  for (let n = 0; n < fnArray.length; n++) {
    step()
    const args = argsArray[n] as unknown[] | null
    switch (fnArray[n]) {
      case codes.save:
        before.push(now)
        break
      case codes.restore:
      case codes.paintFormXObjectEnd:
        now = before.pop() ?? now
        break
      case codes.paintFormXObjectBegin:
        before.push(now)
        if (isMatrix(args?.[0])) now = times(now, args[0])
        break
      case codes.transform:
        if (isMatrix(args)) now = times(now, args)
        break
      case codes.constructPath: {
        if (args?.[0] === codes.endPath) break // only clips
        const path = (args?.[1] as unknown[] | undefined)?.[0]
        if (!(path instanceof Float32Array) && !Array.isArray(path)) break
        let part: number[][] = []
        for (let at = 0; at < path.length; ) {
          step()
          const code: number = path[at++]
          const count = POINTS[code]
          if (count === undefined) break
          if (code === 0) {
            if (part.length > 1) add(part)
            part = []
          }
          for (const end = at + count; at < end; at += 2) part.push([path[at], path[at + 1]])
        }
        if (part.length > 1) add(part)
      }
    }
  }
  return boxes
}
