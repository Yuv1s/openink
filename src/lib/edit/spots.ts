import type { Size } from '../render/layout'
import { fromShown, keepOn, type Paper, type Rect } from './geometry'
import { BLANK, type Baseline } from './guides'
import { isCover, type Content, type Item, type ItemType } from './items'
import { roomBelow } from './text'

// Suggested spots (D66): where a page asks for something to be filled in, by its labels, and the underscores, drawn
// lines and empty cells beside them.

/** In the order they are asked for: the signature first, as making one may tell the name. */
export const SPOT_TYPES = ['signature', 'initials', 'date', 'name', 'email', 'company', 'title'] as const satisfies ItemType[]
export type SpotType = (typeof SPOT_TYPES)[number]

/** Where something is asked for: `rect` is the room for it on the page as shown, standing on the line. */
export interface Spot {
  type: SpotType
  rect: Rect
}

// The first that fits: "Signature date" is a date, and "Company name" a company. What a label may say more loosely where
// there is a place for it beside it is after each.
const LABELS: [type: SpotType, alone: RegExp, beside?: RegExp][] = [
  ['date', /^(date( signed| of signature| of signing)?|signature date|signed on|dated)$/, /^date and time$/],
  ['initials', /^(initials?( here)?)$/, /\binitials?( here)?$/],
  ['email', /^(e-?mail( address)?)$/, /\be-?mail( address)?$/],
  ['company', /^(company|organi[sz]ation|business|employer)( name)?$/, /^(company|organi[sz]ation|business|firm|employer)\b|\b(company|business|organi[sz]ation|firm)( name)?$/],
  ['title', /^((job )?title|position|capacity|its)$/, /\b(job title|role|position|capacity)$|^role\b/],
  ['name', /^(((full|print|printed|typed|legal|signer's|your) )*name|print)$/, /^(?!.*\b(project|event|product|property|file|account|bank|street|trade|user|domain|brand)\b)(.*\bname|(printed |full )?name of .*)$/],
  ['signature', /^(([\w']+ ){0,3}signature|signature of [\w ]{1,40}|signed( by)?|sign( here)?|by|x)$/, /\b(signature|signed|signed by)$|^signature\b|^(accepted|agreed)( and (accepted|agreed))?( by)?$|^(authori[sz]ed (agent|signatory|signer|representative)|witness(ed by)?)\b/],
]

/** What a label asks for, whatever its case, and without its colon, its brackets or what follows a dash. */
export function askedBy(text: string, beside = false): SpotType | undefined {
  const plain = text
    .toLowerCase()
    .replaceAll('’', "'")
    .replace(/\s+/g, ' ')
    .replace(/^[ (*•]+/, '')
    .replace(/ ?\(.*$| [—–-] .*$/, '')
  if (plain.length > 100) return undefined // before what comes next, which takes the square of its length
  const label = plain.replace(/[ :)*.]+$/, '')
  if (label.length > 50 || label.split(' ').length > 7) return undefined
  return LABELS.find(([, alone, loose]) => alone.test(label) || (beside && loose?.test(label)))?.[0]
}

// "whose email address is ____"
const inSentence = (text: string) => {
  const type = askedBy(text.trim().split(/\s+/).slice(-4).join(' ').replace(/ (is|as|of)$/, ''), true)
  return type === 'signature' || type === 'initials' ? undefined : type
}

const HEIGHTS: Partial<Record<SpotType, number>> = { signature: 44, initials: 24 } // points, where there is room
const HEIGHT = 16
const LEAST = 48 // points: a shorter place isn't one to write in, but for initials
const LEAST_INITIALS = 18 // three underscores of small print
const MOST = 220
const GAP = 4
const BESIDE = 144 // points: other text this near after a label is its answer
const MOST_PIECES = 5000 // of a page
const MOST_TIME = 1000 // ms for a page, as everything on it is weighed against the rest; a real one takes a few

const right = ({ x, w }: { x: number; w: number }) => x + w
const sameLine = (a: Baseline, b: Baseline) => Math.abs(a.y - b.y) < 3
const over = (a: { x: number; w: number }, b: { x: number; w: number }) => a.x < right(b) && b.x < right(a)

// A file may have a label in several runs, or a row of underscores. A page with too many to weigh isn't one without spots.
function joined(lines: readonly Baseline[]) {
  if (lines.length > MOST_PIECES) throw new RangeError('too much text')
  if (lines.some(({ text, blank }) => !blank && text.search(BLANK) >= 0)) throw new RangeError('too many blanks') // some were left in
  const pieces: Baseline[] = []
  for (const line of lines.toSorted((a, b) => (sameLine(a, b) ? a.x - b.x : a.y - b.y))) {
    const last = pieces.at(-1)
    const gap = last ? line.x - right(last) : 0
    if (last && sameLine(last, line) && !last.blank === !line.blank && gap < (line.blank ? 2 : last.size) && gap > -last.size) {
      last.text += (gap > last.size * 0.15 ? ' ' : '') + line.text
      last.w = Math.max(right(line), right(last)) - last.x
    } else pieces.push({ ...line })
  }
  return pieces
}

// The lines that boxes are drawn with. A table's may be boxes of no width, or each cell's own.
const THIN = 2.5
function linesOf(boxes: readonly Rect[]) {
  const [level, upright]: [Rect[], Rect[]] = [[], []]
  for (const box of boxes) {
    const { x, y, w, h } = box
    if (h <= THIN && w > THIN) level.push(box)
    else if (w <= THIN && h > THIN) upright.push(box)
    else if (w > THIN) {
      level.push({ x, y, w, h: 0 }, { x, y: y + h, w, h: 0 })
      upright.push({ x, y, w: 0, h }, { x: x + w, y, w: 0, h })
    }
  }
  return { level, upright }
}

function labelled(pieces: readonly Baseline[]) {
  return pieces.flatMap((piece, n) => {
    if (piece.blank) return []
    const next = pieces[n + 1]
    const inside = next?.blank && sameLine(next, piece) && next.x - right(piece) < piece.size
    const type = askedBy(piece.text, true) ?? (inside ? inSentence(piece.text) : undefined)
    return type ? [{ piece, type }] : []
  })
}

/** Whether a page's text may ask for something. One that doesn't has no spots, whatever it draws. */
export const mayAsk = (lines: readonly Baseline[]) => labelled(joined(lines)).length > 0

/**
 * The spots of a page, from the top. A label counts for the place after it: a blank, a drawn line, a box, or the empty
 * cells of its row, or else of its column. Then for a line under or over it, whichever more of the page's labels are.
 * Without a place it counts for the room after its colon or, without a colon, above it. Those not on a line count only
 * on a page that asks for a signature, as "Title:" is found in many a heading. Throws when there is too much to weigh.
 */
export function spotsOf(lines: readonly Baseline[], page: Size, boxes: readonly Rect[] = []): Spot[] {
  const pieces = joined(lines)
  const words = pieces.filter((piece) => !piece.blank)
  const labels = labelled(pieces)
  const { level, upright } = linesOf(labels.length ? boxes : [])
  const isLabel = new Set(labels.map(({ piece }) => piece))
  const used = new Set<Baseline>()
  const spots: (Spot & { sure: boolean })[] = []
  const end = performance.now() + MOST_TIME
  /** Called for each look through all there is on the page. */
  const inTime = () => {
    if (performance.now() > end) throw new RangeError('too much to weigh')
  }

  const within = (rect: Rect, but?: Baseline) => {
    inTime()
    return words.some((piece) => piece !== but && over(piece, { x: rect.x + 1, w: rect.w - 2 }) && piece.y > rect.y + 2 && piece.y - piece.size / 2 < rect.y + rect.h)
  }
  // Standing on the line, as tall as fits under what is above it.
  const add = (type: SpotType, x: number, y: number, w: number, sure: boolean, top = 0) => {
    const width = Math.min(w, MOST)
    if (width < (type === 'initials' ? LEAST_INITIALS : LEAST)) return false
    inTime()
    const above = words.filter((piece) => piece.y < y - 3 && over(piece, { x, w: width })).map((piece) => piece.y)
    const h = Math.min(HEIGHTS[type] ?? HEIGHT, Math.max(y - Math.max(top, ...above) - 2, HEIGHT))
    if (y - h < 0) return false
    spots.push({ type, rect: { x, y: y - h, w: width, h }, sure })
    return true
  }

  // The cell of a table, or the box, around a point.
  const cellAt = (x: number, y: number): Rect | undefined => {
    inTime()
    const across = level.filter((line) => line.x < x + 1 && x - 1 < right(line)).map((line) => line.y)
    const down = upright.filter((line) => line.y < y + 1 && y - 1 < line.y + line.h).map((line) => line.x)
    const [left, top] = [Math.max(...down.filter((at) => at <= x)), Math.max(...across.filter((at) => at <= y))]
    const [w, h] = [Math.min(...down.filter((at) => at > x)) - left, Math.min(...across.filter((at) => at > y)) - top]
    return w >= LEAST_INITIALS && h >= 10 && w < page.width * 0.9 && h < 150 ? { x: left, y: top, w, h } : undefined
  }
  const addIn = (type: SpotType, cell: Rect) => add(type, cell.x + GAP, cell.y + cell.h - GAP / 2, cell.w - 2 * GAP, true, cell.y)

  for (const { piece, type } of labels) {
    const middle = piece.y - piece.size / 3
    const own = cellAt(piece.x + 1, middle)
    let found = false
    let from = own ? own.x + own.w : Math.min(...upright.filter((line) => line.x > right(piece) - 2 && line.x < right(piece) + BESIDE && line.y < middle && middle < line.y + line.h).map((line) => line.x))
    // A long row or column of them is a table to read, not to fill in.
    for (let n = 0; n < 12 && Number.isFinite(from); n++) {
      const cell = cellAt(from + 3, middle)
      const label = cell && labels.some((one) => one.piece !== piece && one.piece.x >= cell.x && one.piece.x < right(cell) && Math.abs(one.piece.y - piece.y) < cell.h)
      if (!cell || label) break
      if (!within(cell)) found = addIn(type, cell) || found
      from = right(cell)
      if (!own) break
    }
    for (let n = 0, below = own; n < 12 && !found && below; n++) {
      const cell = cellAt(piece.x + 1, below.y + below.h + 3)
      if (!cell || Math.abs(cell.x - below.x) > 3 || within(cell)) break
      if (!addIn(type, cell)) break
      used.add(piece)
      below = cell
    }
    // Or the label is at the top of the box to write in.
    const room = own ? own.y + own.h - piece.y : 0
    if (!found && own && room >= 14 && room > piece.y - own.y && !within(own, piece)) found = addIn(type, own)
    if (found) used.add(piece)
  }

  // Lines to write on: not a table's, and with nothing on them yet.
  const drawn = level
    .filter((line) => line.w >= LEAST_INITIALS && line.w < page.width * 0.85)
    .filter((line) => {
      inTime()
      return !upright.some((one) => one.x > line.x - 2 && one.x < right(line) + 2 && one.y < line.y + 2 && line.y - 2 < one.y + one.h)
    })
    .filter((line) => !words.some((piece) => over(piece, line) && piece.y > line.y - 10 && piece.y < line.y + 2))
    .map(({ x, y, w }): Baseline => ({ x, y, w, text: '', size: 0, blank: true }))
  const places = [...pieces.filter((piece) => piece.blank), ...drawn].sort((a, b) => a.y - b.y || a.x - b.x)
  const nearest = (near: (label: Baseline) => number | undefined) => {
    inTime()
    return labels
      .flatMap((label) => {
        const by = used.has(label.piece) ? undefined : near(label.piece)
        return by === undefined ? [] : [{ ...label, by }]
      })
      .sort((a, b) => a.by - b.by)[0]
  }
  const beside = (one: Baseline, place: Baseline) => {
    const between = place.x - right(one)
    if (!(one.y > place.y - 9 && one.y < place.y + 4 && between > -2 && between < BESIDE)) return undefined
    inTime()
    const free = ![...words, ...places].some((other) => other !== one && other !== place && Math.abs(other.y - one.y) < 5 && other.x >= right(one) - 2 && other.x < place.x)
    return free ? between : undefined
  }
  const under = (one: Baseline, place: Baseline) => (one.y > place.y + 3 && one.y < place.y + 24 && over(one, place) ? one.y - place.y : undefined)
  const above = (one: Baseline, place: Baseline) => (one.y < place.y - 9 && one.y > place.y - 40 && over(one, place) ? place.y - one.y : undefined)
  const left = places.filter((place) => {
    const label = nearest((one) => beside(one, place))
    if (!label) return true
    if (add(label.type, place.x, place.y, place.w, true)) used.add(label.piece)
    // "Initials: ____ / ____"
    const next = places.find((other) => sameLine(other, place) && other.x > right(place) && other.x < right(place) + 24)
    if (label.type === 'initials' && next) add('initials', next.x, next.y, next.w, true)
    return false
  })
  const counts = [under, above].map((way) => left.filter((place) => nearest((one) => way(one, place))).length)
  for (const way of counts[1] > counts[0] ? [above, under] : [under, above]) {
    for (const place of left) {
      if (spots.some(({ rect }) => Math.abs(rect.y + rect.h - place.y) < 3 && over(rect, place))) continue
      const label = nearest((one) => way(one, place))
      if (label && add(label.type, place.x, place.y, place.w, true)) used.add(label.piece)
    }
  }

  for (const { piece } of labels) {
    const type = used.has(piece) ? undefined : askedBy(piece.text)
    if (!type || cellAt(piece.x + 1, piece.y - piece.size / 3)) continue
    if (/:\s*$/.test(piece.text)) {
      const next = pieces.filter((other) => sameLine(other, piece) && other.x >= right(piece)).sort((a, b) => a.x - b.x)[0]
      const room = (next ? next.x : page.width - 36) - right(piece) - 2 * GAP
      if (!next || isLabel.has(next) || room > BESIDE) add(type, right(piece) + GAP, piece.y, room, false)
    } else {
      const on = piece.y - piece.size - 2
      const clear = !words.some((other) => other !== piece && over(other, piece) && other.y > on - 20 && other.y < piece.y - 3)
      const level = words.some((other) => other !== piece && sameLine(other, piece) && !isLabel.has(other))
      if (clear && !level) add(type, piece.x, on, 160, false)
    }
  }

  const signed = spots.some(({ type }) => type === 'signature')
  return spots
    .filter(({ sure }) => sure || signed)
    .map(({ type, rect }) => ({ type, rect }))
    .sort((a, b) => a.rect.y + a.rect.h - b.rect.y - b.rect.h || a.rect.x - b.rect.x)
}

/** A spot, and the page it is on. */
export interface PageSpot extends Spot {
  id: string
  pageId: string
  page: number // from 1
  paper: Paper
}

const hasMiddle = (a: Rect, { x, y, w, h }: Rect) => a.x < x + w / 2 && x + w / 2 < a.x + a.w && a.y < y + h / 2 && y + h / 2 < a.y + a.h

/** Whether something is in a spot. What only reaches into it, as a tall signature may from the line below, is in another. */
export const isIn = (thing: Rect, { rect, paper }: Pick<PageSpot, 'rect' | 'paper'>) => {
  const on = fromShown(rect, paper)
  return hasMiddle(on, thing) || hasMiddle(thing, on)
}

/** The spots with nothing in them. */
export const openSpots = (spots: readonly PageSpot[], items: readonly Item[]) =>
  spots.filter((spot) => !items.some((item) => item.pageId === spot.pageId && !isCover(item) && isIn(item, spot)))

const LEAST_SIGNATURE = 20 // points: a lower one is hard to read, so it does without its ID line first
const LEAST_SCALE = 0.5 // text any smaller is hard to read, so it runs on past its spot instead

/** How something `width` by `height` points goes in a spot: standing on its line, smaller where there isn't the room. */
export function fitIn({ rect, paper }: Pick<PageSpot, 'rect' | 'paper'>, wanted: Content, { width, height }: Size): { content: Content; rect: Rect } {
  const cramped = wanted.type === 'signature' && rect.h - roomBelow(wanted) < LEAST_SIGNATURE
  const content: Content = cramped ? { ...wanted, props: { ...wanted.props, idLine: false } } : wanted
  const under = roomBelow(content)
  const least = 'pictureId' in content.props ? 0 : LEAST_SCALE
  const by = Math.max(Math.min(1, rect.w / width, (rect.h - under) / height), least)
  const [w, h] = [width * by, height * by]
  return { content, rect: keepOn(paper, { x: rect.x, y: rect.y + rect.h - under - h, w, h }, under) }
}
