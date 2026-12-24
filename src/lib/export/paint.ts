import { isMark, MARK, type Content } from '../edit/items'
import { fontOf, FONTS, ID_LINE, LINE_HEIGHT, sizeIn, textOf } from '../edit/text'

// Placed things are written as pictures, drawn as the editor draws them (ItemFace), so the finished page is what was
// seen, in any script the device can show, and no font has to go into the file.

const DOTS = 600 / 72 // a point, at what a good printer prints
const MOST = 4096 // pixels a side: text as wide as a page at 600 dpi still fits

/** Something drawn at `w` by `h` points, as a PNG. */
async function draw(w: number, h: number, paint: (context: OffscreenCanvasRenderingContext2D) => void): Promise<Blob> {
  const scale = Math.min(DOTS, MOST / w, MOST / h)
  const canvas = new OffscreenCanvas(Math.max(1, Math.ceil(w * scale)), Math.max(1, Math.ceil(h * scale)))
  const context = canvas.getContext('2d')!
  context.scale(canvas.width / w, canvas.height / h)
  paint(context)
  return canvas.convertToBlob()
}

/** Writes text whose lines are `height` tall. */
function write(context: OffscreenCanvasRenderingContext2D, text: string, size: number, height: number, ink: string, font = FONTS.plain) {
  // Where a browser sets the baseline of a line this tall: its ascent and descent, centred. Measured large, as browsers
  // round them to whole pixels.
  context.font = `1000px ${font}`
  const { fontBoundingBoxAscent: up, fontBoundingBoxDescent: down } = context.measureText(text)
  context.font = `${size}px ${font}`
  context.fillStyle = ink
  const baseline = (height + ((up - down) * size) / 1000) / 2
  text.split('\n').forEach((line, n) => context.fillText(line, 0, n * height + baseline))
}

/** What an item shows at this size in points. Ink is its picture's transparency in the item's own colour. */
export async function paintItem(content: Content, w: number, h: number, picture?: Blob): Promise<Blob> {
  const { ink } = content.props
  const text = textOf(content)
  if (text !== undefined) {
    const size = sizeIn(h, text)
    return draw(w, h, (context) => write(context, text, size, size * LINE_HEIGHT, ink, fontOf(content)))
  }
  if (isMark(content)) {
    return draw(w, h, (context) => {
      context.scale(w / MARK.side, h / MARK.side)
      Object.assign(context, { strokeStyle: ink, lineWidth: MARK.width, lineCap: 'round', lineJoin: 'round' })
      context.stroke(new Path2D(MARK[content.type]))
    })
  }
  if (!picture) throw new Error('A signature has no picture')
  const image = await createImageBitmap(picture)
  try {
    return await draw(w, h, (context) => {
      context.imageSmoothingQuality = 'high'
      context.drawImage(image, 0, 0, w, h)
      context.globalCompositeOperation = 'source-in'
      context.fillStyle = ink
      context.fillRect(0, 0, w, h)
    })
  } finally {
    image.close()
  }
}

/** The line under a signature: a rule, then the text (§5). */
export const paintLine = (says: string, w: number) =>
  draw(w, ID_LINE.height, (context) => {
    context.fillStyle = '#a1a1a1' // neutral-400, as in the editor
    context.fillRect(0, 0, w, 0.5)
    write(context, says, ID_LINE.size, ID_LINE.height, '#525252') // neutral-600
  })
