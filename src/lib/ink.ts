import type { SignatureKind } from './edit/items'
import type { Box } from './render/layout'
import type { NewSignature } from './store'

// What drawing, typing and photographing a signature have in common: ink, with nothing around it, as a picture.

export const INKS = [
  { name: 'Black', color: '#16181d' },
  { name: 'Blue', color: '#1f3d99' },
]

// In points: about the room a paper form leaves.
const LARGEST = { signature: { width: 160, height: 56 }, initials: { width: 56, height: 32 } }
const LONG_SIDE = 1600 // pixels, ten for each point of a signature, so it prints sharp
const MOST_PIXELS = 50_000_000 // the largest photo a phone takes by default; its pixels take 200 MB
const MOST_HEADER = 16 * 1024 * 1024 // bytes; a camera can write megabytes of notes before the size

/** The smallest box round everything at least this opaque, in pixels. `pixels` are RGBA. */
export function inkBounds(pixels: Uint8ClampedArray, width: number, height: number, least = 1): Box | undefined {
  let [left, top, right, bottom] = [width, height, 0, 0]
  for (let pixel = 0; pixel < width * height; pixel++) {
    if (pixels[pixel * 4 + 3] < least) continue
    const [x, y] = [pixel % width, Math.floor(pixel / width)]
    left = Math.min(left, x)
    top = Math.min(top, y)
    right = Math.max(right, x + 1)
    bottom = Math.max(bottom, y + 1)
  }
  return right ? { left, top, width: right - left, height: bottom - top } : undefined
}

/** A PNG of it, at once: `toBlob` leaves the work until the browser is idle, which can be seconds after a key is pressed. */
export function pngOf(canvas: HTMLCanvasElement) {
  const data = atob(canvas.toDataURL().split(',')[1])
  if (!data) throw new Error('The browser made no picture')
  const bytes = new Uint8Array(data.length)
  for (let at = 0; at < data.length; at++) bytes[at] = data.charCodeAt(at) // `Uint8Array.from` takes 50 times as long, which a phone feels
  return new Blob([bytes], { type: 'image/png' })
}

/** Paints what is in `box`, in CSS pixels, again at print size with nothing around it. All of it is in `ink`. */
export async function makeSignature(
  kind: SignatureKind,
  source: NewSignature['source'],
  ink: string,
  box: Box,
  paint: (context: CanvasRenderingContext2D) => void,
): Promise<NewSignature> {
  if (!(box.width > 0 && box.height > 0)) throw new Error('There is no ink')
  const scale = LONG_SIDE / Math.max(box.width, box.height)
  const canvas = document.createElement('canvas')
  canvas.width = Math.ceil(box.width * scale)
  canvas.height = Math.ceil(box.height * scale)
  const context = canvas.getContext('2d')!
  context.setTransform(scale, 0, 0, scale, -box.left * scale, -box.top * scale)
  paint(context)
  const png = pngOf(canvas)
  const largest = LARGEST[kind]
  const fit = Math.min(72 / 96, largest.width / box.width, largest.height / box.height) // never larger than it was made
  return { id: crypto.randomUUID(), kind, source, ink, png, width: box.width * fit, height: box.height * fit }
}

/** The first letter of each part of a name. */
export const initialsOf = (name: string) =>
  name
    .normalize('NFC')
    .split(/\s+/)
    .map((part) => [...part][0] ?? '')
    .join('')
    .toLocaleUpperCase()

/**
 * Turns a photo of a signature into its ink alone, in place: black, and as opaque as it is darker than the paper around
 * it. Against the paper around it, not one level for the whole photo, as a photo has a shadow in it. `pixels` are RGBA.
 */
export function keepInk(pixels: Uint8ClampedArray, width: number, height: number) {
  const light = (pixel: number) => 0.299 * pixels[pixel * 4] + 0.587 * pixels[pixel * 4 + 1] + 0.114 * pixels[pixel * 4 + 2]
  // sums[y][x] is the light of everything above and to the left, so any rectangle's is four look-ups.
  const row = width + 1
  const sums = new Float64Array(row * (height + 1))
  for (let y = 0; y < height; y++) {
    let sum = 0
    for (let x = 0; x < width; x++) {
      sum += light(y * width + x)
      sums[(y + 1) * row + x + 1] = sums[y * row + x + 1] + sum
    }
  }
  const reach = Math.max(8, Math.round(Math.max(width, height) / 16))
  for (let y = 0; y < height; y++) {
    const [top, bottom] = [Math.max(y - reach, 0), Math.min(y + reach + 1, height)]
    for (let x = 0; x < width; x++) {
      const [left, right] = [Math.max(x - reach, 0), Math.min(x + reach + 1, width)]
      const around =
        (sums[bottom * row + right] - sums[top * row + right] - sums[bottom * row + left] + sums[top * row + left]) /
        ((bottom - top) * (right - left))
      const pixel = y * width + x
      const darker = around ? 1 - light(pixel) / around : 0
      pixels.fill(0, pixel * 4, pixel * 4 + 3)
      pixels[pixel * 4 + 3] = ((darker - 0.2) / 0.25) * 255 // ruled lines and grain are less than a fifth darker
    }
  }
}

/** Why a photo can't be used. The UI chooses the words. */
export class PhotoError extends Error {
  readonly reason: 'unreadable' | 'too-large' | 'no-ink'

  constructor(reason: PhotoError['reason'], options?: ErrorOptions) {
    super(`Can't use this photo: ${reason}`, options)
    this.reason = reason
  }
}

/**
 * The size a PNG or a JPEG gives in its first bytes. Undefined for anything else, SVG included, which can hold a picture
 * of any size. Read here, as a browser may unpack a picture before it tells its size.
 */
export function pictureSize(bytes: DataView): { width: number; height: number } | undefined {
  const length = bytes.byteLength
  const isPng = length >= 24 && bytes.getUint32(0) === 0x89504e47 && bytes.getUint32(4) === 0x0d0a1a0a
  if (isPng && bytes.getUint32(12) === 0x49484452) return { width: bytes.getUint32(16), height: bytes.getUint32(20) } // IHDR
  if (length < 2 || bytes.getUint16(0) !== 0xffd8) return
  // A JPEG is segments, each 0xFF, a marker and a length. The size is in the one that starts the frame.
  for (let at = 2; at + 9 <= length && bytes.getUint8(at) === 0xff; ) {
    const marker = bytes.getUint8(at + 1)
    const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)
    if (isFrame) return { width: bytes.getUint16(at + 7), height: bytes.getUint16(at + 5) }
    at += marker === 0xff ? 1 : 2 + bytes.getUint16(at + 2) // 0xFF again is filler
  }
}

/** A PNG or JPEG a person chose, no larger than it needs to be, on `paper` if it is given. Only its pixels are kept (§9). */
export async function openPicture(file: Blob, paper?: string): Promise<HTMLCanvasElement> {
  const size = pictureSize(new DataView(await file.slice(0, MOST_HEADER).arrayBuffer()))
  if (!size) throw new PhotoError('unreadable')
  if (size.width * size.height > MOST_PIXELS) throw new PhotoError('too-large')
  const url = URL.createObjectURL(file)
  try {
    const image = new Image()
    await new Promise((resolve, reject) => {
      image.onload = resolve
      image.onerror = () => reject(new PhotoError('unreadable'))
      image.src = url
    })
    const { naturalWidth, naturalHeight } = image // turned the way the camera was held
    const scale = Math.min(1, LONG_SIDE / Math.max(naturalWidth, naturalHeight))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(naturalWidth * scale))
    canvas.height = Math.max(1, Math.round(naturalHeight * scale))
    const context = canvas.getContext('2d', { willReadFrequently: true })!
    if (paper) {
      context.fillStyle = paper
      context.fillRect(0, 0, canvas.width, canvas.height)
    }
    context.imageSmoothingQuality = 'high'
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    return canvas
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** The ink of a photographed or scanned signature, with nothing around it. */
// shortcut: anything dark beside the paper counts as ink, so the photo must show paper only; let people crop it here if they ask.
export async function readPhoto(file: Blob): Promise<HTMLCanvasElement> {
  const canvas = await openPicture(file, '#fff') // under a picture that is see-through
  const context = canvas.getContext('2d')!
  const photo = context.getImageData(0, 0, canvas.width, canvas.height)
  keepInk(photo.data, canvas.width, canvas.height)
  const box = inkBounds(photo.data, canvas.width, canvas.height, 128)
  if (!box || Math.max(box.width, box.height) < 16) throw new PhotoError('no-ink')
  canvas.width = box.width
  canvas.height = box.height
  context.putImageData(photo, -box.left, -box.top)
  return canvas
}
