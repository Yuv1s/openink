import { baselineIn, boxFor, breakLines, FONTS, LINE_HEIGHT } from '../edit/text'
import { type RequestField, sizeOf } from './layer'
import { MOST_PIXELS, MOST_PIXELS_IN_ALL } from './manifest'

// What a field shows once a person has filled it in: one picture, which is on the screen and is what they sign.

const DOTS = 4 // pixels for each point, near what a printer prints
const MOST_SIDE = 8192 // pixels, which every browser can still draw
const SIZE = 12 // points, what most forms are set in
const LEAST = 4 // points, below which nobody can read it
const EDGE = 2 // points left free inside the box

/** A field's box, and how much of the picture limit it may use. */
export interface Paper {
  field: RequestField
  /** How many points one of its page's units is. */
  userUnit: number
  /** How many pictures the person's turn can have. */
  pictures: number
}

export const boxOf = ({ field, userUnit }: Omit<Paper, 'pictures'>) => {
  const [w, h] = sizeOf(field).map((side) => side * userUnit)
  return { w, h, edge: Math.min(EDGE, w / 10, h / 10) }
}

/** Something drawn in points on a field's box, which stays see-through where nothing is. */
function draw(paper: Paper, paint: (context: CanvasRenderingContext2D) => void) {
  const { w, h } = boxOf(paper)
  const most = Math.min(MOST_PIXELS, MOST_PIXELS_IN_ALL / paper.pictures)
  const scale = Math.min(DOTS, Math.sqrt(most / (w * h)), MOST_SIDE / w, MOST_SIDE / h)
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.floor(w * scale))
  canvas.height = Math.max(1, Math.floor(h * scale))
  const context = canvas.getContext('2d', { willReadFrequently: true })!
  context.scale(canvas.width / w, canvas.height / h)
  paint(context)
  return canvas
}

/** Text at the largest size that fits, its lines broken where they must be. Undefined when it can't be made to fit. */
export function paintText(paper: Paper, text: string, ink = '#000') {
  const { w, h, edge } = boxOf(paper)
  const [room, tall] = [w - 2 * edge, h - 2 * edge]
  const most = Math.min(SIZE, tall / LINE_HEIGHT)
  const isText = paper.field.type === 'text'
  let size = most
  let lines = isText ? breakLines(text, room, size) : text
  const isOver = () => {
    const needs = boxFor(lines, size)
    return needs.w > room + 0.01 || needs.h > tall + 0.01
  }
  if (!isText) size = Math.min(size, (size * room) / Math.max(boxFor(lines, size).w, 0.01)) // a name or a date is one line, however small
  while (isText && isOver()) {
    size -= 0.5
    if (size < Math.min(LEAST, most)) return undefined
    lines = breakLines(text, room, size)
  }
  const all = lines.split('\n')
  const height = size * LINE_HEIGHT
  const top = isText && tall >= 2 * SIZE * LINE_HEIGHT ? edge : (h - all.length * height) / 2 // where writing starts in a box for several lines
  return draw(paper, (context) => {
    context.font = `${size}px ${FONTS.plain}`
    context.textRendering = 'geometricPrecision' // as it was measured
    context.fillStyle = ink
    const baseline = baselineIn(size, height)
    all.forEach((line, n) => context.fillText(line, edge, top + n * height + baseline))
  })
}

/** A signature in the middle of its box, as large as fits, all of it in its ink. */
export async function paintSignature(paper: Paper, { png, ink }: { png: Blob; ink: string }) {
  const { w, h, edge } = boxOf(paper)
  const image = await createImageBitmap(png)
  try {
    const scale = Math.min((w - 2 * edge) / image.width, (h - 2 * edge) / image.height)
    const [wide, tall] = [image.width * scale, image.height * scale]
    return draw(paper, (context) => {
      context.imageSmoothingQuality = 'high'
      context.drawImage(image, (w - wide) / 2, (h - tall) / 2, wide, tall)
      context.globalCompositeOperation = 'source-in'
      context.fillStyle = ink
      context.fillRect(0, 0, w, h)
    })
  } finally {
    image.close()
  }
}

export const pixelsOf = (canvas: HTMLCanvasElement) => canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height)
