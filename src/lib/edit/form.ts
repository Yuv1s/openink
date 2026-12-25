import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist'
import type { ButtonPlace, FormPlaces } from '../export/write'
import { readable } from '../outside'
import { turn, type Rect, type Rotation } from './geometry'
import { baselineIn, breakLines, LINE_HEIGHT, widthOf } from './text'

// The PDF's own form: which of its fields can be filled in here, and how what is filled in looks (D20, D70). It all
// comes from the file, so its words are only ever shown as text, and its names are only keys of a Map.

/** One place of a field, in the unrotated page's points. A field with several shows the same in each. */
export interface Field extends Rect {
  /** What pdf.js calls this place, in the file as it is shown now. */
  id: string
  /** The field's whole name, which its value is kept by. */
  name: string
  /** What it is called for people. */
  label: string
  kind: 'text' | 'choice' | 'check' | 'radio'
  /** 0-based. */
  page: number
  rotation: Rotation
  /** As the file has it. '' is empty, or off. */
  value: string
  /** The value that turns this checkbox or radio button on. */
  on: string
  /** What a dropdown offers. */
  options: readonly { value: string; label: string }[]
  multiLine: boolean
  /** How many equal cells its letters go in, one each, or 0. */
  cells: number
  /** How many letters it takes. */
  most: number
  align: 'left' | 'center' | 'right'
  /** Of its text, in points, or 0 for what fits. */
  size: number
  ink: string
  background?: string
  border?: { ink: string; width: number; under: boolean }
  /** The file has no picture of this checkbox or radio button to go by, so once it is changed OpenInk draws it. */
  drawn: boolean
}

export interface Form {
  /** Page by page, in the order Tab goes through them. */
  fields: readonly Field[]
  /** Something on it is there to be filled in, and can't be here. */
  partly: boolean
  /** The names of what is there to be filled in, and can't be here. Undefined when the form couldn't be read. */
  unread?: ReadonlySet<string>
}

export const isMark = ({ kind }: Pick<Field, 'kind'>) => kind === 'check' || kind === 'radio'

/** The places that were filled in here, and with what. A value whose field went with a deleted page waits for its return. */
export const filledIn = (fields: readonly Field[], values: ReadonlyMap<string, string>) =>
  fields.flatMap((field) => {
    const value = values.get(field.name)
    return value === undefined ? [] : [{ field, value }]
  })

/** Whether a field that was filled in before is on the page and can't be shown now, so that a finished copy would be without it. */
export function isMissing({ fields, unread }: Form, filled: Iterable<string>) {
  const here = new Set(fields.map(({ name }) => name))
  return [...filled].some((name) => !here.has(name) && (unread?.has(name) ?? true))
}

/** What a field shows with this value, in words. */
export const saysOf = (field: Field, value: string) =>
  isMark(field) ? (value === field.on ? '✓' : '') : (field.options.find((option) => option.value === value)?.label ?? value)

// Far more than a form for people has, so that no file can hold up the page (§9).
const MOST_FIELDS = 5_000
const MOST_OPTIONS = 50_000 // of all its dropdowns together
export const MOST_LETTERS = 10_000 // of a value
export const MOST_WRITTEN = 200_000 // letters in all its values together
const MOST_CELLS = 200 // of a field
const TIME_LIMIT_MS = 5_000

/**
 * Reads the form of a document as it is shown. None of one that takes too long can be filled in here.
 * shortcut: the first page waits until the whole form is read; read it as pages are shown if a real one is ever slow.
 */
export async function readForm(doc: PDFDocumentProxy, { pages, buttons, tips }: FormPlaces): Promise<Form> {
  const late = new Promise<undefined>((resolve) => void setTimeout(resolve, TIME_LIMIT_MS))
  const read = async ({ index, tabs }: FormPlaces['pages'][number]) => {
    const page = await doc.getPage(index + 1)
    const widgets: Widget[] = await page.getAnnotations({ intent: 'display' })
    return { widgets, page, index, tabs }
  }
  const found = await Promise.race([Promise.all(pages.map(read)), late]).catch(() => undefined)
  if (!found) return { fields: [], partly: true }
  const fields: Field[] = []
  const unread = new Set<string>()
  let [options, letters] = [MOST_OPTIONS, MOST_WRITTEN]
  for (const { widgets, page, index, tabs } of found) {
    const own = new Map<string, Field>() // by their ids, as a page can list one twice
    for (const widget of widgets) {
      const fits = fields.length + own.size < MOST_FIELDS && (widget.options?.length ?? 0) <= options
      const field = fits && fieldOf(widget, page, index, tips.get(widget.id), buttons.get(widget.id))
      if (field && field.value.length <= letters) {
        own.set(field.id, field)
        options -= field.options.length
        letters -= field.value.length
      } else if (field !== undefined) unread.add(widget.fieldName)
    }
    fields.push(...inTabOrder([...own.values()], tabs))
  }
  // The places of a checkbox or of a group of radio buttons are one field, with the value of the one that is on.
  const on = new Map(fields.filter((field) => isMark(field) && field.value).map(({ name, value }) => [name, value]))
  return { fields: fields.map((field) => (isMark(field) ? { ...field, value: on.get(field.name) ?? '' } : field)), partly: unread.size > 0, unread }
}

/** As the file has them, which is what readers go by, unless their page asks for its rows or columns. */
function inTabOrder(fields: Field[], tabs: FormPlaces['pages'][number]['tabs']): Field[] {
  if (!tabs) return fields
  const [down, height, along] = tabs === 'rows' ? (['y', 'h', 'x'] as const) : (['x', 'w', 'y'] as const)
  const rows: Field[][] = []
  for (const field of fields.toSorted((a, b) => a[down] - b[down])) {
    const first = rows.at(-1)?.[0]
    if (first && field[down] + field[height] / 2 < first[down] + first[height]) rows.at(-1)!.push(field)
    else rows.push([field])
  }
  return rows.flatMap((row) => row.sort((a, b) => a[along] - b[along]))
}

/** What pdf.js says of an annotation, as far as it is used here. */
interface Widget {
  id: string
  subtype: string
  fieldType?: string | null
  fieldName: string
  /** Of a dropdown, a list of them. */
  fieldValue: unknown
  fieldFlags: number
  annotationFlags: number
  readOnly: boolean
  password?: boolean
  multiLine?: boolean
  comb?: boolean
  maxLen?: number | null
  textAlignment?: number | null
  checkBox?: boolean
  radioButton?: boolean
  exportValue?: string
  buttonValue?: string | null
  combo?: boolean
  options?: { exportValue: unknown; displayValue: unknown }[]
  defaultAppearanceData?: { fontSize: number; fontColor?: ArrayLike<number> | null }
  backgroundColor?: ArrayLike<number> | null
  borderColor?: ArrayLike<number> | null
  borderStyle: { width: number; style: number }
  rect: number[]
  rotation?: number
}

const NOT_SHOWN = 1 | 2 | 32 // Invisible, Hidden, NoView
const PICKS_A_FILE = 1 << 20
const UNDERLINE = 5

/** What can be filled in at a widget. Undefined where nothing is meant to be, and false where it can't be here. */
function fieldOf(widget: Widget, { view, userUnit }: PDFPageProxy, index: number, tip = '', button?: ButtonPlace): Field | false | undefined {
  const { id, fieldName: name, fieldType, fieldValue, checkBox, radioButton, options = [] } = widget
  const [x0, y0, x1, y1] = widget.rect
  const [w, h] = [(x1 - x0) * userUnit, (y1 - y0) * userUnit]
  const isButton = checkBox || radioButton
  if (widget.subtype !== 'Widget' || !(fieldType === 'Tx' || fieldType === 'Ch' || isButton)) return undefined
  if (widget.readOnly || widget.annotationFlags & NOT_SHOWN || x0 >= view[2] || x1 <= view[0] || y0 >= view[3] || y1 <= view[1]) return undefined

  const text = (value: unknown) => (typeof value === 'string' ? value : '')
  const inFile = text(Array.isArray(fieldValue) ? fieldValue[0] : fieldValue).replace(/\r\n?/g, '\n')
  const said = text(radioButton ? widget.buttonValue : widget.exportValue)
  const on = button?.on ?? said
  const cant =
    !/^\d+R\d*$/.test(id) || // or the writer couldn't find it again
    !name ||
    !(w > 0 && h > 0 && w * h < Infinity) ||
    [name, inFile, on, ...options.map(({ exportValue }) => text(exportValue))].some(({ length }) => length > MOST_LETTERS) ||
    widget.password ||
    (widget.comb && (widget.maxLen ?? 0) > MOST_CELLS) ||
    (fieldType === 'Tx' && widget.fieldFlags & PICKS_A_FILE) ||
    (fieldType === 'Ch' && !widget.combo) ||
    (isButton && !on)
  if (cant) return false

  const { fontSize = 0, fontColor } = widget.defaultAppearanceData ?? {}
  const label = readable(tip) || readable(name) || 'Field'
  const border = hexOf(widget.borderColor)
  return {
    id,
    name,
    label: radioButton ? `${label}: ${readable(said) || readable(on)}` : label,
    kind: fieldType === 'Tx' ? 'text' : fieldType === 'Ch' ? 'choice' : radioButton ? 'radio' : 'check',
    page: index,
    x: (x0 - view[0]) * userUnit,
    y: (view[3] - y1) * userUnit,
    w,
    h,
    rotation: turn(-(widget.rotation ?? 0)), // counterclockwise in the file
    value: !isButton ? inFile : (button?.ticked ?? inFile === said) ? on : '',
    on,
    options: options.flatMap(({ exportValue, displayValue }) => {
      const value = text(exportValue)
      return value ? [{ value, label: readable(text(displayValue)) || readable(value) || value }] : []
    }),
    multiLine: !!widget.multiLine,
    cells: widget.comb ? (widget.maxLen ?? 0) : 0,
    most: Math.min(widget.maxLen || MOST_LETTERS, MOST_LETTERS),
    align: (['left', 'center', 'right'] as const)[widget.textAlignment ?? 0] ?? 'left',
    size: fontSize > 0 ? fontSize * userUnit : 0,
    ink: hexOf(fontColor) ?? '#000000',
    background: hexOf(widget.backgroundColor),
    // shortcut: a dashed or raised border is drawn plain; draw those too once a form looks wrong for it.
    border: border === undefined ? undefined : { ink: border, width: (widget.borderStyle.width || 1) * userUnit, under: widget.borderStyle.style === UNDERLINE },
    drawn: !!isButton && !button?.pictured,
  }
}

const hexOf = (rgb?: ArrayLike<number> | null) =>
  rgb?.length === 3 ? `#${Array.from(rgb, (part) => part.toString(16).padStart(2, '0')).join('')}` : undefined

/** What a field shows, as it reads: in points from its top left. */
export interface Look {
  w: number
  h: number
  shapes: { path: string; fill?: string; ink?: string; width?: number }[]
  /** Each from the left end of its baseline. */
  lines: { text: string; x: number; y: number }[]
  /** Of the text. */
  size: number
  ink: string
  /** The room left free beside the text, and above it where it has several lines. */
  pad: { x: number; y: number }
}

const EASY = 12 // points, for text whose size the form leaves open

/** How a field looks with this value, which gets smaller until all of it fits, so that none of it is ever hidden. */
export function layField(field: Field, value: string): Look {
  const { ink } = field
  const [w, h] = field.rotation % 180 ? [field.h, field.w] : [field.w, field.h]
  const edge = field.border?.width ?? 0
  const pad = { x: Math.min(edge + 2, w / 4), y: Math.min(edge + 1, h / 4) }
  const shapes = boxOf(field, w, h)
  if (isMark(field)) return { w, h, shapes: value === field.on ? [...shapes, markOf(field, w, h)] : shapes, lines: [], size: 0, ink, pad }

  const text = saysOf(field, value)
  const most = field.size || EASY
  if (field.multiLine) {
    const { size, lines } = fitLines(text, w - pad.x * 2, h - pad.y * 2, most)
    return { w, h, shapes, size, ink, pad, lines: lines.map((text, n) => ({ text, x: startOf(field, text, size, w, pad.x), y: pad.y + n * size * LINE_HEIGHT + baselineIn(size) })) }
  }
  const line = text.replaceAll('\n', ' ')
  const letters = field.cells ? [...line] : [line]
  const cell = field.cells ? w / Math.max(field.cells, letters.length) : w - pad.x * 2
  const widest = letters.reduce((most, letter) => Math.max(most, widthOf(letter, 1)), 0)
  const size = Math.min(most, (h - pad.y * 2) / LINE_HEIGHT, widest ? cell / widest : Infinity)
  const y = (h - size * LINE_HEIGHT) / 2 + baselineIn(size)
  const lines = letters.map((text, n) => ({ text, x: field.cells ? cell * (n + 0.5) - widthOf(text, size) / 2 : startOf(field, text, size, w, pad.x), y }))
  return { w, h, shapes, size, ink, pad, lines }
}

const startOf = ({ align }: Field, line: string, size: number, w: number, pad: number) => {
  const free = w - pad * 2 - widthOf(line, size)
  return pad + (align === 'left' ? 0 : align === 'right' ? free : free / 2)
}

/** The lines of a text at the largest size, up to `most`, at which all of them fit in this room. */
function fitLines(text: string, w: number, h: number, most: number) {
  // Its letters alone fill the room at the second of these, and its own lines at the third, so a long text isn't broken again and again.
  let size = Math.min(most, Math.sqrt((w * h) / LINE_HEIGHT / (widthOf(text.replaceAll('\n', ''), 1) || 1)), h / LINE_HEIGHT / text.split('\n').length)
  for (;;) {
    const lines = breakLines(text, w, size).split('\n')
    if (lines.length * LINE_HEIGHT * size < h + 0.01) return { size, lines }
    size *= 0.95
  }
}

/** A field's own background and border. */
function boxOf({ kind, background: fill, border, cells }: Field, w: number, h: number): Look['shapes'] {
  if (!fill && !border) return []
  const { ink, width, under } = border ?? { ink: undefined, width: 0, under: false }
  const half = width / 2
  const line = { ink, width }
  if (kind === 'radio') return [{ path: circle(w / 2, h / 2, Math.min(w, h) / 2 - half), fill, ...line }]
  const all = `M${half} ${half}H${w - half}V${h - half}H${half}Z`
  if (under) return [{ path: all, fill }, { path: `M0 ${h - half}H${w}`, ...line }]
  const between = Array.from({ length: border && cells ? cells - 1 : 0 }, (_, n) => `M${(w / cells) * (n + 1)} 0V${h}`)
  return [{ path: all, fill, ...line }, ...(between.length ? [{ path: between.join(''), ...line }] : [])]
}

const circle = (x: number, y: number, r: number) => `M${x - r} ${y}a${r} ${r} 0 1 0 ${r * 2} 0a${r} ${r} 0 1 0 ${-r * 2} 0Z`

function markOf({ kind, border, ink }: Field, w: number, h: number): Look['shapes'][number] {
  const side = Math.max(Math.min(w, h) - (border?.width ?? 0) * 2, Math.min(w, h) / 2)
  if (kind === 'radio') return { path: circle(w / 2, h / 2, side / 4), fill: ink }
  const [x, y, unit] = [(w - side) / 2, (h - side) / 2, side / 24]
  return { path: `M${x + unit * 4} ${y + unit * 13}l${unit * 5} ${unit * 6}L${x + unit * 20} ${y + unit * 5}`, ink, width: unit * 3 }
}
