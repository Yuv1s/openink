import type { Page } from '@playwright/test'
import type { Manifest, RequestField } from '../../src/lib/request/layer'

// What the tests of signing what somebody else asked for have in common (BUILDPLAN §11).

const BOX: RequestField['rect'] = [72, 500, 252, 540]
const lower = (by: number, [x0, y0, x1, y1] = BOX): RequestField['rect'] => [x0, y0 - by, x1, y1 - by]
export const asked = (fields: Partial<RequestField>[], people = ['Bob', 'Cid Ray']): Manifest => ({
  version: 1,
  id: '0123456789abcdef0123456789abcdef',
  title: 'Lease',
  createdAt: '2026-12-28T01:02:03.000Z',
  sender: { name: 'Zoe Ink', email: 'zoe@example.com' },
  people: people.map((name, at) => ({ id: `p${at + 1}`, name, email: `${name.split(' ')[0].toLowerCase()}@example.com` })),
  fields: fields.map((field, at) => ({ id: `f${at + 1}`, personId: 'p1', type: 'signature', page: 0, rect: lower(at * 60), rotation: 0, required: true, ...field })),
})
/** A box to tick for each of two people. */
export const TICKS: Partial<RequestField>[] = ['p1', 'p2'].map((personId, at) => ({ personId, type: 'checkbox', rect: [72, 440 - at * 40, 90, 458 - at * 40] }))

export const intro = (page: Page, name: string) => page.getByRole('dialog', { name: `This is ${name}'s turn. Continue as ${name}?` })
const pad = (page: Page) => page.getByRole('dialog').filter({ has: page.getByRole('img', { name: 'Signature pad' }) })
export async function scribble(page: Page) {
  const canvas = pad(page).getByRole('img', { name: 'Signature pad' })
  await canvas.hover() // waits until the dialog has stopped moving
  const box = (await canvas.boundingBox())!
  await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.6)
  await page.mouse.down()
  for (const [x, y] of [[0.35, 0.2], [0.5, 0.8], [0.8, 0.4]]) await page.mouse.move(box.x + x * box.width, box.y + y * box.height, { steps: 8 })
  await page.mouse.up()
}
export const use = (page: Page) => pad(page).getByRole('button', { name: /^Use / })

/** Lets there be no room for any more of these on this page, from when `window.full` is set. */
export const fillable = (page: Page, store = 'documents') =>
  page.addInitScript((store) => {
    for (const way of ['add', 'put'] as const) {
      const write = IDBObjectStore.prototype[way]
      IDBObjectStore.prototype[way] = function (...record) {
        if ('full' in window && this.name === store) throw new DOMException('No room', 'QuotaExceededError')
        return write.apply(this, record)
      }
    }
  }, store)
export const asksToStay = (page: Page) => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })))
