import type { Content } from './items'

// What placed text says and how much room it takes. Its size follows from the height of its box and how many lines it has.

export const DATE_FORMATS = ['d MMM yyyy', 'MMMM d, yyyy', 'MM/dd/yyyy', 'dd/MM/yyyy', 'yyyy-MM-dd'] as const
export type DateFormat = (typeof DATE_FORMATS)[number]

const MONTHS = 'January February March April May June July August September October November December'.split(' ')

/** The day it is where the person is, as yyyy-MM-dd. */
export const today = (now = new Date()) =>
  [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, '0')).join('-')

/** A yyyy-MM-dd day as people write it. */
export function formatDay(day: string, format: DateFormat) {
  const [year, month, date] = day.split('-')
  const name = MONTHS[Number(month) - 1]
  return {
    'd MMM yyyy': `${Number(date)} ${name.slice(0, 3)} ${year}`,
    'MMMM d, yyyy': `${name} ${Number(date)}, ${year}`,
    'MM/dd/yyyy': `${month}/${date}/${year}`,
    'dd/MM/yyyy': `${date}/${month}/${year}`,
    'yyyy-MM-dd': day,
  }[format]
}

// 9/7 and 7/9 look alike.
const ORDER: Partial<Record<DateFormat, string>> = { 'MM/dd/yyyy': ' (month first)', 'dd/MM/yyyy': ' (day first)' }

/** Every way to write a day, to choose from. */
export const formatsFor = (day: string) => DATE_FORMATS.map((format): [DateFormat, string] => [format, formatDay(day, format) + (ORDER[format] ?? '')])

/** What an item says. Undefined for one that shows ink or a mark. */
export const textOf = ({ props }: Content) =>
  'text' in props ? props.text : 'day' in props ? formatDay(props.day, props.format) : undefined

/** How tall a line is, for each point of its size. */
export const LINE_HEIGHT = 1.25
/** Served with the app, so text looks the same everywhere. The other handwriting reaches too far out of its line. */
export const FONTS = { plain: '"Geist Variable", sans-serif', hand: '"Caveat", "Geist Variable", cursive' }
export type FontName = keyof typeof FONTS
export const fontOf = ({ props }: Content) => FONTS[('font' in props && props.font) || 'plain']

const linesIn = (text: string) => text.split('\n')

let ruler: CanvasRenderingContext2D | undefined
const rulerNow = () => (ruler ??= document.createElement('canvas').getContext('2d')!)

/** How far below the top of a line this tall its text stands: where a browser has it, its ascent and descent centred. */
export function baselineIn(size: number, height = size * LINE_HEIGHT, font = FONTS.plain) {
  const measure = rulerNow()
  measure.font = `1000px ${font}` // large, as browsers round them to whole pixels
  const { fontBoundingBoxAscent: up, fontBoundingBoxDescent: down } = measure.measureText('x')
  return (height + ((up - down) * size) / 1000) / 2
}

/** How wide text is at a size: its widest line. Right once loadTextFont is done. */
export function widthOf(text: string, size: number, font = FONTS.plain) {
  const measure = rulerNow()
  measure.textRendering = 'geometricPrecision' // as typeIn draws it
  measure.font = `100px ${font}`
  return (linesIn(text).reduce((most, line) => Math.max(most, measure.measureText(line).width), 0) * size) / 100
}

/** Breaks lines that are wider than `room`: at a space, which goes, or in a word that is wider than that by itself. */
export function breakLines(text: string, room: number, size: number, font?: string) {
  const fits = (line: string) => widthOf(line, size, font) <= room
  return linesIn(text)
    .map((line) => {
      let broken = ''
      for (;;) {
        // Only as far as a line reaches, as measuring all that is left for each line takes seconds for a long text.
        let [most, over] = [1, 2]
        while (over < line.length && fits(line.slice(0, over))) [most, over] = [over, over * 2]
        // All of it can fit where its start doesn't: an emoji of several is wider in parts.
        if (over * 4 >= line.length && (line.length < 2 || fits(line))) break
        over = Math.min(over, line.length)
        while (over - most > 1) {
          const half = (most + over) >> 1
          if (fits(line.slice(0, half))) most = half
          else over = half
        }
        const space = line.lastIndexOf(' ', most)
        if (space <= 0 && /[\uDC00-\uDFFF]/.test(line[most])) most++ // not in the middle of an emoji
        if (most >= line.length) break
        broken += line.slice(0, space > 0 ? space : most) + '\n'
        line = line.slice(space > 0 ? space + 1 : most)
      }
      return broken + line
    })
    .join('\n')
}

/** Shows `text`, what was typed with its lines broken, in the box it was typed in, and leaves the caret where it was. */
export function showBroken(area: HTMLInputElement | HTMLTextAreaElement, text: string) {
  const { value: typed, selectionStart } = area
  if (typed === text) return
  let to = 0
  for (let at = 0; at < (selectionStart ?? typed.length); to++) {
    if (typed[at] === text[to] || text[to] !== '\n' || /\s/.test(typed[at])) at++ // or it is a break in a word
  }
  area.value = text
  area.setSelectionRange(to, to)
}

/** How wide text that starts at `x` may be: to the edge of the page, or half of it where that is close. */
export const roomAcross = (pageWidth: number, x: number, size: number) => Math.max(Math.max(pageWidth - x, pageWidth / 2) - size, size)

/** The room text takes at a size, and the size it has in a box this tall. */
export const boxFor = (text: string, size: number, font?: string) => ({ w: widthOf(text, size, font), h: linesIn(text).length * LINE_HEIGHT * size })
export const sizeIn = (h: number, text: string) => h / (linesIn(text).length * LINE_HEIGHT)

/** How the page sets text in a box this tall, in CSS pixels. */
export const typeIn = (height: number, text: string, fontFamily: string) => {
  const fontSize = sizeIn(height, text)
  // Or Linux rounds each letter to whole pixels, and a line is wider or narrower than it was measured.
  return { fontFamily, fontSize, lineHeight: `${fontSize * LINE_HEIGHT}px`, textRendering: 'geometricPrecision' as const }
}

/** Loads every script the fonts have, each a file of its own, so text can be measured as it is typed. */
export const loadTextFont = () => Promise.all(Object.values(FONTS).map((font) => document.fonts.load(`100px ${font}`, 'aāạжѡ').catch(() => {})))

/** The line under a signature (§5), in points: a rule, then the text. */
export const ID_LINE = { height: 12, size: 6.5 }

/** The room an item needs under its rectangle. */
export const roomBelow = ({ props }: Content) => ('idLine' in props && props.idLine ? ID_LINE.height : 0)

/** The part of a signing session's ID that is printed, to find the file by. The whole of it is in the signature (D22). */
export const printedId = (sessionId: Uint8Array) =>
  Array.from(sessionId.subarray(0, 4), (byte) => byte.toString(16).padStart(2, '0')).join('').toUpperCase().replace(/^.{4}/, '$&-')

export const idLineText = (name: string, day: string, id?: string) =>
  `${name ? `Signed by ${name}` : 'Signed'} · ${formatDay(day, 'd MMM yyyy')}${id ? ` · ID ${id}` : ''}`
