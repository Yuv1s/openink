import { readFileSync } from 'node:fs'
import { PDFDocument } from '@cantoo/pdf-lib'
import { expect, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test'
import { openBackup } from '../../src/lib/backup/file'
import { unpack } from '../../src/lib/backup/pack'
import { keyOf, readerOf } from '../../src/lib/link/code'
import { seal, unseal } from '../../src/lib/link/seal'
import { judgeRequest } from '../../src/lib/request/judge'
import { codeOf } from '../../src/lib/request/message'
import { addTurn } from '../../src/lib/request/turn'
import { createSelfSignedCertificate } from '../../src/lib/sign'
import type { LinkRecord, OpenLink } from '../../src/lib/store'
import { SERVER, take, test } from './window'

// A link that a request goes round by (BUILDPLAN §11, Phase 8c), in the app as built and with the real link server run on
// this machine: made, sent, followed and stopped. Whoever opens one is stood in for here, with what their device will do.

let problems: string[]
/** Every address that anything in the browser went to. */
let addresses: string[]
/** What a page needs before it opens, and what is watched in all of them. */
async function prepare(context: BrowserContext) {
  await context.addInitScript(() => {
    if (window.origin === 'null') return // a tab that is still empty
    localStorage.setItem('openink-welcomed', 'yes')
    const handed: string[] = []
    Object.assign(window, { handed })
    // In place of the clipboard of whoever runs this, and of a share sheet, which only a person can use.
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => void handed.push(text) } })
    Object.defineProperty(navigator, 'share', { value: async ({ text }: ShareData) => void handed.push(text!) })
  })
  context.on('request', (request) => addresses.push(request.url()))
  context.on('weberror', (error) => problems.push(error.error().message))
  context.on('console', (message) => {
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) problems.push(message.text())
  })
}
test.beforeEach(async ({ context }) => {
  problems = []
  addresses = []
  await take()
  await prepare(context)
})
test.afterEach(() => expect(problems).toEqual([]))

const button = (on: Page | Locator, name: string | RegExp) => on.getByRole('button', { name, exact: true })
const cards = (page: Page) => page.getByRole('region', { name: 'Recent' }).getByRole('listitem')
/** What was sent for signing, on Home. */
const card = (page: Page) => cards(page).filter({ hasText: / signed/ })
const link = (page: Page, to: string) => page.getByRole('dialog', { name: to, exact: true }).filter({ hasText: 'The link works until' })
const give = (page: Page, name: string, bytes: Uint8Array) =>
  page.locator('input[type=file][accept*=pdf]').setInputFiles({ name, mimeType: 'application/pdf', buffer: Buffer.from(bytes) })
/** Home as it is when OpenInk opens. While it stays open, it looks at a link only once a minute. */
async function home(page: Page) {
  await page.goto('/#/')
  await page.reload()
  await expect(cards(page)).not.toHaveCount(0)
}

/** Zoe's request for these people, each with a box to tick, as far as the dialog that sends it. */
async function asking(page: Page, people = ['Bob'], size = 0) {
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
async function sent(page: Page, people = ['Bob']) {
  await asking(page, people)
  await button(page, 'Make the link').click()
  await copied(page, `Now send it to ${people[0]}`)
  await button(page, 'Done').click()
  return newest(page)
}
/** Copies the link in this dialog, and gives its code. */
async function copied(page: Page, to: string) {
  await button(link(page, to), 'Copy the link').click()
  await expect(page.getByText('Link copied.')).toBeVisible()
  return codeIn((await handed(page)).at(-1)!)
}
const handed = (page: Page) => page.evaluate(() => (window as unknown as { handed: string[] }).handed)
const codeIn = (text: string) => /http:\/\/localhost:5198\/#\/sign\/([\w-]{26})(?!\S)/.exec(text)![1]
/** The request on Home, opened. */
async function openCard(page: Page) {
  await page.goto('/#/')
  await card(page).getByRole('link').click()
  await expect(page.locator('canvas[data-page="1"][data-drawn="worker"]')).toBeVisible()
}
/** Stops the link in the dialog that is open. */
async function stop(page: Page) {
  await button(page, 'Stop the link').click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Stop the link' }).click()
}
async function remove(page: Page) {
  await card(page).getByRole('button', { name: /^Delete/ }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click()
  await expect(page.locator('li').filter({ hasText: / signed/ })).toHaveCount(0) // not by role, as the open dialog hides the cards from that before they are gone
}

/** The links on this device, read past the app. */
const links = (page: Page) =>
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
const states = async (page: Page) => (await links(page)).map(({ state }) => state)
/** The one that was made last. */
const newest = async (page: Page) => (await links(page)).filter((link): link is OpenLink & { owner: string } => 'code' in link).sort((a, b) => b.at - a.at)[0]

const headersOf = async (code: string) => ({ Authorization: `Bearer ${(await readerOf(code)).reader}` })
/** How big each part at the server is, or nothing when no such link is there. */
const sizesOf = async (code: string) => ((await (await fetch(`${SERVER}/v1/envelope`, { headers: await headersOf(code) })).json()) as { sizes?: number[] }).sizes
/** The file that whoever opens the link gets. */
async function opened(code: string) {
  const [headers, key, sizes] = await Promise.all([headersOf(code), keyOf(code), sizesOf(code)])
  const parts = await Promise.all(sizes!.map(async (_, part) => unseal(key, part, new Uint8Array(await (await fetch(`${SERVER}/v1/parts/${part}`, { headers })).arrayBuffer()))))
  return new Uint8Array(Buffer.concat(parts.map((part) => part!)))
}
/** Adds a part after those that are there. */
async function add(code: string, bytes: Uint8Array<ArrayBuffer>) {
  const part = (await sizesOf(code))!.length
  const added = await fetch(`${SERVER}/v1/parts/${part}`, { method: 'PUT', headers: await headersOf(code), body: await seal(await keyOf(code), part, bytes) })
  expect(added.ok).toBe(true)
}
/** The file after whoever's turn it is ticked their box. */
async function ticked(file: Uint8Array) {
  const { manifest, turns } = (await judgeRequest(file))!
  const { id: personId, name, email } = manifest.people[turns.length]
  const { keyPair, certificate } = await createSelfSignedCertificate({ name, email, keyType: 'p-256' })
  const filled = manifest.fields.filter((field) => field.personId === personId).map(({ id }) => ({ id, on: true }))
  return new Uint8Array(await addTurn(file, manifest, { personId, at: new Date('2026-12-29T01:02:03Z'), consent: 'I agree.', filled }, keyPair.privateKey, [certificate]))
}
/** Whoever's turn it is signs through the link, on a device of their own. */
async function signsBy(code: string) {
  const file = await opened(code)
  const signed = await ticked(file)
  await add(code, signed.slice(file.length))
  return signed
}
const turnsIn = async (file: Uint8Array) => (await judgeRequest(file))!.turns.length

/** Holds the first upload of this browser, or with `answer` what the server says to it, until `release`. */
async function hold(context: BrowserContext, what: 'question' | 'answer') {
  let isFirst = true
  let arrive = () => {}
  let release = () => {}
  const there = new Promise<void>((resolve) => (arrive = resolve))
  const released = new Promise<void>((resolve) => (release = resolve))
  await context.route(`${SERVER}/**`, async (route) => {
    if (route.request().method() !== 'POST' || !isFirst) return route.fallback()
    isFirst = false
    const response = what === 'answer' ? await route.fetch() : undefined
    arrive()
    await released
    return response ? route.fulfill({ response }) : route.continue()
  })
  return { there, release }
}
/** Takes the server away from this browser, until the way back that it gives is called. */
async function away(context: BrowserContext) {
  await context.route(`${SERVER}/**`, (route) => route.abort())
  return () => context.unroute(`${SERVER}/**`)
}

for (const width of [375, 1280])
  for (const by of ['touch', 'mouse', 'keyboard'] as const)
    test.describe(`with ${by} at ${width}px`, () => {
      const phone = by === 'touch' && width === 375
      test.use({ viewport: { width, height: 720 }, hasTouch: by === 'touch', isMobile: phone })

      test(`a link is made, sent and stopped with ${by} at ${width}px`, async ({ page }) => {
        const press = async (name: string) => {
          const target = button(page, name)
          if (by === 'touch') return target.tap()
          if (by === 'mouse') return target.click()
          await expect(async () => {
            await page.keyboard.press('Tab')
            await expect(target).toBeFocused({ timeout: 50 })
          }).toPass({ timeout: 10_000 })
          return page.keyboard.press('Enter')
        }
        const fits = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)

        await asking(page)
        await fits()
        await expect(page.getByRole('dialog')).toContainText("the server that carries it can't open it") // before anything goes there
        await press('Make the link')
        const dialog = link(page, 'Now send it to Bob')
        await expect(dialog).toBeVisible()
        await expect(page.getByRole('heading', { name: 'Now send it to Bob' })).toBeFocused()
        await fits()
        await expect(dialog).toContainText("the server that carries it can't open it. Whoever has the link can read it and sign as Bob, so send it only to Bob.")
        await press(phone ? 'Share the link…' : 'Copy the link')
        if (!phone) await expect(page.getByRole('status').filter({ hasText: 'Link copied.' })).toBeVisible()
        await expect.poll(async () => (await handed(page)).length).toBe(1)
        const [text] = await handed(page)
        const code = codeIn(text)
        if (!phone) expect(text).toBe(`http://localhost:5198/#/sign/${code}`)

        // It opens the very file, whose check code goes along, and no address had anything of the link in it.
        const file = await opened(code)
        expect(await turnsIn(file)).toBe(0)
        await expect(dialog).toContainText(`Check code ${await codeOf(file)}`)
        const draft = decodeURIComponent((await dialog.getByRole('link', { name: 'Write the email' }).getAttribute('href'))!)
        for (const words of phone ? [text, draft] : [draft]) {
          expect(codeIn(words)).toBe(code)
          expect(words).toContain(await codeOf(file))
        }
        expect(addresses.filter((address) => address.includes(code))).toEqual([])
        expect(await states(page)).toEqual(['live'])

        await press('Stop the link')
        await expect(page.getByRole('alertdialog')).toBeVisible()
        await fits()
        await press('Stop the link')
        await expect(page.getByText('The link is stopped.')).toBeVisible()
        await expect(page.getByRole('heading', { name: 'Now send it to Bob' })).toBeFocused()
        expect(await sizesOf(code)).toBeUndefined()
        expect(await links(page)).toEqual([])
        await press('Close')
        await expect(page.getByRole('dialog')).toBeHidden()
        await page.goto('/#/')
        await expect(card(page)).toContainText('Waiting for Bob · 0 of 1 signed')
      })
    })

test('a link that is not sent yet is on Home, and is the same one when it is', async ({ page }) => {
  await asking(page)
  await button(page, 'Make the link').click()
  await expect(link(page, 'Now send it to Bob')).toBeVisible()
  await button(page, 'Done').click()
  const { code } = await newest(page)
  await openCard(page)
  await expect(page.getByText("It's Bob's turn.")).toBeVisible()
  await button(page, 'Send it on').click()
  expect(await copied(page, 'Now send it to Bob')).toBe(code)
  await button(page, 'Done').click()
  await expect(page.getByText('Waiting for Bob.')).toBeVisible()

  // The reminder has it too, and the PDF is always the other way.
  await button(page, 'Remind Bob').click()
  expect(await copied(page, 'Remind Bob')).toBe(code)
  expect(await states(page)).toEqual(['live'])
  await button(page, 'Send the PDF instead').click()
  const downloading = page.waitForEvent('download')
  await button(page, 'Save the PDF').click()
  expect(new Uint8Array(readFileSync(await (await downloading).path()))).toEqual(await opened(code))
})

test('an answer that got lost leaves one link, which can be used and stopped', async ({ page, context }) => {
  let lost = 0
  await context.route(`${SERVER}/v1/envelope`, async (route) => {
    if (route.request().method() !== 'POST' || lost++) return route.fallback()
    await route.fetch() // the server has it, and nobody hears of that
    return route.abort()
  })
  await asking(page)
  await button(page, 'Make the link').click()
  await expect(page.getByText("OpenInk couldn't reach the server that carries the links.")).toBeVisible()
  await expect(button(page, 'Send the PDF instead')).toBeVisible()
  const { code, state } = await newest(page)
  expect(state).toBe('making')
  expect(await sizesOf(code)).toHaveLength(1)
  await button(page, 'Try again').click()
  expect(await copied(page, 'Now send it to Bob')).toBe(code)
  expect(lost).toBe(2)
  expect(await states(page)).toEqual(['live'])
  await stop(page)
  await expect(page.getByText('The link is stopped.')).toBeVisible()
  expect(await sizesOf(code)).toBeUndefined()

  // Nor does it stay when nobody tries again.
  lost = 0
  await button(page, 'Make a new link').click()
  await expect(page.getByText("OpenInk couldn't reach the server that carries the links.")).toBeVisible()
  const { code: other } = await newest(page)
  expect(other).not.toBe(code)
  expect(await sizesOf(other)).toHaveLength(1)
  await button(page, 'Close').click()
  await expect.poll(() => links(page)).toEqual([])
  expect(await sizesOf(other)).toBeUndefined()
})

for (const [leaving, what] of [
  ['Close', 'question'],
  ['Send the PDF instead', 'answer'],
] as const)
  test(`a link that is still being made is called off with "${leaving}"`, async ({ page, context }) => {
    const { there, release } = await hold(context, what)
    await asking(page)
    await button(page, 'Make the link').click()
    await there
    const { code } = await newest(page)
    const answered = page.waitForEvent('requestfinished', (request) => request.url().startsWith(SERVER) && request.method() === 'POST')
    await button(page, leaving).click()
    await expect.poll(() => links(page)).toEqual([])
    release()
    await answered
    expect(await sizesOf(code)).toBeUndefined()
    expect(await links(page)).toEqual([])
    await expect(link(page, 'Now send it to Bob')).toHaveCount(0)
    if (leaving !== 'Close') await expect(button(page, 'Save the PDF')).toBeVisible()
  })

for (const what of ['question', 'answer'] as const)
  test(`a document that is deleted while its link is made leaves nothing at the server, with the ${what} still on its way`, async ({ page, context }) => {
    const { there, release } = await hold(context, what)
    await asking(page)
    await button(page, 'Make the link').click()
    await expect(page.getByText('Making the link…')).toBeVisible()
    await there
    const { code } = await newest(page)
    const other = await context.newPage()
    await other.goto('/')
    await remove(other)
    await expect.poll(() => links(other)).toEqual([])
    release()
    await expect(page.getByText(what === 'answer' ? 'The link was stopped in another tab.' : "This document isn't on this device anymore.")).toBeVisible()
    await expect(button(page, 'Copy the link')).toHaveCount(0)
    expect(await sizesOf(code)).toBeUndefined()
    expect(await links(page)).toEqual([])
  })

test('two tabs that make a link at once have the same one', async ({ page, context }) => {
  await asking(page)
  await button(page, 'Send the PDF instead').click()
  const downloading = page.waitForEvent('download')
  await button(page, 'Save the PDF').click()
  await downloading
  await button(page, 'Done').click()
  const other = await context.newPage()
  await other.goto('/')
  const tabs = [page, other]
  for (const tab of tabs) {
    await openCard(tab)
    await button(tab, 'Remind Bob').click()
    await expect(button(tab, 'Make the link')).toBeVisible()
  }
  await Promise.all(tabs.map((tab) => button(tab, 'Make the link').click()))
  const [first, second] = await Promise.all(tabs.map((tab) => copied(tab, 'Remind Bob')))
  expect(second).toBe(first)
  expect(await states(page)).toEqual(['live'])
  await stop(other)
  await expect(other.getByText('The link is stopped.')).toBeVisible()
  expect(await sizesOf(first)).toBeUndefined()
})

test('an answer that comes late changes nothing about a newer link', async ({ page, context }) => {
  const { there, release } = await hold(context, 'answer')
  await asking(page, ['Bob', 'Cid Ray'])
  await button(page, 'Make the link').click()
  await there
  const { code } = await newest(page)

  // Bob signs a copy that came as a file, and the link for Cid is made from that in another tab.
  const other = await context.newPage()
  await other.goto('/')
  await give(other, 'back.pdf', await ticked(await opened(code)))
  await button(other, 'Send it on').click()
  await button(other, 'Make the link').click()
  const newer = await copied(other, 'Now send it to Cid Ray')
  expect(newer).not.toBe(code)
  const before = await links(other)
  expect(before).toHaveLength(1)
  release()
  await expect(page.getByText('The link was stopped in another tab.')).toBeVisible()
  expect(await links(other)).toEqual(before)
  expect(await sizesOf(code)).toBeUndefined()
  expect(await turnsIn(await opened(newer))).toBe(1)
})

test("a link whose document was deleted while the server couldn't be reached is stopped after the browser was started again", async ({ playwright, baseURL }, testInfo) => {
  const start = async () => {
    const context = await playwright.chromium.launchPersistentContext(testInfo.outputPath('profile'), { baseURL })
    await prepare(context)
    return { context, page: context.pages()[0] }
  }
  const first = await start()
  const { code, address, requestId, endDay, reader, owner } = await sent(first.page)
  await away(first.context)
  await first.page.goto('/#/')
  await card(first.page).getByRole('button', { name: /^Delete/ }).click()
  await expect(first.page.getByRole('alertdialog')).toContainText("This removes it from this device and stops its link. You can't undo this. If OpenInk can't reach the server now, the link may work until ")
  await first.page.keyboard.press('Escape')
  await remove(first.page)
  // All that is left of it here is what it takes to stop it.
  await expect.poll(() => links(first.page)).toEqual([{ address, requestId, endDay, reader, owner, state: 'stopping' }])
  expect(await sizesOf(code)).toHaveLength(1)
  await first.context.close()

  const second = await start()
  await second.page.goto('/')
  await expect.poll(() => links(second.page)).toEqual([])
  expect(await sizesOf(code)).toBeUndefined()
  await second.context.close()
})

const PASSPHRASE = 'correct horse battery'
const settings = async (page: Page) => {
  await page.goto('/#/settings')
  await expect(page.getByRole('region', { name: 'Data', exact: true })).toBeVisible()
}
async function backUp(page: Page) {
  await settings(page)
  await button(page, 'Back up everything').click()
  const dialog = page.getByRole('dialog')
  for (const field of await dialog.locator('input[type=password]').all()) await field.fill(PASSPHRASE)
  const downloading = page.waitForEvent('download')
  await button(dialog, 'Back up').click()
  return readFileSync(await (await downloading).path())
}
async function restore(page: Page, buffer: Buffer) {
  await settings(page)
  await button(page, 'Restore a backup').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Backup file').setInputFiles({ name: 'a.openink', mimeType: 'application/octet-stream', buffer })
  await dialog.getByLabel('Backup passphrase').fill(PASSPHRASE)
  await button(dialog, 'Check backup').click()
  await button(dialog, 'Replace everything').click()
  await expect(cards(page)).not.toHaveCount(0)
}

test('a backup holds no link, and one without its document stops it, also when the server is away then', async ({ page, context }) => {
  const doc = await PDFDocument.create()
  doc.addPage()
  await page.goto('/')
  await give(page, 'Other.pdf', await doc.save())
  await expect(button(page, 'Signature')).toBeEnabled()
  const without = await backUp(page)

  const { code, owner, reader, address } = await sent(page)
  const whole = await backUp(page)
  const inside = Buffer.from(JSON.stringify(await unpack(await openBackup('everything', new Blob([whole]), PASSPHRASE)), (_, value: unknown) => (value instanceof Uint8Array ? Buffer.from(value).toString('latin1') : value)))
  expect(inside.includes('Zoe Ink')).toBe(true)
  for (const [at, secret] of [code, owner, reader, address].entries()) expect(inside.includes(secret), String(at)).toBe(false)

  // One that has the document leaves its link as it is.
  await restore(page, whole)
  expect(await newest(page)).toMatchObject({ code, state: 'live' })
  await openCard(page)
  await button(page, 'Remind Bob').click()
  expect(await copied(page, 'Remind Bob')).toBe(code)
  await button(page, 'Done').click()

  const back = await away(context)
  await restore(page, without)
  await expect(card(page)).toHaveCount(0)
  await expect.poll(() => states(page)).toEqual(['stopping'])
  expect(await sizesOf(code)).toHaveLength(1)
  await back()
  await page.reload()
  await expect.poll(() => links(page)).toEqual([])
  expect(await sizesOf(code)).toBeUndefined()
})

/** Another device, with what this backup has. */
async function newDevice(browser: Browser, backup: Buffer) {
  const context = await browser.newContext()
  await prepare(context)
  const page = await context.newPage()
  await page.goto('/')
  await restore(page, backup)
  return { context, page }
}

test('a new device that opened a link and then made another still takes what is signed through the first', async ({ page, browser }) => {
  const { owner: _, ...first } = await sent(page, ['Bob', 'Cid Ray'])
  const { context, page: there } = await newDevice(browser, await backUp(page))
  expect(await links(there)).toEqual([])
  await there.evaluate(
    (link) =>
      new Promise<void>((resolve) => {
        const opening = indexedDB.open('openink')
        opening.onsuccess = () => {
          const tx = opening.result.transaction('links', 'readwrite')
          tx.objectStore('links').put(link)
          tx.oncomplete = () => resolve(opening.result.close())
        }
      }),
    first,
  )
  await openCard(there)
  await button(there, 'Remind Bob').click()
  expect(await copied(there, 'Remind Bob')).toBe(first.code)
  await expect(button(there, 'Stop the link')).toHaveCount(0) // only the device that made it can
  await button(there, 'Make a new link').click()
  await expect(button(there, 'Stop the link')).toBeVisible()
  const second = await copied(there, 'Remind Bob')
  expect(second).not.toBe(first.code)
  expect(await states(there)).toEqual(['live', 'live'])
  expect(await sizesOf(first.code)).toHaveLength(1)

  // Bob has the first one, and signs with that.
  const signed = await signsBy(first.code)
  await home(there)
  await expect(card(there)).toContainText("Cid Ray's turn · 1 of 2 signed")
  await openCard(there)
  await button(there, 'Send it on').click()
  expect(await copied(there, 'Now send it to Cid Ray')).toBe(second)
  expect(await opened(second)).toEqual(signed)
  await context.close()
  // The device that made the first one has it as well.
  await home(page)
  await expect(card(page)).toContainText("Cid Ray's turn · 1 of 2 signed")
})

test('what is signed through the link comes in on Home, and goes on to the next one with the same link', async ({ page }) => {
  await page.clock.install()
  const { code } = await sent(page, ['Bob', 'Cid Ray'])
  await page.goto('/#/')
  await expect(card(page)).toContainText('Waiting for Bob · 0 of 2 signed')
  const looks = () => addresses.filter((address) => address.startsWith(SERVER)).length
  await expect.poll(() => states(page)).toEqual(['live'])
  await signsBy(code)
  // It looks when the window comes to the front, at most once a minute.
  const comesToFront = () => page.evaluate(() => void window.dispatchEvent(new Event('focus')))
  await page.clock.fastForward(61_000)
  await comesToFront()
  await expect(card(page)).toContainText("Cid Ray's turn · 1 of 2 signed")
  const before = looks()
  await comesToFront()
  await page.waitForTimeout(500)
  expect(looks()).toBe(before)

  await openCard(page)
  await expect(page.getByText('Bob has signed.')).toBeVisible()
  await button(page, 'Send it on').click()
  expect(await copied(page, 'Now send it to Cid Ray')).toBe(code)
  await button(page, 'Done').click()
  const signed = await signsBy(code)
  await page.goto('/#/')
  await expect(card(page)).toContainText('Waiting for Cid Ray · 1 of 2 signed')
  await page.clock.fastForward(61_000)
  await comesToFront()
  await expect(card(page)).toContainText('2 of 2 signed')
  const downloading = page.waitForEvent('download')
  await card(page).getByRole('button', { name: /Download signed copy/ }).click()
  expect(new Uint8Array(readFileSync(await (await downloading).path()))).toEqual(signed)
  // Nothing is left to look for.
  const after = looks()
  await page.clock.fastForward(61_000)
  await comesToFront()
  await page.waitForTimeout(500)
  expect(looks()).toBe(after)
})

test('what came back as a file goes into the link before that is sent on', async ({ page, context }) => {
  const { code } = await sent(page, ['Bob', 'Cid Ray'])
  const signed = await ticked(await opened(code))
  await page.goto('/#/')
  await give(page, 'back.pdf', signed)
  const back = await away(context)
  await button(page, 'Send it on').click()
  await expect(page.getByText("OpenInk couldn't reach the server that carries the links, so the last signature isn't in the link yet.")).toBeVisible()
  await expect(button(page, 'Copy the link')).toHaveCount(0)
  await back()
  await button(page, 'Try again').click()
  expect(await copied(page, 'Now send it to Cid Ray')).toBe(code)
  expect(await opened(code)).toEqual(signed)
})

test('stopping a link takes what was signed through it since the last look', async ({ page }) => {
  const { code } = await sent(page, ['Bob', 'Cid Ray'])
  await openCard(page)
  await button(page, 'Remind Bob').click()
  await expect(button(page, 'Stop the link')).toBeVisible()
  await signsBy(code)
  await stop(page)
  await expect(page.getByText('Bob has signed.')).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect.poll(() => links(page)).toEqual([])
  expect(await sizesOf(code)).toBeUndefined()
  await home(page)
  await expect(card(page)).toContainText("Cid Ray's turn · 1 of 2 signed")
})

test("a link isn't stopped before it is known what was signed through it, unless that is asked for", async ({ page, context }) => {
  const { code } = await sent(page, ['Bob', 'Cid Ray'])
  await openCard(page)
  await button(page, 'Remind Bob').click()
  await expect(button(page, 'Stop the link')).toBeVisible()
  await signsBy(code)
  await context.route(`${SERVER}/v1/parts/**`, (route) => route.abort())
  await stop(page)
  await expect(page.getByText("OpenInk couldn't check for new signatures, so the link isn't stopped yet.")).toBeVisible()
  await expect(button(page, 'Stop anyway')).toBeVisible()
  expect(await states(page)).toEqual(['live'])
  expect(await sizesOf(code)).toHaveLength(2)
  await context.unroute(`${SERVER}/v1/parts/**`)
  await button(page, 'Close').click()
  await home(page)
  await expect(card(page)).toContainText("Cid Ray's turn · 1 of 2 signed")

  const back = await away(context)
  await openCard(page)
  await button(page, 'Send it on').click()
  await stop(page)
  await button(page, 'Stop anyway').click()
  await expect(page.getByText(/^OpenInk couldn't reach the server, so the link may work until/)).toBeVisible()
  expect(await states(page)).toEqual(['stopping'])
  await back()
  await home(page)
  await expect.poll(() => links(page)).toEqual([])
  expect(await sizesOf(code)).toBeUndefined()
})

/** Makes the judge give up on whatever ends like `TOO_MUCH`, in place of a file that takes more time or memory than there is. */
const unclear = (page: Page) =>
  page.addInitScript(() => {
    const post = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (this: Worker, job: { judge?: Uint8Array }, ...rest: unknown[]) {
      if (job.judge && new TextDecoder().decode(job.judge.slice(-8)) === 'too much')
        setTimeout(() => this.dispatchEvent(new MessageEvent('message', { data: { failed: 'unfinished' } })))
      else Reflect.apply(post, this, [job, ...rest])
    }
  })
const TOO_MUCH = new TextEncoder().encode('too much')

test("what can't be judged says nothing of the link, and doesn't keep back what was signed before it", async ({ page }) => {
  await unclear(page)
  const { code } = await sent(page, ['Bob', 'Cid Ray'])
  await signsBy(code)
  await add(code, TOO_MUCH)
  await home(page)
  await expect(card(page)).toContainText("Cid Ray's turn · 1 of 2 signed")
  await expect(card(page)).not.toContainText('stopped working')
  expect(await links(page)).toMatchObject([{ state: 'live', sent: 1 }])
})

test("a link with something in it that can't be judged is stopped only when that is asked for", async ({ page }) => {
  await unclear(page)
  const { code } = await sent(page, ['Bob', 'Cid Ray'])
  await openCard(page)
  await button(page, 'Remind Bob').click()
  await expect(button(page, 'Stop the link')).toBeVisible()
  await signsBy(code)
  await add(code, TOO_MUCH)
  await stop(page) // Bob's signature is taken, and there is something more
  await expect(page.getByText("OpenInk couldn't check for new signatures, so the link isn't stopped yet.")).toBeVisible()
  expect(await states(page)).toEqual(['live'])
  expect(await sizesOf(code)).toHaveLength(3)
  await button(page, 'Send the PDF instead').click() // that one is older than Bob's signature
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByText('Bob has signed.')).toBeVisible()
  await home(page)
  await expect(card(page)).toContainText("Cid Ray's turn · 1 of 2 signed")
  await remove(page)

  // It can be stopped too when what is here can't go into it.
  const { code: other } = await sent(page, ['Bob', 'Cid Ray'])
  const signed = await ticked(await opened(other))
  await add(other, TOO_MUCH)
  await page.goto('/#/')
  await give(page, 'back.pdf', signed)
  await button(page, 'Send it on').click()
  await expect(page.getByText("OpenInk couldn't check everything in the link, so the last signature isn't in it yet.")).toBeVisible()
  await stop(page)
  await button(page, 'Stop anyway').click()
  await expect(page.getByText('The link is stopped.')).toBeVisible()
  expect(await sizesOf(other)).toBeUndefined()
  expect(await links(page)).toEqual([])
})

test('something that is no signature ends a link, but not what was signed before it', async ({ page }) => {
  const { code } = await sent(page, ['Bob', 'Cid Ray'])
  const signed = await signsBy(code)
  await add(code, new TextEncoder().encode('not a signature'))
  await home(page)
  await expect(card(page)).toContainText("Cid Ray's turn · 1 of 2 signed · The link stopped working")
  const downloading = page.waitForEvent('download')
  await card(page).getByRole('button', { name: /Download signed copy/ }).click()
  expect(new Uint8Array(readFileSync(await (await downloading).path()))).toEqual(signed)
  await openCard(page)
  await button(page, 'Send it on').click()
  await expect(page.getByText(/^The link stopped working/)).toBeVisible()
  await stop(page)
  await expect(page.getByText('The link is stopped.')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Now send it to Cid Ray' })).toBeFocused()
  expect(await sizesOf(code)).toBeUndefined()
})

test('a link that stopped working or has ended is said on Home, and another one can be made', async ({ page }) => {
  const first = await sent(page)
  await add(first.code, new TextEncoder().encode('not a signature'))
  await home(page)
  await expect(card(page)).toContainText('Waiting for Bob · 0 of 1 signed · The link stopped working')
  await openCard(page)
  await button(page, 'Remind Bob').click()
  await expect(page.getByRole('dialog', { name: 'Remind Bob' })).toContainText("The link stopped working, because something in it isn't a signature that OpenInk can accept.")
  await button(page, 'Make a new link').click()
  const second = await copied(page, 'Remind Bob')
  expect(second).not.toBe(first.code)
  await expect.poll(() => sizesOf(first.code)).toBeUndefined() // the one before it is stopped
  expect(await states(page)).toEqual(['live'])
  await button(page, 'Done').click()

  const { owner } = await newest(page)
  await fetch(`${SERVER}/v1/envelope`, { method: 'DELETE', headers: { ...(await headersOf(second)), 'X-Owner': owner } })
  await home(page)
  await expect(card(page)).toContainText('Waiting for Bob · 0 of 1 signed · The link has ended')
  await openCard(page)
  await button(page, 'Remind Bob').click()
  await expect(page.getByText('The link has ended.')).toBeVisible()
  await button(page, 'Make a new link').click()
  const third = await copied(page, 'Remind Bob')
  await button(page, 'Done').click()
  await signsBy(third)
  await home(page)
  await expect(card(page)).toContainText('1 of 1 signed')
})

test('everything is deleted at once only when its links are stopped, or when that is known', async ({ page, context }) => {
  const { code } = await sent(page)
  const back = await away(context)
  const everything = async () => {
    await button(page, 'Delete everything').click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete everything' }).click()
  }
  await settings(page)
  await everything()
  const left = page.getByRole('alertdialog', { name: "Some links couldn't be stopped" })
  await expect(left.getByRole('listitem')).toHaveText([/^Lease, until \S/])
  await expect(left).toContainText('If you cancel, OpenInk stops these links as soon as it can, and a signature that is only in them is lost.')
  await button(left, 'Cancel').click()
  await page.goto('/#/')
  await expect(card(page)).toHaveCount(1)
  expect(await sizesOf(code)).toHaveLength(1)

  // As it said, the link still goes once the server can be reached, and the document stays.
  await back()
  await home(page)
  await expect.poll(() => sizesOf(code)).toBeUndefined()
  await expect(card(page)).toHaveCount(1)

  // With the server there, they are stopped, and nothing needs to be asked.
  const { code: another } = await sent(page)
  await settings(page)
  await everything()
  await expect(page.getByRole('heading', { name: 'OpenInk' }).or(page.getByRole('main'))).not.toHaveCount(0)
  await expect.poll(() => sizesOf(another)).toBeUndefined()
  await page.goto('/#/')
  await expect(cards(page)).toHaveCount(0)

  const { code: other } = await sent(page)
  await away(context)
  await settings(page)
  await everything()
  await button(left, 'Delete anyway').click()
  await expect(left).toBeHidden()
  await page.goto('/#/')
  await expect(cards(page)).toHaveCount(0)
  expect(await links(page)).toEqual([])
  expect(await sizesOf(other)).toHaveLength(1)
})

test("a link that can't be made says why, and the PDF can be sent instead", async ({ page }) => {
  await asking(page)
  for (const [most, says] of [
    [{ links: 0 }, "Your network has reached today's limit for links. You can make one again tomorrow."],
    [{ bytes: 0 }, 'The server that carries the links is full right now.'],
  ] as const) {
    await take(most)
    await button(page, 'Make the link').click()
    await expect(page.getByText(says)).toBeVisible()
    await expect(button(page, 'Try again')).toHaveCount(0)
    await button(page, 'Send the PDF instead').click()
    await expect(button(page, 'Save the PDF')).toBeVisible()
    await button(page, 'Done').click()
    await button(page, 'Send').click()
  }
  await button(page, 'Cancel').click()
  await asking(page, ['Bob'], 26 * 1024 * 1024)
  await button(page, 'Make the link').click()
  await expect(page.getByText('This PDF is over 25 MB, which is too big for a link.')).toBeVisible({ timeout: 30_000 }) // it takes that much longer to make
  await expect(button(page, 'Try again')).toHaveCount(0)
  await button(page, 'Send the PDF instead').click()
  await expect(button(page, 'Save the PDF')).toBeVisible()
})

test('who asks and signs first does that here, and then makes the link for the others', async ({ page }) => {
  await asking(page, ['Zoe Ink', 'Bob'])
  await expect(button(page, 'Send the PDF instead')).toHaveCount(0)
  await button(page, 'Make the PDF').click()
  await expect(page.getByRole('heading', { name: 'You sign first' })).toBeVisible()
  const downloading = page.waitForEvent('download')
  await button(page, 'Save the PDF').click()
  await downloading
  await button(page, 'Done').click()
  await openCard(page)
  await button(page, 'Continue').click()
  await page.getByRole('checkbox', { name: /^Checkbox/ }).check()
  await button(page, 'Finish').click()
  await page.getByRole('dialog', { name: 'Finish signing' }).getByRole('button', { name: 'Finish' }).click()
  await button(page, 'Make the link').click()
  const code = await copied(page, 'Now send it to Bob')
  const file = await opened(code)
  expect(await turnsIn(file)).toBe(1)
  expect(await sizesOf(code)).toHaveLength(1)
  await button(page, 'Done').click()
  await signsBy(code)
  await home(page)
  await expect(card(page)).toContainText('2 of 2 signed')
})
