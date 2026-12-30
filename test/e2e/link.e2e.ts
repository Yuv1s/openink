import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, type Frame, type Page } from '@playwright/test'
import { newCode, newOwner, readerOf } from '../../src/lib/link/code'
import type { Actions } from '../../src/lib/link/server'
import { test } from './window'

// Signing from one link (BUILDPLAN §11, Phase 8), in the app as built and with the real link server run on this machine.

const APP = 'http://localhost:5198/'
const SERVER = 'http://localhost:8798'

test.beforeAll(async () => {
  // Every test comes from one network, and would soon have made its 20 links.
  await fetch(`${SERVER}/test/set`, { method: 'POST', body: JSON.stringify({ limits: { perNetwork: { links: 1e6, bytes: 1e12 }, total: { link: 1e15, turn: 1e15 } } }) })
})

/** Asks the courier as the app does (src/lib/link/courier.ts), from whatever page this is. */
function ask<A extends keyof Actions>(page: Page, action: A, what: Actions[A][0], address = `${APP}courier.html`): Promise<Actions[A][1] | 'nothing'> {
  return page.evaluate(
    async ({ action, what, address }) => {
      const frame = document.createElement('iframe')
      frame.src = address
      const { port1, port2 } = new MessageChannel()
      const answer = new Promise((resolve) => {
        port1.onmessage = ({ data }) => (data === 'openink-courier' ? port1.postMessage({ id: 1, action, what }) : resolve(data.answer))
        setTimeout(resolve, 5000, 'nothing')
      })
      frame.onload = () => frame.contentWindow!.postMessage('openink-courier', '*', [port2])
      document.body.append(frame)
      return answer
    },
    { action, what, address },
  ) as Promise<Actions[A][1]>
}
const courierOf = (page: Page) => page.frames().find((frame) => frame.url() === `${APP}courier.html`)!
/** Whether a page's own script gets anything from there. */
const reaches = (page: Page | Frame, address: string) => page.evaluate((url) => fetch(url).then(() => true, () => false), address)
const isWorking = (page: Page) => page.evaluate(() => navigator.serviceWorker.ready.then(() => !!navigator.serviceWorker.controller))

/** What the server has, as anyone there would see it. */
async function atServer(code: string, part: number) {
  const { reader } = await readerOf(code)
  return Buffer.from(await (await fetch(`${SERVER}/v1/parts/${part}`, { headers: { Authorization: `Bearer ${reader}` } })).arrayBuffer())
}

const text = 'A contract that nobody else may read. '
const file = (size: number) => new TextEncoder().encode(text.repeat(Math.ceil(size / text.length)).slice(0, size))

async function thereAndBack(page: Page) {
  const [code, owner] = [newCode(), newOwner()]
  const [pdf, turn] = [file(3_000_000), file(1000)]
  expect(await ask(page, 'look', { code })).toBe('gone')
  expect(await ask(page, 'make', { code, owner, pdf })).toBe('made')
  expect(await ask(page, 'add', { code, part: 1, bytes: turn })).toBe('added')
  expect(await ask(page, 'add', { code, part: 1, bytes: turn })).toBe('conflict')
  const found = (await ask(page, 'look', { code })) as { sizes: number[] }
  expect(found.sizes).toEqual([pdf.length + 29, turn.length + 29])
  for (const [part, expected] of [pdf, turn].entries()) {
    const back = await ask(page, 'read', { code, part, size: found.sizes[part] })
    expect(Buffer.compare(Buffer.from(back as Uint8Array), Buffer.from(expected))).toBe(0)
    expect((await atServer(code, part)).includes('contract')).toBe(false)
  }
  expect(await ask(page, 'read', { code, part: 0, size: found.sizes[1] })).toBe('away')
  const { reader } = await readerOf(code)
  expect(await ask(page, 'stop', { reader, owner: newOwner() })).toBe('gone')
  expect(await ask(page, 'stop', { reader, owner })).toBe('stopped')
  expect(await ask(page, 'look', { code })).toBe('gone')
}

test('the courier takes a file there and back, and only it can', async ({ page }) => {
  await page.goto('/')
  await expect.poll(() => isWorking(page)).toBe(true)
  await thereAndBack(page)
  expect(await reaches(page, `${SERVER}/v1/envelope`)).toBe(false)
  for (const address of ['http://localhost:5199/', 'https://gmail.googleapis.com/', APP]) expect(await reaches(courierOf(page), address), address).toBe(false)
  await page.goto('/send.html')
  expect(await reaches(page, `${SERVER}/v1/envelope`)).toBe(false)
})

test.describe('without a worker', () => {
  test.use({ serviceWorkers: 'block' })

  test('the courier takes a file there and back without a worker, and only it can', async ({ page }) => {
    await page.goto('/')
    await thereAndBack(page)
    expect(await reaches(page, `${SERVER}/v1/envelope`)).toBe(false)
    for (const address of ['http://localhost:5199/', 'https://gmail.googleapis.com/', APP]) expect(await reaches(courierOf(page), address), address).toBe(false)
    await page.goto('/send.html')
    expect(await reaches(page, `${SERVER}/v1/envelope`)).toBe(false)
  })

  test('the courier does nothing for another site, or for another page here', async ({ page }) => {
    // Really served: a browser keeps a page that a test made up from opening anything on this machine.
    const other = createServer((_, answer) => answer.setHeader('Content-Type', 'text/html').end('<!doctype html><title>Other</title><body>')).listen(0)
    try {
      for (const address of [`http://localhost:${(other.address() as AddressInfo).port}/`, `${APP}privacy.html`]) {
        await page.goto(address)
        expect(await ask(page, 'look', { code: newCode() }), address).toBe('nothing')
        expect(await courierOf(page)?.evaluate(() => document.readyState), address).toBe('complete') // it was there, and said nothing
      }
    } finally {
      other.close()
    }
  })
})

test.describe('were its policy ever lost', () => {
  test.use({ bypassCSP: true })

  test("the worker still keeps the app's pages from the link server", async ({ page }) => {
    await page.goto('/')
    await expect.poll(() => isWorking(page)).toBe(true)
    expect(await ask(page, 'look', { code: newCode() })).toBe('gone')
    expect(await reaches(page, `${SERVER}/v1/envelope`)).toBe(false)
    await page.goto('/send.html')
    expect(await reaches(page, `${SERVER}/v1/envelope`)).toBe(false)
  })
})

test('what was changed on the way is refused', async ({ page }) => {
  await page.goto('/')
  const [code, owner] = [newCode(), newOwner()]
  await ask(page, 'make', { code, owner, pdf: file(1000) })
  // Part 0 again, as part 1: sealed with the right key, but not as this part.
  const { reader } = await readerOf(code)
  const swapped = await atServer(code, 0)
  await fetch(`${SERVER}/v1/parts/1`, { method: 'PUT', body: new Uint8Array(swapped), headers: { Authorization: `Bearer ${reader}` } })
  expect(await ask(page, 'read', { code, part: 1, size: swapped.length })).toBe('broken')
  expect(await ask(page, 'read', { code, part: 0, size: swapped.length })).toHaveLength(1000)
})
