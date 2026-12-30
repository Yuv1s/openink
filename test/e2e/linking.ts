import { PDFDocument } from '@cantoo/pdf-lib'
import { expect, type BrowserContext, type Locator, type Page } from '@playwright/test'
import { keyOf, newCode, newOwner, readerOf, sha256 } from '../../src/lib/link/code'
import { seal, unseal } from '../../src/lib/link/seal'
import { judgeRequest } from '../../src/lib/request/judge'
import { addTurn } from '../../src/lib/request/turn'
import { createSelfSignedCertificate } from '../../src/lib/sign'
import type { LinkRecord, OpenLink } from '../../src/lib/store'
import { FIREFOX_SAYS, SERVER, take, test } from './window'

// What the tests of links for signing have in common (BUILDPLAN §11, Phase 8). They have the app as built and the real
// link server, run on this machine.

let problems: string[]
/** Every address that anything in the browser went to. */
export let addresses: string[]
/** What a page needs before it opens, and what is watched in all of them. The first cards were seen, unless OpenInk `isNew` there. */
export async function prepare(context: BrowserContext, isNew = false) {
  await context.addInitScript((isNew) => {
    if (window.origin === 'null') return // a tab that is still empty
    if (!isNew) localStorage.setItem('openink-welcomed', 'yes')
    const handed: string[] = []
    Object.assign(window, { handed })
    // In place of the clipboard of whoever runs this, and of a share sheet, which only a person can use.
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => void handed.push(text) } })
    Object.defineProperty(navigator, 'share', { value: async ({ text }: ShareData) => void handed.push(text!) })
  }, isNew)
  context.on('request', (request) => addresses.push(request.url()))
  context.on('weberror', (error) => problems.push(error.error().message))
  context.on('console', (message) => {
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource') && !message.text().includes(FIREFOX_SAYS)) problems.push(message.text())
  })
}
/** For every test of the file that calls this. */
export function watched() {
  test.beforeEach(async ({ context }) => {
    problems = []
    addresses = []
    await take()
    await prepare(context)
  })
  test.afterEach(() => expect(problems).toEqual([]))
}

export const button = (on: Page | Locator, name: string | RegExp) => on.getByRole('button', { name, exact: true })
export const cards = (page: Page) => page.getByRole('region', { name: 'Recent' }).getByRole('listitem')
/** What was sent for signing, on Home. */
export const card = (page: Page) => cards(page).filter({ hasText: / signed/ })
export const link = (page: Page, to: string) => page.getByRole('dialog', { name: to, exact: true }).filter({ hasText: 'The link works until' })
export const give = (page: Page, name: string, bytes: Uint8Array) =>
  page.locator('input[type=file][accept*=pdf]').setInputFiles({ name, mimeType: 'application/pdf', buffer: Buffer.from(bytes) })
/** Home as it is when OpenInk opens. While it stays open, it looks at a link only once a minute. */
export async function home(page: Page) {
  await page.goto('/#/')
  await page.reload()
  await expect(cards(page)).not.toHaveCount(0)
}

/** Zoe's request for these people, each with a box to tick, as far as the dialog that sends it. */
export async function asking(page: Page, people = ['Bob'], size = 0) {
  const doc = await PDFDocument.create()
  const { node } = doc.addPage([612, 792])
  if (size) node.newXObject('Big', doc.context.register(doc.context.stream(new Uint8Array(size))))
  await page.goto('/')
  await give(page, 'Lease.pdf', await doc.save())
  await expect(button(page, 'Signature')).toBeEnabled()
  await button(page, 'Ask others to sign').click()
  for (const [at, name] of people.entries()) {
    if (at) await button(page, 'Add person').click()
    const person = page.getByRole('dialog').getByRole('listitem').nth(at)
    await person.getByLabel('Name').fill(name)
    await person.getByLabel('Email').fill(`${name.split(' ')[0].toLowerCase()}@example.com`)
  }
  await button(page, 'Next: place fields').click()
  for (const name of people) {
    if (people.length > 1) await page.getByLabel('Fields for', { exact: true }).selectOption(name)
    await page.getByRole('region', { name: 'Document' }).press('v')
    await expect(page.getByRole('button', { name: new RegExp(`^${name} · Checkbox`) })).toBeVisible()
  }
  await page.waitForTimeout(350) // the app goes on saying "Saved" for the first 300 ms of a save
  await expect(page.getByText('Saved', { exact: true })).toBeAttached()
  await button(page, 'Send').click()
  await page.getByLabel('Your name').fill('Zoe Ink')
  await page.getByLabel('Your email').fill('zoe@example.com')
}
/** A link for them, made, copied and with its dialog closed. */
export async function sent(page: Page, people = ['Bob']) {
  await asking(page, people)
  await button(page, 'Make the link').click()
  await copied(page, `Now send it to ${people[0]}`)
  await button(page, 'Done').click()
  return newest(page)
}
/** Copies the link in this dialog, and gives its code. */
export async function copied(page: Page, to: string) {
  await button(link(page, to), 'Copy the link').click()
  await expect(page.getByText('Link copied.')).toBeVisible()
  return codeIn((await handed(page)).at(-1)!)
}
export const handed = (page: Page) => page.evaluate(() => (window as unknown as { handed: string[] }).handed)
export const codeIn = (text: string) => /http:\/\/localhost:5198\/#\/sign\/([\w-]{26})(?!\S)/.exec(text)![1]
/** The request on Home, opened. */
export async function openCard(page: Page) {
  await page.goto('/#/')
  await card(page).getByRole('link').click()
  await expect(page.locator('canvas[data-page="1"][data-drawn="worker"]')).toBeVisible()
}
/** Stops the link in the dialog that is open. */
export async function stop(page: Page) {
  await button(page, 'Stop the link').click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Stop the link' }).click()
}
export async function remove(page: Page) {
  await card(page).getByRole('button', { name: /^Delete/ }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click()
  await expect(page.locator('li').filter({ hasText: / signed/ })).toHaveCount(0) // not by role, as the open dialog hides the cards from that before they are gone
}

/** The links on this device, read past the app. */
export const links = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<LinkRecord[]>((resolve) => {
        const opening = indexedDB.open('openink')
        opening.onsuccess = () => {
          const all = opening.result.transaction('links').objectStore('links').getAll()
          all.onsuccess = () => {
            opening.result.close()
            resolve(all.result as LinkRecord[])
          }
        }
      }),
  )
export const states = async (page: Page) => (await links(page)).map(({ state }) => state)
/** The one that was made last. */
export const newest = async (page: Page) => (await links(page)).filter((link): link is OpenLink & { owner: string } => 'code' in link).sort((a, b) => b.at - a.at)[0]

export const headersOf = async (code: string) => ({ Authorization: `Bearer ${(await readerOf(code)).reader}` })
/** How big each part at the server is, or nothing when no such link is there. */
export const sizesOf = async (code: string) => ((await (await fetch(`${SERVER}/v1/envelope`, { headers: await headersOf(code) })).json()) as { sizes?: number[] }).sizes
/** The file that whoever opens the link gets. */
export async function opened(code: string) {
  const [headers, key, sizes] = await Promise.all([headersOf(code), keyOf(code), sizesOf(code)])
  const parts = await Promise.all(sizes!.map(async (_, part) => unseal(key, part, new Uint8Array(await (await fetch(`${SERVER}/v1/parts/${part}`, { headers })).arrayBuffer()))))
  return new Uint8Array(Buffer.concat(parts.map((part) => part!)))
}
/** A link to this file, as the device of whoever sends it makes one. */
export async function linkTo(file: Uint8Array<ArrayBuffer>, owner = newOwner()) {
  const code = newCode()
  const headers = { ...(await headersOf(code)), 'X-Owner': await sha256(owner) }
  const made = await fetch(`${SERVER}/v1/envelope`, { method: 'POST', headers, body: await seal(await keyOf(code), 0, file) })
  expect(made.ok).toBe(true)
  return code
}
/** Adds a part after those that are there. */
export async function add(code: string, bytes: Uint8Array<ArrayBuffer>) {
  const part = (await sizesOf(code))!.length
  const added = await fetch(`${SERVER}/v1/parts/${part}`, { method: 'PUT', headers: await headersOf(code), body: await seal(await keyOf(code), part, bytes) })
  expect(added.ok).toBe(true)
}
/** The file after whoever's turn it is ticked their box. */
export async function ticked(file: Uint8Array) {
  const { manifest, turns } = (await judgeRequest(file))!
  const { id: personId, name, email } = manifest.people[turns.length]
  const { keyPair, certificate } = await createSelfSignedCertificate({ name, email, keyType: 'p-256' })
  const filled = manifest.fields.filter((field) => field.personId === personId).map(({ id }) => ({ id, on: true }))
  return new Uint8Array(await addTurn(file, manifest, { personId, at: new Date('2026-12-29T01:02:03Z'), consent: 'I agree.', filled }, keyPair.privateKey, [certificate]))
}
/** Whoever's turn it is signs through the link, on a device of their own. */
export async function signsBy(code: string) {
  const file = await opened(code)
  const signed = await ticked(file)
  await add(code, signed.slice(file.length))
  return signed
}
export const turnsIn = async (file: Uint8Array) => (await judgeRequest(file))!.turns.length

/** Holds the first request of this kind that this browser makes, or with `answer` what the server says to it, until `release`. */
export async function hold(context: BrowserContext, what: 'question' | 'answer', method = 'POST') {
  let isFirst = true
  let arrive = () => {}
  let release = () => {}
  const there = new Promise<void>((resolve) => (arrive = resolve))
  const released = new Promise<void>((resolve) => (release = resolve))
  await context.route(`${SERVER}/**`, async (route) => {
    if (route.request().method() !== method || !isFirst) return route.fallback()
    isFirst = false
    const response = what === 'answer' ? await route.fetch() : undefined
    arrive()
    await released
    return response ? route.fulfill({ response }) : route.continue()
  })
  return { there, release }
}
/** How often anything in the browser went to the server. */
export const looks = () => addresses.filter((address) => address.startsWith(SERVER)).length
export const comesToFront = (page: Page) => page.evaluate(() => void window.dispatchEvent(new Event('focus')))
/** Takes the server away from this browser, until the way back that it gives is called. */
export async function away(context: BrowserContext) {
  await context.route(`${SERVER}/**`, (route) => route.abort())
  return () => context.unroute(`${SERVER}/**`)
}

/** Makes the judge give up on whatever ends like `TOO_MUCH`, in place of a file that takes more time or memory than there is. */
export const unclear = (page: Page) =>
  page.addInitScript(() => {
    const post = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (this: Worker, job: { judge?: Uint8Array }, ...rest: unknown[]) {
      if (job.judge && new TextDecoder().decode(job.judge.slice(-8)) === 'too much')
        setTimeout(() => this.dispatchEvent(new MessageEvent('message', { data: { failed: 'unfinished' } })))
      else Reflect.apply(post, this, [job, ...rest])
    }
  })
export const TOO_MUCH = new TextEncoder().encode('too much')
