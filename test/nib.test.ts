import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'

const read = (path: string) => readFileSync(path, 'utf8')
const outline = (path: string) => read(path).match(/ d="(M17 6[^"]+)"/)?.[1]

test('the nib is one drawing everywhere', () => {
  const nib = outline('src/components/Nib.tsx')
  expect(nib).toBeTruthy()
  expect(outline('privacy.html')).toBe(nib)
  expect(outline('public/icon.svg')).toBe(nib)
})

test.each([['icon-192', 192], ['icon-512', 512], ['icon-maskable', 512], ['apple-touch-icon', 180]])('%s is %i pixels square', (name, size) => {
  const png = readFileSync(`public/${name}.png`)
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([size, size])
})
