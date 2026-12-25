import type { Box, Point, Size } from '../render/layout'
import { around, dropAt, toColumn, type Rect } from './geometry'
import type { Item } from './items'
import { roomBelow } from './text'
import { onSheets, type OnSheet, type Sheet } from './together'

// Smart guides (D55): what is dragged snaps to the page, its margins, the other items on it and the text's lines.

/** A piece of a line of a page's text: where it stands on the page as shown, in points. A `blank` is a row of underscores or dots. */
export interface Baseline {
  x: number
  y: number
  w: number
  text: string
  /** Of its letters, in points. */
  size: number
  blank?: boolean
}

/** A line snapped to, across the whole page: at an `x` or a `y` in points. */
export interface Guide {
  axis: 'x' | 'y'
  at: number
}

/** Of a run of pdf.js's text, what tells where it stands. */
export interface TextRun {
  str: string
  /** Its matrix on the unrotated page: the first two point along the line, the last two are where it starts. */
  transform: number[]
  width: number
}

/** A row of underscores or dots, to write on. */
export const BLANK = /_{3,}|\.{6,}|…{3,}/g
const MOST_BLANKS = 500 // of a page; each is measured, then weighed at every move of a drag

/**
 * The lines of a page's text that read level on the page as shown, in pieces: a run is split at its blanks. `toShown` takes a point of the PDF there, and
 * `measure` says how wide some of a run's text is beside the rest of it, as pdf.js doesn't say where each letter is.
 */
export function baselinesOf(runs: readonly TextRun[], toShown: (x: number, y: number) => number[], measure: (text: string) => number) {
  let room = MOST_BLANKS
  return runs.flatMap(({ str, transform: [a, b, , , e, f], width }): Baseline[] => {
    const length = Math.hypot(a, b)
    if (!str.trim() || !length || !(width > 0)) return []
    const [x, y] = toShown(e, f)
    const [toX, toY] = toShown(e + (a / length) * width, f + (b / length) * width)
    const w = toX - x
    if (!(w > 0) || !(Math.abs(toY - y) < 0.5) || !Number.isFinite(x + y + w)) return []
    const text = str.slice(0, 1000) // a hostile one may be long, and each blank measures what is before it
    const found = [...text.matchAll(BLANK)].slice(0, room)
    room -= found.length
    const whole = found.length ? measure(text) : 0
    if (!whole) return [{ x, y, w, text, size: length }]
    const at = (index: number) => x + (w * measure(text.slice(0, index))) / whole
    const cuts = [0, ...found.flatMap((run) => [run.index, run.index + run[0].length]), text.length]
    return cuts.slice(1).flatMap((to, n) => {
      const [from, piece] = [cuts[n], text.slice(cuts[n], to)]
      if (!piece.trim()) return []
      return [{ x: at(from), y, w: at(to) - at(from), text: piece, size: length, ...(n % 2 === 1 && { blank: true }) }]
    })
  })
}

export const MARGIN = 72 // points: one inch

interface Candidate {
  /** How far to move to be on the line. */
  by: number
  at: number
}

const onto = (edges: number[], lines: number[]): Candidate[] => edges.flatMap((edge) => lines.map((at) => ({ by: at - edge, at })))

// The nearest within reach that keeps it on the page, and every line it is then on.
function nearest(candidates: Candidate[], near: number, fits: (by: number) => boolean) {
  let by: number | undefined
  for (const one of candidates) {
    if (Math.abs(one.by) <= near && (by === undefined || Math.abs(one.by) < Math.abs(by)) && fits(one.by)) by = one.by
  }
  const at = by === undefined ? [] : candidates.filter((one) => Math.abs(one.by - by) < 0.01).map((one) => one.at)
  return { by: by ?? 0, at: [...new Set(at)] }
}

/** How far to move `rect` of the page so it snaps, within `near` points on each axis, and the lines it snaps to. */
export function snap(page: Size, rect: Rect, others: readonly Rect[], text: readonly Pick<Baseline, 'x' | 'y' | 'w' | 'blank'>[], near: number, below = 0) {
  const { x, y, w, h } = rect
  const xs = [x, x + w / 2, x + w]
  const ys = [y, y + h / 2, y + h]
  const xLines = [0, MARGIN, page.width / 2, page.width - MARGIN, page.width, ...others.flatMap((o) => [o.x, o.x + o.w / 2, o.x + o.w])]
  const yLines = [0, MARGIN, page.height / 2, page.height - MARGIN, page.height, ...others.flatMap((o) => [o.y, o.y + o.h / 2, o.y + o.h])]
  const under = text.filter((line) => line.x < x + w + near && x < line.x + line.w + near)
  // A blank's start only counts beside it, or everything on the page would catch on it.
  const starts = text.filter((line) => line.blank && line.y > y - near && line.y < y + h + near).map((line) => line.x)
  const across = nearest([...onto(xs, xLines), ...onto([x], starts)], near, (by) => x + by > -0.01 && x + w + by < page.width + 0.01)
  // Only the bottom sits on text: with the top and the middle too, nearly every height on a full page would catch.
  const down = nearest(
    [...onto(ys, yLines), ...onto([y + h], under.map((line) => line.y))],
    near,
    (by) => y + by > -0.01 && y + h + by < page.height - below + 0.01,
  )
  const guides: Guide[] = [...across.at.map((at) => ({ axis: 'x' as const, at })), ...down.at.map((at) => ({ axis: 'y' as const, at }))]
  return { x: across.by, y: down.by, guides }
}

const NEAR = 6 // CSS pixels, so it feels the same at any zoom

/**
 * A drag of `moving` by `by` CSS pixels, snapped by the group that item `grabbed` is in, on the page under it: how far
 * to move instead, and the lines to show, in the column. `others` are the items it can line up with.
 */
export function snapBy(
  grabbed: string,
  moving: readonly OnSheet[],
  by: Point,
  sheets: readonly Sheet[],
  others: readonly Item[],
  textOn: (page: Sheet) => readonly Baseline[],
): { by: Point; lines: Box[] } {
  const from = moving.find(({ item }) => item.id === grabbed)?.page
  if (!from) return { by, lines: [] }
  const group = moving.filter(({ page }) => page === from)
  const round = group.map(({ rect }) => rect).reduce((all, rect) => around(all, rect))
  const below = Math.max(...group.map(({ item, rect }) => roomBelow(item) - (round.y + round.h - rect.y - rect.h)))
  const at = toColumn(round, from)
  const middle = { top: at.top + at.height / 2 + by.top, left: at.left + at.width / 2 + by.left }
  const { page } = dropAt(sheets, middle, { width: round.w, height: round.h }, below) // only for which page
  const scale = page.box.width / page.width
  // Where the pointer has it, not yet kept on the page: kept there, it would stick to the edge it was pushed past.
  const rect = { x: (middle.left - page.box.left) / scale - round.w / 2, y: (middle.top - page.box.top) / scale - round.h / 2, w: round.w, h: round.h }
  const there = onSheets(others.filter(({ pageId }) => pageId === page.pageId), sheets).map((one) => one.rect)
  const snapped = snap(page, rect, there, textOn(page), NEAR / scale, below)
  return {
    by: { top: by.top + snapped.y * scale, left: by.left + snapped.x * scale },
    lines: snapped.guides.map(({ axis, at }) =>
      axis === 'x' ? toColumn({ x: at, y: 0, w: 1 / scale, h: page.height }, page) : toColumn({ x: 0, y: at, w: page.width, h: 1 / scale }, page),
    ),
  }
}
