import { describe, expect, it } from 'vitest'
import { initialsOf, inkBounds, keepInk, pictureSize, readPhoto } from '../src/lib/ink'

describe('initials from a name', () => {
  it('takes the first letter of each part', () => {
    expect(initialsOf('Zoe Ink')).toBe('ZI')
    expect(initialsOf('  anna   maria de luca ')).toBe('AMDL')
    expect(initialsOf('')).toBe('')
  })

  it('takes a whole letter, accent included', () => {
    expect(initialsOf('e\u0301lodie \u{1D4B5}oe')).toBe('\u00C9\u{1D4B5}')
  })
})

/** A picture of one level of light, or of a function of the place. */
function picture(width: number, height: number, light: (x: number, y: number) => number, alpha = 255) {
  const pixels = new Uint8ClampedArray(width * height * 4)
  for (let pixel = 0; pixel < width * height; pixel++) {
    const level = light(pixel % width, Math.floor(pixel / width))
    pixels.set([level, level, level, alpha], pixel * 4)
  }
  return pixels
}

describe('the box round the ink', () => {
  it('is the smallest that holds it, and none without ink', () => {
    const pixels = picture(20, 10, () => 0, 0)
    expect(inkBounds(pixels, 20, 10)).toBeUndefined()
    pixels[(3 * 20 + 4) * 4 + 3] = 255
    pixels[(6 * 20 + 15) * 4 + 3] = 40
    expect(inkBounds(pixels, 20, 10)).toEqual({ left: 4, top: 3, width: 12, height: 4 })
    expect(inkBounds(pixels, 20, 10, 128)).toEqual({ left: 4, top: 3, width: 1, height: 1 })
  })
})

describe('the ink of a photo', () => {
  const [width, height] = [400, 300]
  // Paper in a shadow that deepens to the right, with grain, and a ruled line every 40 pixels.
  const paper = (x: number, y: number) => (240 - x * 0.3) * (y % 40 === 0 ? 0.88 : 1) + ((x * 7 + y * 13) % 11) - 5
  const isInk = (x: number, y: number) => x >= 60 && x < 340 && Math.abs(y - 150 - Math.sin(x / 20) * 40) < 2.5

  it('is all that is left, in the light and in the shadow', () => {
    const pixels = picture(width, height, (x, y) => paper(x, y) * (isInk(x, y) ? 0.25 : 1))
    keepInk(pixels, width, height)
    const alpha = (wanted: boolean) =>
      Array.from({ length: width * height }, (_, pixel) => pixel)
        .filter((pixel) => isInk(pixel % width, Math.floor(pixel / width)) === wanted)
        .map((pixel) => pixels[pixel * 4 + 3])
    expect(Math.min(...alpha(true))).toBeGreaterThan(200)
    expect(alpha(false).reduce((most, value) => Math.max(most, value), 0)).toBe(0)
    expect(inkBounds(pixels, width, height, 128)).toMatchObject({ left: 60, width: 280 })
  })

  it('is nothing when the paper is blank, or the picture is black', () => {
    for (const light of [paper, () => 0]) {
      const pixels = picture(width, height, light)
      keepInk(pixels, width, height)
      expect(inkBounds(pixels, width, height)).toBeUndefined()
    }
  })
})

describe('the size of a picture, from its first bytes', () => {
  const uint32 = (value: number) => [24, 16, 8, 0].map((shift) => (value >>> shift) & 255)
  const uint16 = (value: number) => [value >> 8, value & 255]
  const text = (value: string) => [...value].map((letter) => letter.charCodeAt(0))
  const png = (width: number, height: number, chunk = 'IHDR') =>
    Uint8Array.from([0x89, ...text('PNG\r\n\x1a\n'), ...uint32(13), ...text(chunk), ...uint32(width), ...uint32(height), 8, 6, 0, 0, 0])
  const frame = (width: number, height: number) => [0xff, 0xc2, ...uint16(17), 8, ...uint16(height), ...uint16(width), 3]
  const segment = (marker: number, content: number[]) => [0xff, marker, ...uint16(content.length + 2), ...content]
  // What cameras write first: notes with a small picture of their own in them, then tables and a filler byte.
  const jpeg = (width: number, height: number) =>
    Uint8Array.from([0xff, 0xd8, ...segment(0xe1, [0xff, 0xd8, ...frame(160, 120)]), ...segment(0xc4, [1, 2, 3]), 0xff, ...frame(width, height)])
  const sizeOf = (bytes: Uint8Array) => pictureSize(new DataView(bytes.buffer))

  it('is found in a PNG and a JPEG', () => {
    expect(sizeOf(png(800, 600))).toEqual({ width: 800, height: 600 })
    expect(sizeOf(jpeg(4000, 3000))).toEqual({ width: 4000, height: 3000 })
  })

  it('is not guessed for anything else, or a file that stops too soon', () => {
    const others = [text('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>'), text('GIF89a'), text('RIFF\0\0\0\0WEBPVP8X'), [], [0xff, 0xd8]]
    for (const other of others) expect(sizeOf(Uint8Array.from(other))).toBeUndefined()
    expect(sizeOf(png(800, 600, 'CgBI'))).toBeUndefined()
    const whole = jpeg(4000, 3000)
    for (let length = 0; length < whole.length - 1; length++) expect(sizeOf(whole.slice(0, length))).toBeUndefined()
  })

  // Node has no Image, so either would fail otherwise if the browser were asked to open the picture first.
  it('refuses a picture before the browser opens it', async () => {
    await expect(readPhoto(new Blob([png(10_000, 5_001)]))).rejects.toMatchObject({ reason: 'too-large' })
    await expect(readPhoto(new Blob([jpeg(10_000, 5_001)]))).rejects.toMatchObject({ reason: 'too-large' })
    await expect(readPhoto(new Blob(['<svg xmlns="http://www.w3.org/2000/svg"/>']))).rejects.toMatchObject({ reason: 'unreadable' })
  })
})
