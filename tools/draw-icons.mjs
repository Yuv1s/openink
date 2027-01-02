// Draws the PNG icons again from public/icon.svg: node tools/draw-icons.mjs
import { readFileSync } from 'node:fs'
import { chromium } from '@playwright/test'

const round = readFileSync('public/icon.svg', 'utf8')
const square = round.replace(' rx="14"', '') // phones cut their own corners
const browser = await chromium.launch()
const page = await browser.newPage()
for (const [name, size, svg] of [
  ['icon-192', 192, round],
  ['icon-512', 512, round],
  ['icon-maskable', 512, square],
  ['apple-touch-icon', 180, square],
]) {
  await page.setViewportSize({ width: size, height: size })
  await page.setContent(`<style>body{margin:0}svg{display:block}</style>${svg}`)
  await page.screenshot({ path: `public/${name}.png`, omitBackground: true })
}
await browser.close()
