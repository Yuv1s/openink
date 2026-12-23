import type { Content } from './items'

// What placed text says and how much room it takes. One line, whose size follows from the height of its box.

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

/** What an item says. Undefined for one that shows ink. */
export const textOf = ({ props }: Content) =>
  'text' in props ? props.text : 'day' in props ? formatDay(props.day, props.format) : undefined

/** How tall a line is, for each point of its size. */
export const LINE_HEIGHT = 1.25
export const FONT_FAMILY = '"Geist Variable", sans-serif' // the app's own
const FONT = `100px ${FONT_FAMILY}`

let ruler: CanvasRenderingContext2D | undefined

/** How wide a line of text is, for each point of its height. Right once loadTextFont is done. */
export function aspectOf(text: string) {
  ruler ??= document.createElement('canvas').getContext('2d')!
  ruler.font = FONT
  return ruler.measureText(text).width / (100 * LINE_HEIGHT)
}

/** Loads every script the font has, each a file of its own, so text can be measured as it is typed. */
export const loadTextFont = () => document.fonts.load(FONT, 'aāạжѡ').catch(() => {})

/** The line under a signature (§5), in points: a rule, then the text. */
export const ID_LINE = { height: 12, size: 6.5 }

/** The room an item needs under its rectangle. */
export const roomBelow = ({ props }: Content) => ('idLine' in props && props.idLine ? ID_LINE.height : 0)

/** The part of a signing session's ID that is printed, to find the file by. The whole of it is in the signature (D22). */
export const printedId = (sessionId: Uint8Array) =>
  Array.from(sessionId.subarray(0, 4), (byte) => byte.toString(16).padStart(2, '0')).join('').toUpperCase().replace(/^.{4}/, '$&-')

export const idLineText = (name: string, day: string, id?: string) =>
  `${name ? `Signed by ${name}` : 'Signed'} · ${formatDay(day, 'd MMM yyyy')}${id ? ` · ID ${id}` : ''}`
